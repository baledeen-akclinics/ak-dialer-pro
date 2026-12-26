// CRM call-log queue (against a pretend CRM) and recordings to S3 (against a pretend S3; signatures checked with Amazon's examples).
'use strict';
const h = require('./helpers');
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
process.env.AKD_SECRET_KEY = crypto.randomBytes(32).toString('base64');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, dbm, makeEngine, addAgent, addCampaign, addLead, signIn } = h;
const crmApi = require('../server/crm-api'), crm = require('../server/crm'), auth = require('../server/auth'), s3 = require('../server/s3'), recordings = require('../server/recordings');

let answer = null; const got = [];
const crmServer = http.createServer((q, r) => { let d = ''; q.on('data', c => { d += c; }); q.on('end', () => { got.push({ url: q.url, auth: q.headers.authorization, body: JSON.parse(d) }); if (answer === 'cut') return q.socket.destroy(); r.writeHead(answer.code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(answer.body)); }); });
const { engine } = makeEngine(); crm.attach(engine);
const realToken = auth.crmToken;
test.before(async () => { await new Promise(ok => crmServer.listen(0, '127.0.0.1', ok)); dbm.setSetting('crm_api_base', `http://127.0.0.1:${crmServer.address().port}/api/v1`); auth.crmToken = async id => { if (id === 0) throw new Error('x'); return 'tok-' + id; }; });
test.after(() => { auth.crmToken = realToken; crmServer.closeAllConnections(); crmServer.close(); });

let crmId = 70000;
function finished(o = {}) {   // one wrapped-up call
  const a = addAgent(engine), c = addCampaign(engine, { agents: [a] }), l = addLead(c, a); if (!o.unlinked) db.prepare('UPDATE leads SET crm_lead_id=? WHERE id=?').run(++crmId, l.id); signIn(engine, a, c);
  const call = engine.manualDial(a.id, { leadId: l.id }); if (o.result) engine.onFailed(call.id, o.result);
  else { engine.onAnswered(call.id); engine.hangup(a.id); engine.dispose(a.id, Object.assign({ statusId: 4, comment: 'Wants a weekend slot', followup: new Date(Date.now() + 86400000 + 19800000).toISOString().slice(0, 10) + ' 11:30', pc: 2, budget: 50000 }, o.res)); }
  return { a, l, id: call.id, out: () => db.prepare('SELECT * FROM crm_outbox WHERE call_id=?').get(call.id), crm: crmId };
}
const pass = () => { db.exec('UPDATE crm_outbox SET next_try_at=0'); return crm.work(); };

