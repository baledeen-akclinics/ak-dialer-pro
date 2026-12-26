// the real server in its own process: who may call what, and whose data they get
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os'), fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'akd-api-')); const PW = 'Test-Initial-123';
let child, base, db; const cookie = {}, id = {};

const call = (who, method, url, body) => fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie[who] || '' }, body: body ? JSON.stringify(body) : undefined });
const get = async (who, url) => { const r = await call(who, 'GET', url); assert.equal(r.status, 200, `${who} GET ${url}`); return r.json(); };
async function login(who, name) {
  const r = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ login: name, password: PW }) }); assert.equal(r.status, 200, name);
  cookie[who] = r.headers.get('set-cookie').split(';')[0]; return r;
}
async function firstEvent(who) {   // one message of the live stream
  const r = await fetch(base + '/api/stream', { headers: { Cookie: cookie[who] } }); let t = '';
  for await (const c of r.body) { t += Buffer.from(c).toString(); const m = t.match(/data: (.*)\n\n/); if (m) return JSON.parse(m[1]); }
}
test.before(async () => {
  const port = await new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); }); base = 'http://127.0.0.1:' + port;
  const env = { ...process.env, AKD_DATA: dir, AKD_ENV_FILE: path.join(dir, 'no.env'), AKD_INITIAL_PASSWORD: PW, PORT: String(port) }; for (const k of Object.keys(env)) if (/^AKD_(CRM|ARI|TELEPHONY|SECRET)/.test(k)) delete env[k];
  child = spawn(process.execPath, ['server/index.js'], { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
  for (let i = 0; ; i++) { try { if ((await fetch(base + '/api/health')).ok) break; } catch (e) { if (i > 150) throw e; } await new Promise(r => setTimeout(r, 200)); }
  db = new DatabaseSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.db')))); db.exec('PRAGMA busy_timeout=5000');
  db.exec("UPDATE users SET must_change=0; UPDATE settings SET value='0' WHERE key='sim_bots'");
  const m = db.prepare("SELECT id,username,reports_to FROM users WHERE role='manager' AND reports_to IS NOT NULL AND EXISTS(SELECT 1 FROM users a WHERE a.reports_to=users.id) ORDER BY id").get();
  const mine = db.prepare('SELECT id,username FROM users WHERE reports_to=? ORDER BY id').get(m.id); const other = db.prepare("SELECT id FROM users WHERE role='agent' AND reports_to<>? AND reports_to NOT IN (SELECT id FROM users WHERE reports_to=?) ORDER BY id").get(m.id, m.reports_to);
  Object.assign(id, { mgr: m.id, sup: m.reports_to, agent: mine.id, other: other.id });
  const call1 = db.prepare("INSERT INTO calls(id,user_id,campaign_id,direction,phone,start,end) VALUES(?,?,1,'out','9800000000',?,?)"); const t = Date.now();
  call1.run('C-MINE', id.agent, t - 60000, t - 1000); call1.run('C-OTHER', id.other, t - 60000, t - 1000);
  const ev = db.prepare("INSERT INTO agent_events(user_id,state,start,end) VALUES(?,'IDLE',?,?)"); ev.run(id.agent, t - 60000, t); ev.run(id.other, t - 60000, t);
  await login('admin', 'admin'); await login('sup', db.prepare('SELECT username u FROM users WHERE id=?').get(id.sup).u); await login('mgr', m.username); await login('agent', mine.username); await login('qa', 'qa1');
});
test.after(async () => { if (db) db.close(); if (child) { const gone = new Promise(r => child.once('exit', r)); child.kill(); await gone; } try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* still locked on Windows */ } });

