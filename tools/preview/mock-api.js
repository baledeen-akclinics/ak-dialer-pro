// Sample answers for the Module 2 endpoints that the server does not have yet (docs: 02-calling.md, §13).
// They read the preview's own database through the real scope rules, so each role sees only its people.
'use strict';
const { db } = require('../../server/db');
const auth = require('../../server/auth');
const { scopeSql, inScope, can, isCaller } = require('../../server/scope');
const { HttpError } = require('../../server/http-error');

const today = () => new Date().setHours(0, 0, 0, 0);
const hash = s => { let h = 7; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 1000003; return h; };
const masked = p => 'xxxxxx' + String(p || '').slice(-4);
const DETAIL = { no_answer: ['18 No user responding', '19 No answer', '20 Switched off or out of coverage'], busy: ['17 User busy'], rejected: ['21 Call rejected'], invalid_number: ['1 Unallocated number', '28 Invalid number format'], invalid: ['1 Unallocated number'], network_failure: ['34 No circuit available', '38 Network out of order'], congestion: ['34 No circuit available'] };
const detail = c => { const d = DETAIL[c.result]; return d ? 'Q.850 ' + d[hash(c.id) % d.length] : ''; };
const simNo = port => port ? '98xxxx' + String(1000 + hash(port) % 9000) : null;
const person = id => id ? (db.prepare('SELECT name FROM users WHERE id=?').get(id) || {}).name : null;
const need = (u, ...perms) => { if (!perms.some(p => can(u, p))) throw new HttpError(403, 'Not allowed for your role'); };

function userOf(req) {
  const m = /(?:^|;\s*)akd_preview=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie || ''); return m ? auth.sessionUser(m[1]) : null;
}

// ---------- missed-call callbacks ----------
let CB = null;
function callbacks() {
  if (CB) return CB;
  const rows = db.prepare("SELECT c.id call_id, c.phone, c.start, c.lead_id, l.name lead_name, l.grade, l.source, l.assigned_user_id owner FROM calls c JOIN leads l ON l.id=c.lead_id WHERE c.direction='in' AND c.result IN ('abandoned','missed') AND c.start>=? ORDER BY c.start DESC").all(today());
  const seen = new Set(); CB = [];
  for (const r of rows) { if (seen.has(r.phone)) continue; seen.add(r.phone); const h = hash(r.call_id), status = ['pending', 'pending', 'attempted', 'connected', 'pending', 'closed'][h % 6];
    CB.push({ id: CB.length + 1, phone: r.phone, lead_id: r.lead_id, lead_name: h % 9 ? r.lead_name : null, grade: h % 9 ? r.grade : null, source: r.source, owner_user_id: h % 11 ? r.owner : null, status, first_missed_at: r.start - (h % 3) * 600000, last_missed_at: r.start, missed_count: 1 + h % 3, attempts: status === 'pending' ? 0 : 1 + h % 2, close_reason: status === 'closed' ? 'wrong_number' : status === 'connected' ? 'reached' : null }); }
  return CB;
}
const cbVisible = u => callbacks().filter(c => u.role === 'agent' ? c.owner_user_id === u.id : c.owner_user_id ? inScope(u, c.owner_user_id) : u.role !== 'agent');
const cbOut = (u, c) => Object.assign({}, c, { phone: masked(c.phone), owner: person(c.owner_user_id) });
const isOpen = c => c.status === 'pending' || c.status === 'attempted';

