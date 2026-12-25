// Endpoints of the calling screens: dashboard, up next, wrap-ups to finish, missed calls, call trace, CRM and recording queues.
// handle() returns the answer, or undefined when the address is not one of these.
'use strict';
const { db, getSetting } = require('./db');
const { scopeSql, inScope, can, isCaller } = require('./scope');
const { HttpError } = require('./http-error');
const { localDateTime } = require('./engine');
const { eventsOf } = require('./trace');
const callbacks = require('./callbacks');
const crm = require('./crm');
const recordings = require('./recordings');

const need = (u, ...perms) => { if (!perms.some(p => can(u, p))) throw new HttpError(403, 'Not allowed for your role'); };
const dayStart = () => Date.parse(localDateTime(Date.now()).slice(0, 10) + 'T00:00:00+05:30');
const named = l => callbacks.STRANGERS.includes(l.name) ? Object.assign(l, { name: null }) : l;
const historyQ = db.prepare("SELECT c.id,c.start,c.direction,c.result,c.talk_sec,c.status_id,c.comment,u.name agent FROM calls c LEFT JOIN users u ON u.id=c.user_id WHERE c.lead_id=? AND c.end IS NOT NULL AND c.result<>'missed' ORDER BY c.start DESC LIMIT 4");
const history = id => historyQ.all(id);

function dashboard(u, mask) {
  const from = dayStart(), t = Date.now();
  // a call nobody took counts for the lead's owner; "-M" rows are the extra line for each agent who did not pick up
  const mine = `(${scopeSql(u, 'c.user_id')} OR (c.user_id IS NULL AND ${scopeSql(u, 'l.assigned_user_id')}))`;
  const calls = db.prepare(`SELECT c.user_id,c.direction,c.result,c.start,c.talk_sec,c.status_id FROM calls c LEFT JOIN leads l ON l.id=c.lead_id WHERE c.start>=? AND c.end IS NOT NULL AND c.id NOT LIKE '%-M%' AND ${mine}`).all(from);
  const totals = a => { const ok = a.filter(c => c.result === 'connected'); return { calls: a.length, connected: ok.length, talk: ok.reduce((s, c) => s + (c.talk_sec || 0), 0), appts: ok.filter(c => c.status_id === 6).length }; };
  const hours = {}, by = {}; let first = 9, last = Math.max(9, Math.floor((t - from) / 3600000));
  for (const c of calls) { const h = Math.floor((c.start - from) / 3600000); first = Math.min(first, h); const o = hours[h] || (hours[h] = { connected: 0, other: 0 }); o[c.result === 'connected' ? 'connected' : 'other']++; by[c.result] = (by[c.result] || 0) + 1; }
  const hourly = []; for (let h = first; h <= last; h++) hourly.push(Object.assign({ h, connected: 0, other: 0 }, hours[h]));
  const open = callbacks.list(u, from).filter(callbacks.isOpen), per = ids => { const s = new Set(ids); return Object.assign(totals(calls.filter(c => s.has(c.user_id))), { callbacks: open.filter(c => s.has(c.owner_user_id)).length }); };
  let team = [];
  if (u.role === 'manager') team = db.prepare(`SELECT id,name FROM users WHERE active=1 AND role='agent' AND ${scopeSql(u, 'id')} ORDER BY name`).all().map(a => Object.assign(a, { ids: [a.id] }, per([a.id])));
  else if (u.role === 'supervisor' || u.role === 'admin') team = db.prepare(`SELECT id,name,team FROM users WHERE active=1 AND role='manager' AND ${scopeSql(u, 'id')} ORDER BY name`).all().map(m => { const ids = [m.id, ...db.prepare('SELECT id FROM users WHERE reports_to=? AND active=1').all(m.id).map(r => r.id)]; return Object.assign(m, { ids }, per(ids)); });
  const sims = can(u, 'gsm.view') && ['admin', 'supervisor'].includes(u.role) ? db.prepare('SELECT p.endpoint,p.port,p.intl,p.operator,p.sim_number,p.blocked,p.reg_state,p.daily_cap cap,(SELECT COUNT(*) FROM calls c WHERE c.port=p.endpoint AND c.start>=?) used FROM gsm_ports p WHERE p.enabled=1 ORDER BY p.gateway,p.port').all(from).map(p => ({ endpoint: p.endpoint, port: p.port, intl: p.intl, operator: p.operator, cap: p.cap, used: p.used, state: p.blocked ? 'blocked' : p.reg_state === 'offline' ? 'offline' : 'online', number: mask(p.sim_number) })) : null;
  return { role: u.role, totals: Object.assign(totals(calls), { inbound: calls.filter(c => c.direction === 'in').length, missed: calls.filter(c => c.direction === 'in' && c.result !== 'connected').length }), hourly, results: Object.entries(by).map(([result, n]) => ({ result, n })).sort((a, b) => b.n - a.n),
    callbacks: { open: open.length, late: open.filter(c => t - c.last_missed_at > 3600000).length, rows: open.slice(0, 6).map(c => Object.assign(c, { phone: mask(c.phone) })) }, wrapups: isCaller(u.role) ? wrapups(u, mask).length : 0, team, sims,
    crm: u.role === 'admin' ? crm.counts(from) : null, uploads: u.role === 'admin' ? recordings.counts(from) : null, uploadsOn: getSetting('recording_upload') === '1', crmMode: getSetting('crm_mode') };
}
const wrapups = (u, mask) => db.prepare("SELECT c.id,c.start,c.talk_sec,c.direction,c.lead_id,l.name lead_name,c.phone,l.grade,l.procedure FROM calls c LEFT JOIN leads l ON l.id=c.lead_id WHERE c.user_id=? AND c.crm_state='missing' AND c.start>=? ORDER BY c.start DESC LIMIT 100").all(u.id, Date.now() - 7 * 86400000).map(c => Object.assign(c, { phone: mask(c.phone), lead_name: callbacks.STRANGERS.includes(c.lead_name) ? null : c.lead_name }));