// route → roles that may use it; everyone else must get 403, and a visitor without a session 401
const ALL = ['agent', 'mgr', 'sup', 'admin', 'qa'];
const ROUTES = [
  ['/api/me', ALL], ['/api/people', ['mgr', 'sup', 'admin', 'qa']], ['/api/users', ['mgr', 'sup', 'admin']], ['/api/users/tree', ['mgr', 'sup', 'admin']],
  ['/api/campaigns', ['mgr', 'sup', 'admin', 'qa']], ['/api/leads', ['agent', 'mgr', 'sup', 'admin']], ['/api/dnc', ['sup', 'admin']], ['/api/audit', ['sup', 'admin']], ['/api/audit?format=csv', ['sup', 'admin']],
  ['/api/crm/log', ['sup', 'admin']], ['/api/system', ['sup', 'admin']], ['/api/telephony', ['sup', 'admin']], ['/api/gsm', ['sup', 'admin']], ['/api/settings', ['admin']], ['/api/calls', ALL], ['/api/calls?format=csv', ['mgr', 'sup', 'admin', 'qa']],
  ['/api/qa/reviews', ['sup', 'admin', 'qa']], ['/api/userwise', ALL], ['/api/reports/productivity', ALL], ['/api/reports/productivity?format=csv', ['mgr', 'sup', 'admin', 'qa']], ['/api/reports/qa', ['mgr', 'sup', 'admin', 'qa']],
  ['/api/reports/campaigns', ['sup', 'admin', 'qa']], ['/api/reports/dispositions', ['mgr', 'sup', 'admin', 'qa']], ['/api/reports/sims', ['sup', 'admin', 'qa']], ['/api/msg/log', ['sup', 'admin', 'qa']],
  ['/api/dashboard', ALL], ['/api/agent/up-next', ['agent', 'mgr']], ['/api/agent/pending-wrapups', ['agent', 'mgr']], ['/api/callbacks', ['agent', 'mgr', 'sup', 'admin']], ['/api/admin/crm-outbox', ['admin']], ['/api/admin/recordings', ['admin']],
  ['/api/live/board', ['mgr', 'sup', 'admin']], ['/api/live/summary', ['mgr', 'sup', 'admin']], ['/api/alerts', ['mgr', 'sup', 'admin']], ['/api/calls/C-MINE/trace', ALL], ['/api/calls/C-OTHER/trace', ['admin', 'qa']],
];
test('every route answers only the roles it is meant for', async () => {
  const wrong = [];
  for (const [url, roles] of ROUTES) for (const who of [...ALL, 'nobody']) {
    const r = await call(who, 'GET', url); await r.arrayBuffer(); const want = who === 'nobody' ? 401 : roles.includes(who) ? 200 : 403;
    if (r.status !== want) wrong.push(`${who} ${url}: ${r.status}, expected ${want}`);
  }
  assert.deepEqual(wrong, []);
});

test('changes are refused to roles without the right', async () => {
  const wrong = [];
  for (const [who, url, body] of [['sup', '/api/users', { name: 'X' }], ['mgr', '/api/users/bulk-move', { ids: [id.agent], reports_to: id.mgr }], ['mgr', '/api/campaigns', { name: 'X' }], ['agent', '/api/sup/force', { userId: id.agent }], ['qa', '/api/sup/force', { userId: id.agent }],
    ['mgr', '/api/sup/force', { userId: id.other }], ['sup', '/api/settings', { mask_numbers: '0' }], ['agent', '/api/qa/review', { callId: 'C-MINE' }], ['sup', '/api/gsm/check', {}], ['sup', '/api/system/maintenance', {}], ['sup', '/api/agent/login', {}]]) {
    const r = await call(who, 'POST', url, body); if (r.status !== 403) wrong.push(`${who} ${url}: ${r.status}`);
  }
  assert.deepEqual(wrong, []);
});

