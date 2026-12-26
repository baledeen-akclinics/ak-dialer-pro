'use strict';
// Breaks told to the CRM (server/crm-breaks.js, POST /user-breaks/start), against a stand-in CRM, through the real engine.
const h = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { db, dbm, makeEngine, addAgent, addCampaign, signIn } = h;
const auth = require('../server/auth');
const crmApi = require('../server/crm-api');
const crmBreaks = require('../server/crm-breaks');

const BREAKS = [{ value: 'meeting_with_tl', label: 'Meeting With TL', max_duration_minutes: null }, { value: 'tea_break', label: 'Tea Break', max_duration_minutes: 15 }];
const crm = { start: 'ok', end: 'ok', current: 'none', sent: [], order: [] };
const server = http.createServer(async (req, res) => {
  let d = ''; for await (const c of req) d += c;
  const out = (code, data, message = '') => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: code === 200, code, message, data })); };
  if (req.url === '/auth/login') return out(200, { access_token: 'acc', refresh_token: 'ref', expires_in: 3600, user: { id: 801, name: 'Break Agent', email: 'break@example.com', is_active: true, roles: ['Telecaller'] } });
  if (req.url === '/user-breaks/reasons') return out(200, { break_reasons: BREAKS }, 'Break reasons retrieved successfully.');
  if (req.url === '/user-breaks/current') {
    crm.order.push('current');
    if (crm.current === 'odd') return out(200, { active: 1 });
    if (crm.current === 'open') return out(200, { has_active_break: true, break: { id: 77, break_reason: 'tea_break', break_reason_label: 'Tea Break', start_time: '2026-12-26T10:15:00+05:30', end_time: null, is_active: true } }, 'Current break retrieved successfully.');
    if (crm.current !== 'none') return out(+crm.current);
    return out(200, { has_active_break: false, break: null }, 'Current break retrieved successfully.');
  }
  if (req.url === '/user-breaks/end') {
    crm.order.push('end');
    if (crm.end === 'none') return out(422, { errors: {} }, 'You do not have an active break.');
    if (crm.end === 'odd') return out(200, {});
    if (crm.end !== 'ok') return out(+crm.end);
    return out(200, { break: { id: 12, break_reason: 'tea_break', end_time: new Date().toISOString(), is_active: false } }, 'Break ended successfully.');
  }
  if (req.url === '/user-breaks/start') {
    crm.order.push('start:' + JSON.parse(d || '{}').break_reason); crm.sent.push({ body: JSON.parse(d || '{}'), auth: req.headers.authorization });
    if (crm.start === 'active') return out(422, { errors: {} }, 'You already have an active break.');
    if (crm.start === 'badcode') return out(422, { errors: { break_reason: ['The selected break reason is invalid.'] } }, 'The selected break reason is invalid.');
    if (crm.start === 'odd') return out(200, { item: 1 });
    if (crm.start !== 'ok') return out(+crm.start);
    return out(200, { break: { id: 12, break_reason: 'tea_break', break_reason_label: 'Tea Break', start_time: new Date().toISOString(), end_time: null, is_active: true } }, 'Break started successfully.');
  }
  out(404);
});
const { engine } = makeEngine(); crmBreaks.attach(engine);
let agent, camp;
test.before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.AKD_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  dbm.setSetting('crm_api_base', `http://127.0.0.1:${server.address().port}`);
  const id = (await auth.login({ login: 'break@example.com', password: 'x', ip: 'crm-breaks', ua: 'test' })).user.id;
  db.prepare("UPDATE users SET extension='9801' WHERE id=?").run(id); engine.loadAgents();
  agent = engine.agents.get(id); camp = addCampaign(engine, { agents: [agent] }); signIn(engine, agent, camp);
});
test.after(() => { server.close(); server.closeAllConnections(); });

