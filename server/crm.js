// New-CRM connector.
//  - Every finished call is sent through the CRM's own API (POST /leads/{id}/call-logs), as the agent who made it, from a
//    queue that survives restarts (crm_outbox). Modes in Settings: off | dry_run (kept here, nothing sent) | live.
//  - The database connection below only reads: follow-up import and the conversion report.
'use strict';
const { db, getSetting, audit } = require('./db');
const { localDateTime } = require('./engine');
const { trace } = require('./trace');
const auth = require('./auth');
const crmApi = require('./crm-api');

let pool = null, poolKey = '';
async function getPool() {
  let mysql; try { mysql = require('mysql2/promise'); } catch (e) { throw new Error('mysql2 module missing — run "npm install" in the app folder'); }
  const key = ['crm_host', 'crm_port', 'crm_user', 'crm_pass', 'crm_db'].map(getSetting).join('|');
  if (!pool || key !== poolKey) { if (pool) pool.end().catch(() => {}); pool = mysql.createPool({ host: getSetting('crm_host'), port: +getSetting('crm_port') || 3306, user: getSetting('crm_user'), password: getSetting('crm_pass'), database: getSetting('crm_db'), connectionLimit: 4, timezone: '+05:30' }); poolKey = key; }
  return pool;
}
// ---------------- call logs → CRM API ----------------
const iso = s => s ? s.slice(0, 10) + 'T' + s.slice(11, 19) + '+05:30' : undefined;
const RESULT = { no_answer: 'no answer', busy: 'busy', rejected: 'declined', invalid_number: 'invalid number', network_failure: 'network problem', machine: 'answering machine', cancelled: 'cancelled' };
const hms = s => { s = Math.max(0, Math.round(s || 0)); return [Math.floor(s / 3600), Math.floor(s % 3600 / 60), s % 60].map(n => String(n).padStart(2, '0')).join(':'); };   // the CRM stores TIME (H:i:s)
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
function bodyOf(row, res, connected) {
  return clean({ connection_status: connected ? 'connected' : 'not_connected', call_summary: res.comment, call_duration: hms(connected ? (row.talk_sec || 0) + (row.hold_sec || 0) : 0), lead_status: res.statusId, followup_date: iso(res.followup),
    procedure_category_id: res.pc, cost_given_to_lead: res.cost, is_kd_case: res.kd, potential: res.pot, tentative_procedure_date: res.tpd, expected_patient_budget: res.budget, expected_procedure_date: res.epd });
}
// next try for a patient we did not reach: two hours from now or the date already set, inside the CRM's follow-up hours
function nextFollowup(lead) {
  const lo = getSetting('followup_min') || '10:00', hi = getSetting('followup_max') || '19:00', two = localDateTime(Date.now() + 2 * 3600000);
  const s = lead.followup_at && lead.followup_at > two ? lead.followup_at : two, hm = s.slice(11, 16);
  if (hm < lo) return s.slice(0, 10) + ' ' + lo + ':00'; if (hm <= hi) return s.slice(0, 16) + ':00';
  return localDateTime(Date.parse(s.slice(0, 10) + 'T12:00:00+05:30') + 86400000).slice(0, 10) + ' ' + lo + ':00';
}
const setCall = (id, state) => db.prepare('UPDATE calls SET crm_state=? WHERE id=?').run(state, id);
function campaignSyncs(campaignId) { const c = campaignId ? db.prepare('SELECT crm_sync FROM campaigns WHERE id=?').get(campaignId) : null; return !c || c.crm_sync; }
function enqueue(callId, lead, authorId, body) {   // one entry per call, whatever happens
  const st = lead.crm_lead_id ? 'pending' : 'blocked';
  if (!db.prepare('INSERT OR IGNORE INTO crm_outbox(call_id,crm_lead_id,author_user_id,body,state,last_error,created_at) VALUES(?,?,?,?,?,?,?)').run(callId, lead.crm_lead_id || null, authorId || null, JSON.stringify(body), st, st === 'blocked' ? 'This patient is not in the CRM yet' : null, Date.now()).changes) return;
  setCall(callId, st === 'blocked' ? 'local' : 'queued'); if (st === 'pending') trace(callId, 'crm_queued');
}
function attach(engine) {
  engine.on('disposed', ({ call, res, agent }) => {
    if (!res) return setCall(call.id, 'missing');
    const lead = call.lead && db.prepare('SELECT * FROM leads WHERE id=?').get(call.lead.id);
    if (!lead || getSetting('crm_mode') === 'off' || !campaignSyncs(call.campaignId)) return setCall(call.id, 'local');
    enqueue(call.id, lead, agent.id, bodyOf(db.prepare('SELECT * FROM calls WHERE id=?').get(call.id), res, true));
  });
  engine.on('autolog', ({ call, result }) => {
    const lead = call.lead && db.prepare('SELECT * FROM leads WHERE id=?').get(call.lead.id);
    if (!lead || !lead.crm_lead_id || getSetting('crm_mode') === 'off' || getSetting('crm_log_unconnected') === '0' || !campaignSyncs(call.campaignId)) return;
    enqueue(call.id, lead, call.reservedFor || lead.assigned_user_id, bodyOf({}, { comment: `Not connected – ${RESULT[result] || result} (auto-logged by dialer)`, followup: result === 'invalid_number' || (crmApi.statusRule(lead.grade) || {}).appt ? null : nextFollowup(lead) }, false));
  });
  // The server stopped while a log was being sent. The CRM has no way to recognise a repeat, so a person decides.
  db.prepare("UPDATE crm_outbox SET state='failed', last_error=? WHERE state='sending'").run(MAYBE);
  setInterval(() => work().catch(e => console.error('[crm]', e.message)), 5000).unref();
}
const MAYBE = 'No clear answer from the CRM. Check the patient’s call log there before sending again';
const NOT_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'];   // the CRM was never reached
const WAIT = [30, 60, 120, 300, 900, 3600];
const safe = s => String(s || '').replace(/\d{8,}/g, '…').slice(0, 300);   // never keep a phone number from an error text
function reason(b, status) {
  if (status === 403) return 'The CRM does not let this agent save call logs (permission missing)';
  if (status === 404) return 'This patient is no longer in the CRM';
  const f = b && (b.fields_error || b.errors || (b.data && b.data.errors)); const t = f && typeof f === 'object' ? Object.values(f).flat().filter(x => typeof x === 'string').join(' ') : ''; return safe(t || b && b.message || 'The CRM refused this call log'); }
