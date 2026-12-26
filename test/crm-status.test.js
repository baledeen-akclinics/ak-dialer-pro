'use strict';
// The CRM's live agents board (server/crm-status.js): GET/PUT /agent/status and POST /agent/heartbeat, against a stand-in
// CRM, through the real engine.
const h = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { db, dbm, makeEngine, addAgent, addCampaign, signIn, S } = h;
const auth = require('../server/auth');
const crmStatus = require('../server/crm-status');

const crm = { put: 'ok', beat: 'ok', get: 'ok', log: [] };
const row = st => ({ user_id: 3, name: 'Board Agent', status: st, status_label: st.replace('_', ' '), meta: {}, status_changed_at: new Date().toISOString(), last_seen_at: new Date().toISOString() });
const server = http.createServer(async (req, res) => {
  let d = ''; for await (const c of req) d += c;
  const out = (code, data, message = '') => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: code === 200, code, message, data })); };
  if (req.url === '/auth/login') return out(200, { access_token: 'acc', refresh_token: 'ref', expires_in: 3600, user: { id: 901, name: 'Board Agent', email: 'board@example.com', is_active: true, roles: ['Telecaller'] } });
  if (req.url === '/agent/status' && req.method === 'GET') { crm.log.push('get'); return crm.get === 'ok' ? out(200, { status: row('offline'), allowed_statuses: {} }, 'Agent status retrieved successfully.') : out(+crm.get); }
  if (req.url === '/agent/status' && req.method === 'PUT') {
    const b = JSON.parse(d || '{}'); crm.log.push({ put: b.status, meta: b.meta, auth: req.headers.authorization });
    if (crm.put === '422') return out(422, { errors: { status: ['The selected status is invalid.'] } }, 'The selected status is invalid.');
    if (crm.put === 'odd') return out(200, {});
    return crm.put === 'ok' ? out(200, { status: row(b.status) }, 'Agent status updated successfully.') : out(+crm.put);
  }
  if (req.url === '/agent/heartbeat') { crm.log.push('beat'); return crm.beat === 'ok' ? out(200, { status: row('idle') }, 'Heartbeat recorded successfully.') : out(+crm.beat); }
  out(404);
});
const { engine } = makeEngine(); crmStatus.attach(engine);
let agent, camp;
const puts = () => crm.log.filter(x => x.put).map(x => x.put);
const idle = () => agent.crmStatusQ;
test.before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.AKD_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  dbm.setSetting('crm_api_base', `http://127.0.0.1:${server.address().port}`); dbm.setSetting('crm_mode', 'live');
  const id = (await auth.login({ login: 'board@example.com', password: 'x', ip: 'crm-status', ua: 'test' })).user.id;
  db.prepare("UPDATE users SET extension='9901' WHERE id=?").run(id); engine.loadAgents();
  agent = engine.agents.get(id); camp = addCampaign(engine, { agents: [agent] });
});
test.after(() => { crmStatus.stop(); server.close(); server.closeAllConnections(); });

test('sign-in: the board is read, then the agent is shown idle, as the agent, with where it came from', async () => {
  crm.log.length = 0; signIn(engine, agent, camp); await idle();
  assert.equal(crm.log[0], 'get'); assert.deepEqual(puts(), ['idle']);
  const p = crm.log.find(x => x.put); assert.equal(p.auth, 'Bearer acc'); assert.deepEqual(p.meta, { source: 'ak-dialer', dialer_state: 'IDLE' });
  assert.equal(agent.crmBoard.status, 'idle');
});
test('each state is mapped; only the newest of quick changes is sent; a break is idle with the break in meta', async () => {
  crm.log.length = 0;
  engine.setState(agent, S.RING); engine.setState(agent, S.TALK); engine.setState(agent, S.HOLD); await idle();
  assert.equal(puts().at(-1), 'on_call'); assert.ok(!puts().includes('ringing'), 'the ring was over before its turn: not sent');
  assert.ok(puts().length <= 2, 'quick changes are not each sent');
  crm.log.length = 0; engine.setState(agent, S.ACW); await idle(); engine.setState(agent, S.IDLE); await idle();
  engine.pause(agent.id, 'Tea Break'); await idle();
  assert.deepEqual(puts(), ['wrap_up', 'idle', 'idle']); assert.deepEqual(crm.log.at(-1).meta, { source: 'ak-dialer', dialer_state: 'BREAK', break: 'Tea Break' });
  engine.ready(agent.id); await idle();
});
test('a failure shows on the desk and is sent again with the next heartbeat; a refused value is not resent', async () => {
  crm.put = '500'; crm.log.length = 0; engine.setState(agent, S.RING); await idle();
  assert.match(agent.crmBoard.error, /CRM had a problem/); assert.ok(!agent.crmBoard.final);
  crm.put = 'ok'; await crmStatus.beatAll(engine); await idle();
  assert.deepEqual(crm.log.slice(-2).map(x => x.put || x), ['beat', 'ringing']); assert.equal(agent.crmBoard.status, 'ringing');
  crm.put = '422'; engine.setState(agent, S.TALK); await idle(); assert.ok(agent.crmBoard.final);
  crm.put = 'ok'; crm.log.length = 0; await crmStatus.beatAll(engine); await idle(); assert.deepEqual(crm.log, ['beat']);
  crm.put = 'odd'; engine.setState(agent, S.ACW); await idle(); assert.match(agent.crmBoard.error, /form the dialer does not know/);
  crm.put = 'ok'; engine.setState(agent, S.IDLE); await idle(); assert.equal(agent.crmBoard.status, 'idle');
});
test('heartbeat: every signed-in CRM agent; a failure is shown; signing out reports offline and stops the heartbeat', async () => {
  crm.beat = '503'; crm.log.length = 0; await crmStatus.beatAll(engine); assert.deepEqual(crm.log, ['beat']); assert.ok(agent.crmBeat.error);
  crm.beat = 'ok'; await crmStatus.beatAll(engine); assert.ok(!agent.crmBeat.error);
  crm.log.length = 0; engine.logout(agent.id); await idle(); assert.deepEqual(puts(), ['offline']);
  crm.log.length = 0; await crmStatus.beatAll(engine); assert.deepEqual(crm.log, []);
});
test('nothing is sent in a dry run, or for an agent who does not sign in through the CRM', async () => {
  dbm.setSetting('crm_mode', 'dry_run'); crm.log.length = 0; signIn(engine, agent, camp); await idle(); await crmStatus.beatAll(engine); assert.deepEqual(crm.log, []);
  engine.logout(agent.id); dbm.setSetting('crm_mode', 'live');
  const a = addAgent(engine); signIn(engine, a, addCampaign(engine, { agents: [a] })); await crmStatus.beatAll(engine); await a.crmStatusQ; assert.deepEqual(crm.log, []);
});