test('dry run keeps the call log here and sends nothing', async () => {
  dbm.setSetting('crm_mode', 'dry_run'); const x = finished(); await pass(); assert.equal(x.out().state, 'dry_run'); assert.equal(got.length, 0);
});
test('live: each call is sent once, as the agent, in the shape the CRM expects', async () => {
  dbm.setSetting('crm_mode', 'live'); answer = { code: 200, body: { status: true, data: { call_log_id: 881 } } }; const x = finished(); await pass(); await pass();
  assert.equal(got.length, 1); assert.equal(got[0].url, `/api/v1/leads/${x.crm}/call-logs`); assert.equal(got[0].auth, 'Bearer tok-' + x.a.id);
  const b = got[0].body; assert.equal(b.connection_status, 'connected'); assert.equal(b.lead_status, 4); assert.match(b.followup_date, /^\d{4}-\d\d-\d\dT11:30:00\+05:30$/); assert.equal(b.procedure_category_id, 2); assert.match(b.call_duration, /^\d\d:\d\d:\d\d$/);   // MySQL TIME, as the spec types it
  assert.equal(x.out().state, 'synced'); assert.equal(db.prepare('SELECT crm_call_log_id n FROM calls WHERE id=?').get(x.id).n, 881); assert.throws(() => crm.resend(x.out().id, 1), /already sent/);
});
test('an unanswered call is logged automatically, with a follow-up the CRM accepts', async () => {
  got.length = 0; const x = finished({ result: 'busy' }); await pass(); assert.equal(got[0].body.connection_status, 'not_connected'); assert.match(got[0].body.call_summary, /Not connected – busy/); assert.equal(x.out().state, 'synced');
  dbm.setSetting('followup_min', '10:00'); dbm.setSetting('followup_max', '19:00');
  assert.equal(crm.nextFollowup({ followup_at: '2099-05-04 21:15:00' }), '2099-05-05 10:00:00'); assert.equal(crm.nextFollowup({ followup_at: '2099-05-04 08:00:00' }), '2099-05-04 10:00:00'); assert.equal(crm.nextFollowup({ followup_at: '2099-05-04 12:15:00' }), '2099-05-04 12:15:00');
  dbm.setSetting('followup_min', '00:00'); dbm.setSetting('followup_max', '23:59');
});
test('refused, busy and unclear answers: refused and unclear wait for a person, busy is tried again', async () => {
  answer = { code: 422, body: { status: false, message: 'Validation', fields_error: { followup_date: ['Too far ahead for 9876543210'] } } }; const a = finished(); await pass(); assert.equal(a.out().state, 'failed'); assert.match(a.out().last_error, /Too far ahead/); assert.doesNotMatch(a.out().last_error, /9876543210/);
  answer = { code: 503, body: {} }; const b = finished(); await pass(); assert.equal(b.out().state, 'pending'); assert.ok(b.out().next_try_at > Date.now());
  answer = { code: 200, body: { status: true, data: { call_log_id: 5 } } }; await pass(); assert.equal(b.out().state, 'synced');
  answer = 'cut'; const c = finished(); await pass(); assert.equal(c.out().state, 'failed', 'the CRM may have saved it: never repeated by itself'); assert.match(c.out().last_error, /before sending again/);
  answer = { code: 200, body: { status: true, data: { call_log_id: 6 } } }; crm.resend(c.out().id, 1); await pass(); assert.equal(c.out().state, 'synced');
});
test('refusals read as the CRM sends them: field errors in data.errors, and plain 403 / 404 messages', async () => {
  answer = { code: 422, body: { status: false, code: 422, message: 'The follow up date is invalid. (and 1 more error)', data: { errors: { followup_date: ['The follow up date must be within 4 days.'], call_summary: ['The call summary field is required.'] } } } };
  const a = finished(); await pass(); assert.equal(a.out().state, 'failed'); assert.equal(a.out().last_error, 'The follow up date must be within 4 days. The call summary field is required.');
  answer = { code: 403, body: { status: false, message: 'Forbidden' } }; const b = finished(); await pass(); assert.match(b.out().last_error, /permission missing/);
  answer = { code: 404, body: { status: false, message: 'No query results for model [App\\Models\\Lead\\Lead] 1' } }; const c = finished(); await pass(); assert.equal(c.out().last_error, 'This patient is no longer in the CRM');
});
test('the CRM\'s follow-up rule per grade: max days ahead is checked on save; an appointment grade sends no follow-up', async () => {
  const day = n => new Date(Date.now() + n * 86400000 + 19800000).toISOString().slice(0, 10) + ' 11:30';
  crmApi._cache.set('/leads/lead-statuses', { at: Date.now(), body: { data: { lead_statuses: [
    { id: 3, name: 'Grade 2', is_lost: false, max_followup_days: 4, followup_locked_to_appointment: false },
    { id: 4, name: 'Grade 3', is_lost: false, max_followup_days: 5, followup_locked_to_appointment: false },
    { id: 6, name: 'Grade 5', is_lost: false, max_followup_days: null, followup_locked_to_appointment: true }] } } });
  try {
    assert.throws(() => finished({ res: { statusId: 3, followup: day(6) } }), /at most 4 days from now/);
    answer = { code: 200, body: { status: true, data: { call_log_id: 9 } } }; got.length = 0;
    const ok = finished({ res: { statusId: 3, followup: day(3) } }); await pass(); assert.equal(ok.out().state, 'synced');
    got.length = 0; const ap = finished({ res: { statusId: 6, followup: null } }); await pass();
    assert.equal(got[0].body.lead_status, 6); assert.equal(got[0].body.followup_date, undefined); assert.equal(ap.out().state, 'synced');
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(ap.l.id); got.length = 0;   // a later unanswered call to a Grade 5 patient: no follow-up either
    const a2 = addAgent(engine), c2 = addCampaign(engine, { agents: [a2] }); db.prepare('UPDATE leads SET assigned_user_id=?, campaign_id=?, grade=6 WHERE id=?').run(a2.id, c2.id, lead.id); signIn(engine, a2, c2);
    const call = engine.manualDial(a2.id, { leadId: lead.id }); engine.onFailed(call.id, 'busy'); await pass();
    assert.equal(got[0].body.connection_status, 'not_connected'); assert.equal(got[0].body.followup_date, undefined);
  } finally { crmApi._cache.clear(); }
});
test('break alerts follow the CRM\'s list: no time limit is not "unapproved", an off-list reason is, a limit can be overrun', () => {
  crmApi._cache.set('/user-breaks/reasons', { at: Date.now(), body: { data: { break_reasons: [{ value: 'meeting_with_tl', label: 'Meeting With TL', max_duration_minutes: null }, { value: 'tea_break', label: 'Tea Break', max_duration_minutes: 15 }] } } });
  try {
    const mine = (a, re) => engine.alerts.some(x => x.userId === a.id && re.test(x.msg));
    const run = reason => { const a = addAgent(engine), c = addCampaign(engine, { agents: [a] }); signIn(engine, a, c); engine.pause(a.id, reason); a.since -= 3600000; engine.alertsTick(); return a; };
    const m = run('Meeting With TL'); assert.ok(!mine(m, /Unapproved|overrun/), 'on the list without a limit');
    const t = run('Tea Break'); assert.ok(mine(t, /Tea Break overrun/)); assert.ok(!mine(t, /Unapproved/));
    const x = run('Smoke'); assert.ok(mine(x, /Unapproved break: Smoke/));
  } finally { crmApi._cache.clear(); }
});
test('a patient who is not in the CRM is held back', async () => { got.length = 0; const x = finished({ unlinked: true }); await pass(); assert.equal(x.out().state, 'blocked'); assert.equal(got.length, 0); assert.throws(() => crm.resend(x.out().id, 1), /not in the CRM/); });