test('calls, people and timelines stay inside the scope, whatever the client asks for', async () => {
  const calls = async who => (await get(who, '/api/calls?scope=' + id.other)).map(c => c.id).filter(x => x.startsWith('C-')).sort();
  assert.deepEqual(await calls('agent'), ['C-MINE']); assert.deepEqual(await calls('mgr'), ['C-MINE']); assert.deepEqual(await calls('admin'), ['C-MINE', 'C-OTHER']);
  const people = (await get('mgr', '/api/people')).map(p => p.id); assert.ok(people.includes(id.agent) && !people.includes(id.other) && !people.includes(id.sup));
  assert.equal((await call('mgr', 'GET', '/api/timeline?userId=' + id.other)).status, 403); assert.equal((await call('mgr', 'GET', '/api/timeline?userId=' + id.agent)).status, 200);
  const rows = async who => (await get(who, '/api/userwise?scope=' + id.other)).rows.map(r => r.id); assert.ok((await rows('admin')).includes(id.other));
  const mine = await rows('mgr'); assert.ok(mine.includes(id.agent) && !mine.includes(id.other));
});

test('a recording opens only for people above the agent, and downloads only for admin and QA', async () => {
  assert.equal((await call('mgr', 'GET', '/api/recording/C-OTHER')).status, 403);
  assert.notEqual((await call('mgr', 'GET', '/api/recording/C-MINE')).status, 403);
  assert.equal((await call('mgr', 'GET', '/api/recording/C-MINE?download=1')).status, 403);
  assert.notEqual((await call('qa', 'GET', '/api/recording/C-MINE?download=1')).status, 403);
});

test('the live board shows a manager their own team only', async () => {
  const s = await firstEvent('mgr'); const ids = s.agents.map(a => a.id);
  assert.ok('me' in s && ids.includes(id.agent) && !ids.includes(id.other)); assert.ok(s.calls.every(c => !c.userId || ids.includes(c.userId)));
  const a = await firstEvent('agent'); assert.equal(a.agents, undefined); assert.ok(a.me); assert.equal((await firstEvent('qa')).agents, undefined);
});

test('the board and its summary stay inside the scope; the CRM feed is closed without a key', async () => {
  const board = (await get('mgr', '/api/live/board')).map(a => a.id); assert.ok(board.includes(id.agent) && !board.includes(id.other)); assert.equal((await get('mgr', '/api/live/summary')).total, board.length);
  for (const who of ['admin', 'nobody']) assert.ok([401, 404].includes((await call(who, 'GET', '/api/ext/agents')).status));
  for (const [who, url] of [['agent', '/api/alerts/1/ack'], ['qa', '/api/alerts/1/ack'], ['agent', '/api/callbacks/1/close'], ['mgr', '/api/admin/crm-outbox/1/resend'], ['sup', '/api/admin/recordings/C-MINE/retry'], ['qa', '/api/agent/session/start']]) assert.equal((await call(who, 'POST', url, {})).status, 403, who + ' ' + url);
});

test('QA can save a review of a call', async () => {
  const r = await call('qa', 'POST', '/api/qa/review', { callId: 'C-MINE', scores: {}, fatal: [], comments: 'ok' }); assert.equal(r.status, 200, await r.text());
  assert.ok((await get('qa', '/api/qa/reviews')).some(x => x.call_id === 'C-MINE'));
});

