// Live status: what the board shows for each agent, today's numbers, stored alerts, and the status feed for the CRM.
'use strict';
const crypto = require('node:crypto');
const { db, getSetting, audit } = require('./db');
const { HttpError } = require('./http-error');

const NAMES = { available: 'Available', idle: 'Idle', ringing: 'Ringing', on_call: 'On call', on_hold: 'On hold', wrap_up: 'Wrap-up', break: 'Break', offline: 'Offline', logged_out: 'Logged out' };
const STATE = { RING: 'ringing', TALK: 'on_call', HOLD: 'on_hold', ACW: 'wrap_up', BREAK: 'break', OFF: 'logged_out' };
// "Offline": the browser is closed or the network is gone, and the sign-out countdown runs. A call in progress still shows as a call.
function display(a) {
  if (a.state !== 'OFF' && !a.bot && !(a.online > 0) && !['TALK', 'HOLD'].includes(a.state)) return 'offline';
  return STATE[a.state] || (a.reason === 'idle' ? 'idle' : 'available');
}
const midnight = () => { const t = Date.now() + 19800000; return t - t % 86400000 - 19800000; };   // Indian time
let _c = { t: 0, v: {} };
function today() {   // read from the call and state records, so a restart changes nothing
  const t = Date.now(); if (t - _c.t < 5000) return _c.v; const from = midnight(), v = {};
  for (const r of db.prepare("SELECT user_id u, COUNT(*) calls, SUM(result='connected') connected, SUM(CASE WHEN result='connected' THEN talk_sec ELSE 0 END) talk FROM calls WHERE start>=? AND user_id IS NOT NULL AND end IS NOT NULL AND result<>'missed' GROUP BY user_id").all(from)) v[r.u] = { calls: r.calls, connected: r.connected || 0, talk: r.talk || 0, brk: 0 };
  for (const r of db.prepare("SELECT user_id u, SUM(COALESCE(end,?)-start)/1000 s FROM agent_events WHERE state='BREAK' AND start>=? GROUP BY user_id").all(t, from)) (v[r.u] = v[r.u] || { calls: 0, connected: 0, talk: 0, brk: 0 }).brk = Math.round(r.s);
  _c = { t, v }; return v;
}
const NONE = { calls: 0, connected: 0, talk: 0, brk: 0 };
const todayOf = id => today()[id] || NONE;

// ---------- alerts: kept for the day in memory, and in the database so they can be acknowledged ----------
const KIND = { idle: 'idle_long', acw: 'acw_long', unap: 'break_unapproved', over: 'break_overrun', gap: 'no_call_gap', scr: 'nonwork_screen' }, HEAD = { gw: 'sim_blocked', port: 'sim_blocked', camp: 'abandon_rate', 'rec-fail': 'recording', 'rec-up': 'recording', disk: 'server', load: 'server', mem: 'server' };
const kindOf = key => KIND[key.split(':').pop()] || HEAD[key.split(':')[0].replace(/\d+$/, '')] || (key.startsWith('trk-') ? 'tracker_missing' : key.startsWith('nw-') ? 'nonwork_screen' : 'other');
function store(x) { x.id = Number(db.prepare('INSERT INTO alerts(key,user_id,name,severity,kind,message,ts) VALUES(?,?,?,?,?,?,?)').run(x.key, x.userId || null, x.name || null, x.sev, kindOf(x.key), x.msg, x.ts).lastInsertRowid); }
const recent = () => db.prepare('SELECT a.id, a.key, a.user_id userId, a.name, a.severity sev, a.message msg, a.ts, u.name ackBy FROM alerts a LEFT JOIN users u ON u.id=a.ack_by WHERE a.ts>=? ORDER BY a.ts DESC, a.id DESC LIMIT 300').all(midnight()).map(x => Object.assign(x, { userId: x.userId || 0 }));
function ack(engine, u, id, sees) {
  const x = db.prepare('SELECT * FROM alerts WHERE id=?').get(id); if (!x) throw new HttpError(404, 'Alert not found'); if (!sees({ userId: x.user_id })) throw new HttpError(403, 'Not in your team');
  if (!x.ack_by) { db.prepare('UPDATE alerts SET ack_by=?, ack_at=? WHERE id=?').run(u.id, Date.now(), id); audit(u.id, 'alert-ack', id); const m = engine.alerts.find(y => y.id === id); if (m) m.ackBy = u.name; }
}
const summary = agents => ({ states: Object.fromEntries(Object.keys(NAMES).map(k => [k, agents.filter(a => a.display === k).length])), signedIn: agents.filter(a => a.state !== 'OFF').length, total: agents.length });

// ---------- status feed for the CRM: key in .env (AKD_EXT_API_KEY); without a key the feed is off ----------
function ext(req, engine) {
  const key = process.env.AKD_EXT_API_KEY || '', given = String(req.headers.authorization || '').replace(/^Bearer /, ''), h = s => crypto.createHash('sha256').update(s).digest();
  if (key.length < 24) throw new HttpError(404, 'Not found'); if (!crypto.timingSafeEqual(h(key), h(given))) throw new HttpError(401, 'Wrong key');
  const crm = Object.fromEntries(db.prepare('SELECT id, crm_user_id c FROM users').all().map(r => [r.id, r.c]));
  return engine.snapshot().agents.map(a => ({ crm_user_id: crm[a.id] || null, name: a.name, state: a.state, display_state: a.display, since: new Date(a.since).toISOString(), on_call: a.call && ['talk', 'hold'].includes(a.call.state) ? { direction: a.call.dir, crm_lead_id: a.call.crmLeadId || null } : null }));
}
const idleAfter = () => Math.max(1, +getSetting('idle_threshold_min') || 5) * 60000;
module.exports = { display, todayOf, store, recent, ack, summary, ext, idleAfter, NAMES };