test('S3 signatures match the examples in Amazon’s documentation', () => {
  const c = { id: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', host: 'examplebucket.s3.amazonaws.com' }, at = new Date('2013-05-24T00:00:00Z');
  assert.match(s3.signedHeaders(c, 'GET', 'test.txt', { Range: 'bytes=0-9' }, s3.sha(''), at).authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  assert.match(s3.presign(c, 'test.txt', 86400, {}, at), /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});
test('a recording is deleted here only after S3 has it unchanged', async () => {
  const dir = path.join(h.dir, 'recordings'); fs.mkdirSync(dir, { recursive: true }); dbm.setSetting('recording_upload', '1'); dbm.setSetting('crm_mode', 'off');
  const x = finished(), file = path.join(dir, x.id + '.wav'), wav = crypto.randomBytes(4000), stored = {}; fs.writeFileSync(file, wav); db.prepare('UPDATE calls SET recording=? WHERE id=?').run(x.id + '.wav', x.id); recordings.queue({ id: x.id });
  const now = () => db.exec('UPDATE recording_uploads SET next_try_at=0'), up = () => db.prepare('SELECT * FROM recording_uploads WHERE call_id=?').get(x.id);
  const cloud = { put: async (k, b) => { stored[k] = b; }, head: async k => ({ bytes: stored[k].length - 1, sha256: null }) };
  now(); await recordings.work(engine, cloud); assert.equal(up().state, 'pending'); assert.equal(up().attempts, 1); assert.ok(fs.existsSync(file), 'the check failed: the recording stays');
  cloud.head = async k => ({ bytes: stored[k].length, sha256: crypto.createHash('sha256').update(stored[k]).digest('base64') });
  now(); await recordings.work(engine, cloud); assert.equal(up().state, 'done'); assert.ok(!fs.existsSync(file)); const key = db.prepare('SELECT recording_s3_key k FROM calls WHERE id=?').get(x.id).k; assert.match(key, new RegExp(`^recordings/\\d{4}/\\d\\d/\\d\\d/${x.id}\\.(wav|mp3)$`));
});