const settled = async () => { for (let i = 0; i < 100; i++) { if (agent.crmBreak && agent.crmBreak.state !== 'sending') return agent.crmBreak; await new Promise(r => setTimeout(r, 10)); } return agent.crmBreak; };
async function takeBreak(reason, start = 'ok', mode = 'live') {
  crm.end = 'ok'; engine.ready(agent.id); await agent.crmQueue; crm.start = start; crm.sent.length = 0; crm.order.length = 0; dbm.setSetting('crm_mode', mode);
  engine.pause(agent.id, reason); assert.equal(agent.state, 'BREAK'); return settled();
}

test('a break that begins on the dialer is started in the CRM, as the agent, with the CRM\'s code', async () => {
  crmApi._cache.clear();   // the list is fetched first: the code comes from it
  const b = await takeBreak('Tea Break');
  assert.deepEqual(crm.sent, [{ body: { break_reason: 'tea_break' }, auth: 'Bearer acc' }]);
  assert.equal(b.state, 'on'); assert.equal(b.crmId, 12);
});
test('the CRM already has a break: shown, not an error; a code it does not know cannot be sent again', async () => {
  assert.equal((await takeBreak('Tea Break', 'active')).state, 'already');
  const bad = await takeBreak('Tea Break', 'badcode'); assert.equal(bad.state, 'failed'); assert.ok(bad.final);
  assert.throws(() => crmBreaks.retry(engine, agent.id), /Nothing to send again/);
});
test('a CRM failure is shown and can be tried again; an unexpected answer is a failure', async () => {
  const b = await takeBreak('Tea Break', '500'); assert.equal(b.state, 'failed'); assert.match(b.msg, /CRM had a problem/); assert.ok(!b.final);
  crm.start = 'ok'; await crmBreaks.retry(engine, agent.id); assert.equal(agent.crmBreak.state, 'on'); assert.equal(crm.sent.length, 2);
  assert.equal((await takeBreak('Tea Break', 'odd')).state, 'failed');
});
test('a reason that is not on the CRM\'s list is not sent; dry run and off send nothing; ending the break clears it', async () => {
  const x = await takeBreak('Smoke'); assert.equal(x.state, 'failed'); assert.ok(x.final); assert.equal(crm.sent.length, 0);
  assert.equal((await takeBreak('Tea Break', 'ok', 'dry_run')).state, 'dry_run'); assert.equal(crm.sent.length, 0);
  engine.ready(agent.id); await agent.crmQueue; assert.equal(agent.crmBreak, null);
  dbm.setSetting('crm_mode', 'off'); engine.pause(agent.id, 'Tea Break'); await new Promise(r => setTimeout(r, 50)); assert.equal(agent.crmBreak, null); assert.equal(crm.sent.length, 0);
  engine.ready(agent.id); await agent.crmQueue;
});
test('a local (not CRM) agent\'s break is not sent', async () => {
  dbm.setSetting('crm_mode', 'live'); crm.sent.length = 0; const a = addAgent(engine); signIn(engine, a, addCampaign(engine, { agents: [a] }));
  engine.pause(a.id, 'Tea Break'); await new Promise(r => setTimeout(r, 50)); assert.ok(!a.crmBreak); assert.equal(crm.sent.length, 0);
});