// ---------- dashboard ----------
function dashboard(u) {
  const mine = `(${scopeSql(u, 'c.user_id')} OR (c.user_id IS NULL AND ${scopeSql(u, 'l.assigned_user_id')}))`, from = today();   // a call nobody took counts for the lead's owner
  const calls = db.prepare(`SELECT c.user_id,c.direction,c.result,c.start,c.talk_sec,c.status_id FROM calls c LEFT JOIN leads l ON l.id=c.lead_id WHERE c.start>=? AND c.result<>'dialing' AND ${mine}`).all(from);
  const conn = calls.filter(c => c.result === 'connected'), sum = (a, k) => a.reduce((t, c) => t + (c[k] || 0), 0), appts = conn.filter(c => c.status_id === 6).length;
  const hourly = []; for (let h = Math.min(9, ...calls.map(c => new Date(c.start).getHours())); h <= Math.max(new Date().getHours(), 9); h++) { const a = calls.filter(c => new Date(c.start).getHours() === h); hourly.push({ h, connected: a.filter(c => c.result === 'connected').length, other: a.filter(c => c.result !== 'connected').length }); }
  const by = {}; for (const c of calls) { const r = c.result === 'invalid' ? 'invalid_number' : c.result === 'congestion' ? 'network_failure' : c.result; by[r] = (by[r] || 0) + 1; }
  const cb = cbVisible(u), open = cb.filter(isOpen);
  const totals = a => ({ calls: a.length, connected: a.filter(c => c.result === 'connected').length, talk: sum(a, 'talk_sec'), appts: a.filter(c => c.result === 'connected' && c.status_id === 6).length });
  let team = [];
  if (u.role === 'manager') team = db.prepare(`SELECT id,name FROM users WHERE active=1 AND role='agent' AND ${scopeSql(u, 'id')} ORDER BY name`).all().map(a => Object.assign(a, { ids: [a.id] }, totals(calls.filter(c => c.user_id === a.id)), { callbacks: open.filter(c => c.owner_user_id === a.id).length }));
  else if (u.role === 'supervisor' || u.role === 'admin') team = db.prepare(`SELECT id,name,team FROM users WHERE active=1 AND role='manager' AND ${scopeSql(u, 'id')} ORDER BY name`).all().map(m => { const ids = [m.id, ...db.prepare('SELECT id FROM users WHERE reports_to=? AND active=1').all(m.id).map(r => r.id)]; return Object.assign(m, { ids }, totals(calls.filter(c => ids.includes(c.user_id))), { callbacks: open.filter(c => ids.includes(c.owner_user_id)).length }); });
  const sims = u.role === 'admin' || u.role === 'supervisor' ? db.prepare('SELECT p.endpoint,p.port,p.intl,p.operator,p.daily_cap cap,(SELECT COUNT(*) FROM calls c WHERE c.port=p.endpoint AND c.start>=?) used FROM gsm_ports p ORDER BY p.port').all(from).map(s => Object.assign(s, { state: s.port === 7 ? 'blocked' : s.port === 14 ? 'offline' : 'online', number: simNo(s.endpoint) })) : null;
  return { role: u.role, totals: Object.assign(totals(calls), { appts, inbound: calls.filter(c => c.direction === 'in').length, missed: calls.filter(c => c.direction === 'in' && c.result !== 'connected').length }), hourly, results: Object.entries(by).map(([result, n]) => ({ result, n })).sort((a, b) => b.n - a.n),
    callbacks: { open: open.length, late: open.filter(c => Date.now() - c.last_missed_at > 3600000).length, rows: open.sort((a, b) => a.last_missed_at - b.last_missed_at).slice(0, 6).map(c => cbOut(u, c)) }, wrapups: isCaller(u.role) ? wrapups(u).length : 0, team, sims,
    crm: u.role === 'admin' ? count(outbox()) : null, uploads: u.role === 'admin' ? count(uploads()) : null };
}
const count = rows => rows.reduce((o, r) => { o[r.state] = (o[r.state] || 0) + 1; return o; }, {});

const DONE = new Set();
const wrapups = u => db.prepare("SELECT c.id,c.start,c.talk_sec,c.direction,c.lead_id,l.name lead_name,l.phone,l.grade,l.procedure FROM calls c JOIN leads l ON l.id=c.lead_id WHERE c.user_id=? AND c.crm_state='missing' AND c.start>=? ORDER BY c.start DESC").all(u.id, today()).filter(c => !DONE.has(c.id)).map(c => Object.assign(c, { phone: masked(c.phone) }));

// ---------- up next (agent) ----------
function upNext(u) {
  const f = "SELECT l.id,l.name,l.phone,l.city,l.procedure,l.source,l.grade,l.attempts,l.followup_at,l.last_comment,l.status FROM leads l WHERE l.assigned_user_id=? AND l.status IN ('new','retry','callback') ";
  const rows = db.prepare(f + 'AND l.followup_at IS NOT NULL AND l.followup_at<? ORDER BY l.followup_at LIMIT 40').all(u.id, new Date(Date.now() + 86400000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)).concat(db.prepare(f + 'AND l.followup_at IS NULL ORDER BY l.priority,l.id LIMIT 25').all(u.id));
  const missed = cbVisible(u).filter(c => isOpen(c) && c.owner_user_id === u.id).map(c => { const l = db.prepare(f.replace("l.assigned_user_id=? AND l.status IN ('new','retry','callback') ", 'l.id=?')).get(c.lead_id); return Object.assign({}, l, { callback_id: c.id, missed_at: c.last_missed_at, missed_count: c.missed_count }); });
  const ids = new Set(missed.map(l => l.id)); return missed.concat(rows.filter(l => !ids.has(l.id))).map(l => Object.assign(l, { phone: masked(l.phone), history: history(l.id) }));
}
const history = id => db.prepare("SELECT c.id,c.start,c.direction,c.result,c.talk_sec,c.status_id,c.comment,u.name agent FROM calls c LEFT JOIN users u ON u.id=c.user_id WHERE c.lead_id=? AND c.result<>'dialing' ORDER BY c.start DESC LIMIT 4").all(id);