function traceOf(u, id, mask) {
  const c = db.prepare('SELECT c.*,u.name agent,l.name lead_name,l.crm_lead_id,k.name campaign FROM calls c LEFT JOIN users u ON u.id=c.user_id LEFT JOIN leads l ON l.id=c.lead_id LEFT JOIN campaigns k ON k.id=c.campaign_id WHERE c.id=?').get(id);
  if (!c || !c.end) throw new HttpError(404, 'Call not found');
  if (c.user_id ? !inScope(u, c.user_id) : ['agent', 'manager'].includes(u.role)) throw new HttpError(403, 'Not in your team');
  let events = eventsOf(id); if (!events.length) events = eventsOf(id.replace(/-[MT].*$/, ''));   // an agent's missed offer or a transferred part belongs to the same call
  if (!events.length) events = [{ ts: c.start, type: 'created', detail: c.direction === 'in' ? 'Incoming call' : 'Outgoing call' }, ...(c.connect ? [{ ts: c.connect, type: 'bridged', detail: '' }] : []), { ts: c.end, type: 'hangup', detail: 'Steps were not recorded for this call' }];
  const sim = c.port && db.prepare('SELECT port, sim_number FROM gsm_ports WHERE endpoint=?').get(c.port), file = /\.(wav|mp3)$/.test(c.recording || '') || c.recording_s3_key;
  const state = file ? 'ready' : c.result !== 'connected' ? 'none' : c.recording === 'failed' ? 'failed' : c.recording === 'off' ? 'off' : getSetting('telephony_driver') === 'simulator' ? 'sample' : 'none';
  const { recording: _r, recording_s3_key: _k, extra: _e, ...call } = c;
  return { call: Object.assign(call, { phone: mask(c.phone), sim: c.port ? { port: sim ? sim.port : +c.port.slice(-2), number: mask(sim && sim.sim_number) } : null }), events, recording: { state, seconds: c.talk_sec } };
}

async function handle({ u, p, M, body, engine, mask }) {
  let m; const post = M === 'POST';
  if (p === '/api/dashboard') return dashboard(u, mask);
  if (p === '/api/agent/up-next') { need(u, 'call.make'); return engine.upNext(engine.agents.get(u.id)).map(l => { const x = named({ id: l.id, name: l.name, phone: mask(l.phone), city: l.city, procedure: l.procedure, source: l.source, grade: l.grade, attempts: l.attempts, followup_at: l.followup_at, last_comment: l.last_comment, status: l.status, history: history(l.id) }); return l.callback_id ? Object.assign(x, { callback_id: l.callback_id, missed_at: l.missed_at, missed_count: l.missed_count }) : x; }); }
  if (p === '/api/agent/pending-wrapups') { need(u, 'call.make'); return wrapups(u, mask); }
  if ((m = /^\/api\/agent\/pending-wrapups\/([\w-]+)$/.exec(p)) && post) { need(u, 'call.make'); engine.lateWrap(u.id, m[1], await body()); return { ok: true }; }
  if (p === '/api/callbacks') { need(u, 'call.make', 'leads.assign'); return callbacks.list(u, dayStart()).map(c => Object.assign(c, { phone: mask(c.phone) })); }
  if ((m = /^\/api\/callbacks\/(\d+)\/(assign|close)$/.exec(p)) && post) { need(u, 'leads.assign'); const b = await body(); if (m[2] === 'assign') callbacks.assign(u, +m[1], +b.userId); else callbacks.close(u, +m[1], b.reason); return { ok: true }; }
  if ((m = /^\/api\/calls\/([\w-]+)\/trace$/.exec(p))) { need(u, 'recording.play'); return traceOf(u, m[1], mask); }
  if (p === '/api/admin/crm-outbox') { need(u, 'system.manage'); return crm.outbox(dayStart()); }
  if ((m = /^\/api\/admin\/crm-outbox\/(\d+)\/resend$/.exec(p)) && post) { need(u, 'system.manage'); if (!crm.resend(+m[1], u.id)) throw new HttpError(404, 'Not found'); return { ok: true }; }
  if (p === '/api/admin/recordings') { need(u, 'system.manage'); return recordings.list(dayStart()); }
  if ((m = /^\/api\/admin\/recordings\/([\w-]+)\/retry$/.exec(p)) && post) { need(u, 'system.manage'); if (!recordings.retry(m[1])) throw new HttpError(404, 'Not found'); return { ok: true }; }
  return undefined;
}
module.exports = { handle, history, named };