test('end: going ready ends the CRM break; a new break right after one ends is started only after the end', async () => {
  dbm.setSetting('crm_mode', 'live');
  await takeBreak('Tea Break'); crm.order.length = 0;
  engine.ready(agent.id); await agent.crmQueue; assert.deepEqual(crm.order, ['end']); assert.equal(agent.crmBreakEnd, null);
  await takeBreak('Tea Break'); crm.order.length = 0;
  engine.ready(agent.id); engine.pause(agent.id, 'Meeting With TL'); await agent.crmQueue;   // back and straight into another break assert.deepEqual(crm.order, ['end', 'start:meeting_with_tl']); assert.equal(agent.crmBreak.state, 'on');
  engine.ready(agent.id); await agent.crmQueue;
});
test('end: a failure shows on the desk and can be tried again; "no break open" is not an error; signing out ends it too', async () => {
  await takeBreak('Tea Break'); crm.end = '500'; crm.order.length = 0;
  engine.ready(agent.id); await agent.crmQueue; assert.equal(agent.crmBreakEnd.state, 'failed'); assert.match(agent.crmBreakEnd.msg, /CRM had a problem/);
  crm.end = 'ok'; await crmBreaks.retryEnd(engine, agent.id); assert.equal(agent.crmBreakEnd, null); assert.deepEqual(crm.order, ['end', 'end']);
  assert.throws(() => crmBreaks.retryEnd(engine, agent.id), /Nothing to send again/);
  await takeBreak('Tea Break'); crm.end = 'none'; engine.ready(agent.id); await agent.crmQueue; assert.equal(agent.crmBreakEnd, null);
  await takeBreak('Tea Break'); crm.order.length = 0; engine.logout(agent.id); await agent.crmQueue; assert.deepEqual(crm.order, ['end']);
  signIn(engine, agent, camp);
});
test('end: nothing is sent for a break the CRM never had (dry run, or over before its start went out)', async () => {
  await takeBreak('Tea Break', 'ok', 'dry_run'); dbm.setSetting('crm_mode', 'live'); crm.order.length = 0;
  engine.ready(agent.id); await agent.crmQueue; assert.deepEqual(crm.order, []);
  engine.pause(agent.id, 'Tea Break'); engine.ready(agent.id); await agent.crmQueue; assert.deepEqual(crm.order, [], 'a break of no length is not sent');
});

async function signInAgain(current, mode = 'live') {
  engine.ready(agent.id); await agent.crmQueue; engine.logout(agent.id); await agent.crmQueue;
  dbm.setSetting('crm_mode', mode); crm.current = current; crm.order.length = 0; signIn(engine, agent, camp); await agent.crmQueue;
}
test('sign-in: a break still open in the CRM is shown; "End it in the CRM" ends it there', async () => {
  await signInAgain('open'); assert.deepEqual(crm.order, ['current']);
  assert.equal(agent.crmOpenBreak.label, 'Tea Break'); assert.equal(agent.crmOpenBreak.crmId, 77); assert.equal(agent.crmOpenBreak.since, Date.parse('2026-12-26T10:15:00+05:30'));
  await crmBreaks.closeOpen(engine, agent.id); assert.deepEqual(crm.order, ['current', 'end']); assert.equal(agent.crmOpenBreak, null);
  assert.throws(() => crmBreaks.closeOpen(engine, agent.id), /Nothing to end/);
});
test('sign-in: "Continue this break" goes on with it here; going ready then ends it in the CRM', async () => {
  await signInAgain('open'); crm.start = 'active';
  engine.pause(agent.id, agent.crmOpenBreak.label); await agent.crmQueue;
  assert.equal(agent.crmOpenBreak, null); assert.equal(agent.crmBreak.state, 'already');
  engine.ready(agent.id); await agent.crmQueue; assert.deepEqual(crm.order, ['current', 'start:tea_break', 'end']); crm.start = 'ok';
});
test('sign-in: no break open shows nothing; a failed check can be checked again; dry run does not ask', async () => {
  await signInAgain('none'); assert.equal(agent.crmOpenBreak, null); assert.deepEqual(crm.order, ['current']);
  await signInAgain('500'); assert.match(agent.crmOpenBreak.error, /CRM had a problem/);
  crm.current = 'odd'; await crmBreaks.recheck(engine, agent.id); assert.match(agent.crmOpenBreak.error, /form the dialer does not know/);
  crm.current = 'none'; await crmBreaks.recheck(engine, agent.id); assert.equal(agent.crmOpenBreak, null);
  await signInAgain('open', 'dry_run'); assert.deepEqual(crm.order, []); assert.equal(agent.crmOpenBreak, null);
  dbm.setSetting('crm_mode', 'live');
});
