// The CRM's live agents board: the dialer owns each agent's state and reports it (PUT /agent/status), keeps the agent
// "seen" (POST /agent/heartbeat every minute) and reads what the board shows at sign-in (GET /agent/status).
// CRM agents only, in live mode (Settings → CRM mode), never in the way of a call: each agent's calls go out in order,
// only the newest state is sent, and a state the CRM did not take is sent again with the next heartbeat.
'use strict';
const { db, getSetting } = require('./db');
const crmApi = require('./crm-api');

const BEAT_MS = 60000;
// dialer state → CRM status (a break is "idle" on the board; meta says which break)
const MAP = { OFF: 'offline', IDLE: 'idle', RING: 'ringing', TALK: 'on_call', HOLD: 'on_call', ACW: 'wrap_up', BREAK: 'idle' };
const isLive = () => getSetting('crm_mode') === 'live';
const isCrmAgent = a => { if (a.bot) return false; const u = db.prepare('SELECT auth_source FROM users WHERE id=?').get(a.id); return !!u && u.auth_source === 'crm'; };
const inOrder = (a, fn) => (a.crmStatusQ = (a.crmStatusQ || Promise.resolve()).then(fn).catch(e => console.error('[crm] status', e.message)));
const metaOf = a => Object.assign({ source: 'ak-dialer', dialer_state: a.state }, a.state === 'BREAK' ? { break: a.reason || 'Break' } : {});

let engineRef = null, timer = null;
function attach(engine) {
  engineRef = engine;
  engine.on('seatOn', a => { if (isLive() && isCrmAgent(a)) inOrder(a, () => readBoard(engine, a)); });
  engine.on('agentState', a => { if (isLive() && isCrmAgent(a)) want(engine, a); });
  timer = setInterval(() => beatAll(engine).catch(e => console.error('[crm] heartbeat', e.message)), BEAT_MS); timer.unref();
}
// what the board shows now (12a); the dialer's own state follows right after
async function readBoard(engine, a) {
  try { const r = await crmApi.agentStatus(a.id); a.crmBoard = { status: r.data.status.status, label: r.data.status.status_label || r.data.status.status, at: Date.now() }; }
  catch (e) { a.crmBoard = { error: e.message, at: Date.now() }; }
  engine.emit('change');
}
// queue the agent's current state (12b); only the newest is sent
function want(engine, a) {
  a.crmWant = { status: MAP[a.state] || 'idle', meta: metaOf(a) };
  if (!a.crmSending) { a.crmSending = true; inOrder(a, () => send(engine, a)); }
}
async function send(engine, a) {
  try {
    while (a.crmWant && (!a.crmSent || a.crmWant.status !== a.crmSent.status || JSON.stringify(a.crmWant.meta) !== JSON.stringify(a.crmSent.meta))) {
      const w = a.crmWant;
      try {
        const r = await crmApi.setAgentStatus(a.id, w.status, w.meta);
        a.crmSent = w; a.crmBoard = { status: r.data.status.status, label: r.data.status.status_label || r.data.status.status, at: Date.now() };
      } catch (e) {
        a.crmBoard = { error: e.message, want: w.status, final: e.code === 422, at: Date.now() };
        if (e.code === 422) a.crmSent = w;   // the CRM refused this value: sending it again will not help
        break;
      } finally { engine.emit('change'); }
    }
  } finally { a.crmSending = false; }
}
// every minute (12c): each signed-in CRM agent is "seen"; a state the CRM did not take is sent again
async function beatAll(engine) {
  if (!isLive()) return;
  for (const a of engine.agents.values()) {
    if (a.state === 'OFF' || !isCrmAgent(a)) continue;
    await inOrder(a, async () => {
      try { await crmApi.heartbeat(a.id); a.crmBeat = { at: Date.now() }; }
      catch (e) { a.crmBeat = { error: e.message, at: Date.now() }; engine.emit('change'); }
    });
    if (a.crmBoard && a.crmBoard.error && !a.crmBoard.final) want(engine, a);
  }
}
const stop = () => { if (timer) clearInterval(timer); timer = null; };
module.exports = { attach, beatAll, stop, MAP, _engine: () => engineRef };