// ---------- call trace ----------
function trace(u, id) {
  const c = db.prepare('SELECT c.*,u.name agent,l.name lead_name,l.crm_lead_id,k.name campaign FROM calls c LEFT JOIN users u ON u.id=c.user_id LEFT JOIN leads l ON l.id=c.lead_id LEFT JOIN campaigns k ON k.id=c.campaign_id WHERE c.id=?').get(id);
  if (!c || c.result === 'dialing' || !c.end) throw new HttpError(404, 'Call not found');
  if (c.user_id ? !inScope(u, c.user_id) : u.role === 'agent' || u.role === 'manager') throw new HttpError(403, 'Not in your team');
  const e = [], inbound = c.direction === 'in', ok = c.result === 'connected', end = c.end || c.start; const add = (ts, type, d) => e.push({ ts: Math.round(ts), type, detail: d || '' });
  add(c.start, 'created', inbound ? 'Incoming call' : 'Agent clicked Call');
  if (c.port) add(c.start + 40, 'port_selected', `SIM ${+c.port.slice(-2)} · ${simNo(c.port)}`);
  if (inbound) { add(c.start + 900, 'queued', c.campaign || ''); if (c.user_id) add(c.start + (c.queue_sec || 0) * 1000 + 1200, 'offered', c.agent); if (ok) add(c.connect, 'answered_by_agent', c.agent); else add(end - 200, c.result === 'missed' ? 'agent_missed' : 'abandoned', c.result === 'missed' ? c.agent + ' did not answer in 20 s' : 'Patient hung up while waiting'); }
  else { add(c.start + 300, 'agent_leg_ringing', c.agent); add(c.start + 1500, 'agent_leg_answered', c.agent); add(c.start + 1700, 'customer_dialing', masked(c.phone)); if (!['invalid_number', 'invalid', 'network_failure', 'congestion'].includes(c.result)) add(c.start + 4200, 'customer_ringing'); if (ok) add(c.connect, 'customer_answered'); }
  if (ok) { add(c.connect + 120, 'bridged'); add(c.connect + 200, 'recording_started'); if (c.hold_sec) { const h = c.connect + c.talk_sec * 400; add(h, 'hold'); add(h + c.hold_sec * 1000, 'unhold'); } }
  add(end, 'hangup', ok ? (c.hangup_by === 'agent' ? 'Agent ended the call' : 'Patient ended the call') : detail(c));
  if (ok && c.wrap_end) { add(c.wrap_end, 'wrapup_saved', c.agent); add(c.wrap_end + 80, 'crm_queued', 'Dry run: nothing is sent to the CRM'); }
  if (!ok && inbound) add(end + 60, 'callback_created');
  return { call: Object.assign(c, { phone: masked(c.phone), result_detail: detail(c), sim: c.port ? { port: +c.port.slice(-2), number: simNo(c.port) } : null, crm_call_log_id: null }), events: e.sort((a, b) => a.ts - b.ts), recording: { state: !ok ? 'none' : 'sample', seconds: c.talk_sec } };
}

// ---------- admin queues ----------
let OUT = null, UP = null;
function outbox() {
  if (OUT) return OUT;
  OUT = db.prepare("SELECT c.id call_id,c.wrap_end,c.status_id,c.comment,c.followup,u.name agent,l.name lead_name FROM calls c JOIN users u ON u.id=c.user_id JOIN leads l ON l.id=c.lead_id WHERE c.result='connected' AND c.wrap_end IS NOT NULL AND c.crm_state<>'missing' ORDER BY c.start DESC LIMIT 160").all().map((c, i) => {
    const h = hash(c.call_id) % 40, state = i < 3 ? 'pending' : h === 0 ? 'failed' : h === 1 ? 'blocked' : 'synced';
    return { id: i + 1, call_id: c.call_id, agent: c.agent, lead_name: c.lead_name, state, attempts: state === 'pending' ? 0 : 1, created_at: c.wrap_end, synced_at: state === 'synced' ? c.wrap_end + 2400 : null, crm_call_log_id: state === 'synced' ? 880000 + i : null, error: state === 'failed' ? 'Follow-up date must be a working day' : state === 'blocked' ? 'Lead has no CRM number yet' : null, body: { lead_status_id: c.status_id, call_summary: c.comment, followup_date: c.followup } };
  }); return OUT;
}
function uploads() {
  if (UP) return UP;
  UP = db.prepare("SELECT c.id call_id,c.end,c.talk_sec,u.name agent FROM calls c JOIN users u ON u.id=c.user_id WHERE c.result='connected' AND c.end IS NOT NULL ORDER BY c.start DESC LIMIT 140").all().map((c, i) => {
    const h = hash(c.call_id) % 50, state = i === 0 ? 'converting' : i === 1 ? 'uploading' : i < 5 ? 'pending' : h === 0 ? 'failed' : 'done';
    return { call_id: c.call_id, agent: c.agent, seconds: c.talk_sec, state, attempts: state === 'failed' ? 10 : state === 'done' ? 1 : 0, bytes: c.talk_sec * 4000, ended_at: c.end, updated_at: c.end + 20000, error: state === 'failed' ? 'Upload timed out' : null };
  }); return UP;
}