let busy = false;
async function work() {
  const mode = getSetting('crm_mode'); if (busy || mode === 'off') return; busy = true;
  try {
    // logs of one patient go in the order the calls were made
    const rows = db.prepare("SELECT * FROM crm_outbox o WHERE state='pending' AND next_try_at<=? AND NOT EXISTS (SELECT 1 FROM crm_outbox p WHERE p.crm_lead_id=o.crm_lead_id AND p.id<o.id AND p.state IN ('pending','sending')) ORDER BY id LIMIT 20").all(Date.now());
    for (const r of rows) {
      if (mode !== 'live') { db.prepare("UPDATE crm_outbox SET state='dry_run' WHERE id=?").run(r.id); setCall(r.call_id, 'dry_run'); continue; }
      await sendOne(r);
    }
  } finally { busy = false; }
}
async function sendOne(r) {
  const later = (msg, tries = r.attempts + 1) => {
    if (tries >= 12) return fail(msg); db.prepare("UPDATE crm_outbox SET state='pending', attempts=?, next_try_at=?, last_error=? WHERE id=?").run(tries, Date.now() + WAIT[Math.max(0, Math.min(tries, WAIT.length) - 1)] * 1000, msg, r.id);
  };
  const fail = msg => { db.prepare("UPDATE crm_outbox SET state='failed', attempts=attempts+1, last_error=? WHERE id=?").run(msg, r.id); setCall(r.call_id, 'failed'); trace(r.call_id, 'crm_failed', msg); };
  let token; try { token = await auth.crmToken(r.author_user_id); } catch (e) {
    if (Date.now() - r.created_at > 86400000) return fail('The agent has not signed in with their CRM account for a day'); return later('Waiting for the agent to sign in with their CRM account', r.attempts);
  }
  db.prepare("UPDATE crm_outbox SET state='sending' WHERE id=?").run(r.id);
  const a = await auth.crmRequest('POST', `/leads/${+r.crm_lead_id}/call-logs`, { token, body: JSON.parse(r.body), timeout: 20000 });
  if (a.status >= 200 && a.status < 300 && a.data) {
    const id = +a.data.call_log_id || null; db.prepare("UPDATE crm_outbox SET state='synced', attempts=attempts+1, crm_call_log_id=?, synced_at=?, last_error=NULL WHERE id=?").run(id, Date.now(), r.id);
    db.prepare("UPDATE calls SET crm_state='written', crm_call_log_id=? WHERE id=?").run(id, r.call_id); return trace(r.call_id, 'crm_synced');
  }
  if ([401, 429, 500, 502, 503].includes(a.status)) return later(a.status === 401 ? 'The CRM did not accept the agent’s sign-in' : 'The CRM is busy or has a problem (' + a.status + ')');
  if (a.status === 0 && NOT_SENT.includes(a.error)) return later('The CRM could not be reached');
  if (a.status === 0 || a.status === 504 || a.status < 400) return fail(MAYBE);
  fail(reason(a.body, a.status));
}
const outbox = from => db.prepare("SELECT o.id, o.call_id, u.name agent, l.name lead_name, o.state, o.attempts, o.created_at, o.synced_at, o.crm_call_log_id, o.last_error error, o.body FROM crm_outbox o LEFT JOIN calls c ON c.id=o.call_id LEFT JOIN leads l ON l.id=c.lead_id LEFT JOIN users u ON u.id=o.author_user_id WHERE o.state IN ('pending','sending','failed','blocked') OR o.created_at>=? ORDER BY o.id DESC LIMIT 1000").all(from).map(r => Object.assign(r, { body: JSON.parse(r.body) }));
const counts = from => Object.fromEntries(db.prepare("SELECT state, COUNT(*) n FROM crm_outbox WHERE state IN ('pending','sending','failed','blocked') OR created_at>=? GROUP BY state").all(from).map(r => [r.state, r.n]));
function resend(id, byUser) {
  const r = db.prepare('SELECT o.*, l.crm_lead_id now_id FROM crm_outbox o LEFT JOIN calls c ON c.id=o.call_id LEFT JOIN leads l ON l.id=c.lead_id WHERE o.id=?').get(id); if (!r) return null;
  if (!['failed', 'blocked', 'dry_run'].includes(r.state)) throw new Error('This call log is already sent or waiting');
  const lead = r.crm_lead_id || r.now_id; if (!lead) throw new Error('This patient is not in the CRM yet');
  db.prepare("UPDATE crm_outbox SET state='pending', attempts=0, next_try_at=0, last_error=NULL, crm_lead_id=? WHERE id=?").run(lead, id); setCall(r.call_id, 'queued'); audit(byUser, 'crm-resend', r.call_id); return true;
}
// Pull a day's follow-up list from New-CRM into a campaign, assigning each lead to the agent mapped to its CRM owner.
async function importFollowups({ campaignId, date, statuses }) {
  const p = await getPool();
  const st = (statuses && statuses.length ? statuses : [3, 4, 5, 6, 7, 8, 9, 21]).map(Number).filter(Boolean);
  const [rows] = await p.query(`SELECT l.id, l.name, l.mobile, l.city, l.lead_status_id, l.lead_owner_id, l.followup_date, pc.name AS proc, ls.source AS src
    FROM leads l LEFT JOIN procedure_categories pc ON pc.id=l.procedure_category_id LEFT JOIN lead_sources ls ON ls.id=l.lead_source_id
    WHERE l.deleted_at IS NULL AND l.followup_date >= ? AND l.followup_date < DATE_ADD(?, INTERVAL 1 DAY) AND l.lead_status_id IN (${st.map(() => '?').join(',')})`, [date, date, ...st]);
  const owners = Object.fromEntries(db.prepare("SELECT id, crm_user_id FROM users WHERE crm_user_id IS NOT NULL AND role IN ('agent','manager')").all().map(u => [u.crm_user_id, u.id]));
  const ins = db.prepare("INSERT INTO leads(campaign_id,crm_lead_id,name,phone,city,procedure,source,grade,assigned_user_id,status,followup_at,priority,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const exists = db.prepare("SELECT id FROM leads WHERE campaign_id=? AND crm_lead_id=? AND status IN ('new','retry','callback')");
  let added = 0, skipped = 0;
  db.exec('BEGIN');
  for (const r of rows) {
    const phone = String(r.mobile || '').replace(/\D/g, '').slice(-10); if (phone.length !== 10 || exists.get(campaignId, r.id)) { skipped++; continue; }
    ins.run(campaignId, r.id, r.name, phone, r.city, r.proc, r.src, r.lead_status_id, owners[r.lead_owner_id] || null, 'new', r.followup_date ? localDateTime(new Date(r.followup_date).getTime()) : null, r.lead_status_id >= 8 ? 1 : 3, Date.now()); added++;
  }
  db.exec('COMMIT');
  return { found: rows.length, added, skipped };
}
// ---- Billing CRM (Old-CRM, intellig_emr_db) — optional, READ-ONLY: revenue for the conversion report ----
let bpool = null, bkey = '';
async function billPool() {
  if (!getSetting('bill_host')) return null;
  const mysql = require('mysql2/promise'); const key = ['bill_host', 'bill_port', 'bill_user', 'bill_pass', 'bill_db'].map(getSetting).join('|');
  if (!bpool || key !== bkey) { if (bpool) bpool.end().catch(() => {}); bpool = mysql.createPool({ host: getSetting('bill_host'), port: +getSetting('bill_port') || 3306, user: getSetting('bill_user'), password: getSetting('bill_pass'), database: getSetting('bill_db') || 'intellig_emr_db', connectionLimit: 2, timezone: '+05:30' }); bkey = key; }
  return bpool;
}
const chunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
// Campaign conversion: leads connected → appointments → walk-ins (New-CRM appointments attended) → revenue (Old-CRM bills).
// Each patient counts once, for the campaign of their LAST connected call in the period. Walk-ins and bills up to 30 days after the period count.
let _conv = { k: '', t: 0, v: null };
async function conversion({ from, to }) {
  const k = from + '-' + to; if (_conv.k === k && Date.now() - _conv.t < 10 * 60000) return _conv.v;
  if (!getSetting('crm_host')) throw new Error('Connect New-CRM first (Settings → CRM) — walk-ins come from New-CRM appointments');
  const calls = db.prepare(`SELECT c.phone, c.campaign_id, c.start, c.status_id FROM calls c WHERE c.start>=? AND c.start<? AND c.result='connected' ORDER BY c.start`).all(from, to);
  const last = {}; for (const c of calls) last[String(c.phone).slice(-10)] = c;   // latest connected call per patient
  const camps = Object.fromEntries(db.prepare('SELECT id, name FROM campaigns').all().map(c => [c.id, c.name]));
  const dialled = Object.fromEntries(db.prepare(`SELECT campaign_id, COUNT(DISTINCT lead_id) n FROM calls WHERE start>=? AND start<? GROUP BY campaign_id`).all(from, to).map(r => [r.campaign_id, r.n]));
  const phones = Object.keys(last).filter(p => /^\d{10}$/.test(p));
  const d0 = localDateTime(from).slice(0, 10), d1 = localDateTime(to + 30 * 86400000).slice(0, 10);
  const walk = new Set(), appt = new Set(), rev = {};
  const p = await getPool();
  for (const ch of chunks(phones, 400)) {
    const [rows] = await p.query(`SELECT RIGHT(mobile_number,10) ph, MAX(appointment_status=2) att FROM appointments WHERE appointment_date>=? AND appointment_date<? AND RIGHT(mobile_number,10) IN (${ch.map(() => '?').join(',')}) GROUP BY ph`, [d0, d1, ...ch]);
    for (const r of rows) { appt.add(r.ph); if (+r.att) walk.add(r.ph); }
  }
  const bp = await billPool(); let revenueSource = bp ? 'Old-CRM bills (total paid)' : 'not connected';
  if (bp) for (const ch of chunks(phones, 400)) {
    const [rows] = await bp.query(`SELECT RIGHT(cp.mobile,10) ph, SUM(pb.total_paid) paid FROM procedureBill pb JOIN clinic_patient cp ON cp.id=pb.patient_id
      WHERE (pb.cancelled IS NULL OR pb.cancelled=0) AND pb.is_dump=0 AND pb.patient_id<>0 AND pb.date>=? AND pb.date<? AND RIGHT(cp.mobile,10) IN (${ch.map(() => '?').join(',')}) GROUP BY ph`, [d0, d1, ...ch]);
    for (const r of rows) rev[r.ph] = +r.paid || 0;
  }
  const by = {};
  for (const ph of phones) { const c = last[ph]; const o = by[c.campaign_id] || (by[c.campaign_id] = { campaign: camps[c.campaign_id] || '(manual / no campaign)', leads_dialled: dialled[c.campaign_id] || 0, patients_connected: 0, appointments: 0, walk_ins: 0, paying_patients: 0, revenue: 0 });
    o.patients_connected++; if (appt.has(ph)) o.appointments++; if (walk.has(ph)) o.walk_ins++; if (rev[ph] > 0) { o.paying_patients++; o.revenue += rev[ph]; } }
  const rows = Object.values(by).map(o => Object.assign(o, { walkin_pct: o.patients_connected ? Math.round(1000 * o.walk_ins / o.patients_connected) / 10 : 0, revenue: Math.round(o.revenue), revenue_per_walkin: o.walk_ins ? Math.round(o.revenue / o.walk_ins) : 0 })).sort((a, b) => b.revenue - a.revenue || b.walk_ins - a.walk_ins);
  const v = { from, to, rows, revenueSource, note: 'Walk-ins = New-CRM appointments marked attended; revenue = Old-CRM procedure bills paid, up to 30 days after the period. Each patient counted once, for the campaign of their last connected call.' };
  _conv = { k, t: Date.now(), v }; return v;
}
async function test() { const p = await getPool(); const [r] = await p.query('SELECT COUNT(*) n FROM leads'); return { ok: true, leads: r[0].n }; }
async function testBilling() { const p = await billPool(); if (!p) throw new Error('Enter the Old-CRM server first'); const [r] = await p.query('SELECT COUNT(*) n FROM procedureBill'); return { ok: true, bills: r[0].n }; }
module.exports = { testBilling, attach, importFollowups, test, conversion, work, outbox, counts, resend, bodyOf, nextFollowup };