test('leads: an agent creates and edits their own; another team cannot open them; the phone stays masked', async () => {
  const camp = db.prepare('SELECT campaign_id c FROM campaign_agents WHERE user_id=?').get(id.agent).c, send = async (who, url, b) => { const r = await call(who, 'POST', url, b); return { code: r.status, data: await r.json() }; };
  const made = await send('agent', '/api/leads', { name: 'Asha Rao', phone: '+91 60000 00001', campaign_id: camp, city: 'Delhi' }); assert.equal(made.code, 200); const url = '/api/leads/' + made.data.id;
  assert.equal((await send('agent', '/api/leads', { name: 'Again', phone: '6000000001', campaign_id: camp })).code, 409); assert.equal((await send('sup', '/api/leads', { name: 'X', phone: '6000000002', campaign_id: camp })).code, 403);
  assert.equal((await send('mgr', url, { city: 'Mohali' })).code, 200);
  const l = await get('agent', url); assert.equal(l.lead.city, 'Mohali'); assert.equal(l.lead.phone, 'xxxxxx0001'); assert.deepEqual([l.history[0].what, l.history[0].from, l.history[0].to], ['City', 'Delhi', 'Mohali']);
  const theirs = db.prepare('SELECT id FROM leads WHERE assigned_user_id=?').get(id.other); for (const who of ['agent', 'mgr']) { assert.equal((await call(who, 'GET', '/api/leads/' + theirs.id)).status, 403); assert.equal((await send(who, '/api/leads/' + theirs.id, { city: 'X' })).code, 403); }
  assert.equal((await call('qa', 'GET', url)).status, 403); assert.equal((await call('nobody', 'GET', url)).status, 401);
});

test('My Data: every campaign count opens exactly that many leads', async () => {
  const { campaigns } = await get('agent', '/api/agent/leads?filter=due'); assert.ok(campaigns.length);
  for (const c of campaigns) for (const [tab, k] of [['fresh', 'fresh'], ['due', 'due'], ['callbacks', 'callbacks'], ['open', 'open'], ['closed', 'closed'], ['all', 'total']]) {
    const { rows } = await get('agent', `/api/agent/leads?filter=${tab}&campaignId=${c.id}`); assert.equal(rows.length, Math.min(300, c[k]), c.name + ' ' + tab);
  }
});

test('a lead called by its CRM id: every role sees only the hidden number, and it can be put on the do-not-call list', async () => {
  const lead = Number(db.prepare("INSERT INTO leads(campaign_id,crm_lead_id,name,phone,phone_masked,grade,assigned_user_id,status,created_at) VALUES(1,900,'Hidden Patient','#900','98781*****',1,?,'new',1)").run(id.agent).lastInsertRowid);
  for (const who of ['agent', 'mgr', 'admin']) assert.equal((await get(who, '/api/leads/' + lead)).lead.phone, '98781*****');
  assert.equal((await get('agent', '/api/agent/leads?filter=all&q=Hidden')).rows[0].phone, '98781*****'); assert.equal((await get('agent', '/api/me')).callById, true, 'the simulator needs no number');
  assert.equal((await call('agent', 'POST', '/api/agent/dial-crm', { crmLeadId: 900 })).status, 409, 'only a row of their own CRM list');
  db.prepare("UPDATE users SET auth_source='crm' WHERE id=?").run(id.agent);
  try { const r = await get('agent', '/api/crm/lookup?leadId=' + lead); assert.deepEqual([r.found, r.data.lead.id, r.data.lead.mobile], [true, 900, '98781*****']); } finally { db.prepare("UPDATE users SET auth_source='local' WHERE id=?").run(id.agent); }
  assert.equal((await call('admin', 'POST', '/api/dnc', { phones: '#900' })).status, 200); assert.equal(db.prepare('SELECT status FROM leads WHERE id=?').get(lead).status, 'dnc'); assert.ok((await get('admin', '/api/dnc')).some(r => r.phone === 'CRM #900'));
  assert.equal((await call('admin', 'DELETE', '/api/dnc', { phones: '#900' })).status, 200); assert.equal(db.prepare("SELECT COUNT(*) n FROM dnc WHERE phone='#900'").get().n, 0);
});

test('sign out everywhere ends the session at once', async () => {
  assert.equal((await call('admin', 'POST', `/api/users/${id.agent}/signout-all`, {})).status, 200);
  assert.equal((await call('agent', 'GET', '/api/me')).status, 401);
});

test('the cookie is HttpOnly and marked Secure behind https', async () => {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'X-Forwarded-Proto': 'https' }, body: JSON.stringify({ username: 'admin', password: PW }) });
  assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict.*Secure/); assert.equal((await r.json()).pass_hash, undefined);
});