const readBody = req => new Promise((ok, no) => { let s = ''; req.on('data', d => { s += d; if (s.length > 1e5) req.destroy(); }); req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { no(new HttpError(400, 'Bad request')); } }); req.on('error', no); });

async function answer(u, method, p, q, req) {
  let m;
  if (p === '/api/dashboard') return dashboard(u);
  if (p === '/api/agent/up-next') { need(u, 'call.make'); return upNext(u); }
  if (p === '/api/agent/pending-wrapups') { need(u, 'call.make'); return wrapups(u); }
  if ((m = /^\/api\/agent\/pending-wrapups\/([A-Z0-9-]+)$/.exec(p)) && method === 'POST') { need(u, 'call.make'); await readBody(req); DONE.add(m[1]); return { ok: true }; }
  if (p === '/api/callbacks') { need(u, 'call.make', 'leads.assign'); return cbVisible(u).map(c => cbOut(u, c)); }
  if ((m = /^\/api\/callbacks\/(\d+)\/(assign|close)$/.exec(p)) && method === 'POST') {
    need(u, 'leads.assign'); const b = await readBody(req), c = cbVisible(u).find(x => x.id === +m[1]); if (!c) throw new HttpError(404, 'Callback not found'); if (!isOpen(c)) throw new HttpError(409, 'This callback is already closed');
    if (m[2] === 'assign') { if (!inScope(u, +b.userId)) throw new HttpError(403, 'Not in your team'); c.owner_user_id = +b.userId; } else { if (!['reached_other_way', 'wrong_number', 'spam', 'duplicate', 'other'].includes(b.reason)) throw new HttpError(400, 'Choose a reason'); c.status = 'closed'; c.close_reason = b.reason; }
    return cbOut(u, c);
  }
  if ((m = /^\/api\/calls\/([A-Z0-9-]+)\/trace$/.exec(p))) { need(u, 'recording.play'); return trace(u, m[1]); }
  if (p === '/api/admin/crm-outbox') { need(u, 'system.manage'); return outbox(); }
  if ((m = /^\/api\/admin\/crm-outbox\/(\d+)\/resend$/.exec(p)) && method === 'POST') { need(u, 'system.manage'); const r = outbox().find(x => x.id === +m[1]); if (!r) throw new HttpError(404, 'Not found'); Object.assign(r, { state: 'pending', error: null }); return r; }
  if (p === '/api/admin/recordings') { need(u, 'system.manage'); return uploads(); }
  if ((m = /^\/api\/admin\/recordings\/([A-Z0-9-]+)\/retry$/.exec(p)) && method === 'POST') { need(u, 'system.manage'); const r = uploads().find(x => x.call_id === m[1]); if (!r) throw new HttpError(404, 'Not found'); Object.assign(r, { state: 'pending', attempts: 0, error: null }); return r; }
  if (p === '/api/sup/monitor/leave' && method === 'POST') { need(u, 'monitor.listen'); return { ok: true }; }
  return undefined;
}
async function handle(req, res, url) {
  const p = url.pathname; if (!/^\/api\/(dashboard$|agent\/(up-next|pending-wrapups)|callbacks|calls\/[^/]+\/trace$|sup\/monitor\/leave$|admin\/(crm-outbox|recordings))/.test(p)) return false;
  let code = 200, out; const u = userOf(req);
  try { if (!u) throw new HttpError(401, 'Please sign in'); out = await answer(u, req.method, p, url.searchParams, req); if (out === undefined) throw new HttpError(404, 'Not found'); }
  catch (e) { if (!(e instanceof HttpError)) throw e; code = e.code; out = { error: e.message }; }
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out)); return true;
}
module.exports = { handle, userOf };
