// CRM REST API, per screen: one function per CRM endpoint, all through auth.crmCall (token, retry, log, error messages).
// Master lists (lead statuses, …) are the same for everyone, so a good answer is kept for 10 minutes.
'use strict';
const auth = require('./auth');
const { HttpError } = require('./http-error');

const TTL = 10 * 60000;
const cache = new Map();   // path → { at, body }
const fresh = path => { const c = cache.get(path); return c && Date.now() - c.at < TTL ? c.body : null; };

// GET /leads/lead-statuses → { status, code, message, data: { lead_statuses: [{ id, name, color, is_lost, max_followup_days, followup_locked_to_appointment }] } }
const STATUSES = '/leads/lead-statuses';
async function leadStatuses(userId) {
  const hit = fresh(STATUSES); if (hit) return hit;
  const body = await auth.crmCall(userId, 'GET', STATUSES);
  const list = body && body.data && body.data.lead_statuses;
  if (!Array.isArray(list) || !list.length || !list.every(s => Number.isInteger(s.id) && typeof s.name === 'string')) {
    cache.delete(STATUSES);
    const e = new HttpError(502, 'The CRM sent the lead statuses in a form the dialer does not know'); e.crm = body; throw e;
  }
  cache.set(STATUSES, { at: Date.now(), body });   // only a list that passed the check is kept
  return body;
}
// ids the CRM marks as lost (no follow-up needed), from the last list fetched; null until one has been fetched
function lostIds() { const c = cache.get(STATUSES); return c ? c.body.data.lead_statuses.filter(s => s.is_lost).map(s => s.id) : null; }
// the CRM's follow-up rule for a status: max = latest follow-up in days from now (null = no limit); appt = the follow-up
// is the appointment date, which the CRM sets itself (Grade 5), so the dialer sends none. null until the list is fetched.
function statusRule(id) { const c = cache.get(STATUSES), s = c && c.body.data.lead_statuses.find(x => x.id === id); return s ? { max: +s.max_followup_days || null, appt: !!s.followup_locked_to_appointment } : null; }
function knownStatus(id) { const c = cache.get(STATUSES); return !c || c.body.data.lead_statuses.some(s => s.id === id); }

// GET /procedure-categories → { status, code, message, data: { procedure_categories: [{ id, name }] } }
// Public in the CRM (no sign-in) and limited to 20 calls a minute per IP — every agent shares the server's IP,
// so the 10-minute copy here is what keeps the dialer under that limit.
const PROCS = '/procedure-categories';
async function procedureCategories(userId) {
  const hit = fresh(PROCS); if (hit) return hit;
  const body = await auth.crmCall(userId, 'GET', PROCS, { public: true });
  const list = body && body.data && body.data.procedure_categories;
  if (!Array.isArray(list) || !list.length || !list.every(c => Number.isInteger(c.id) && typeof c.name === 'string')) {
    const e = new HttpError(502, 'The CRM sent the procedure categories in a form the dialer does not know'); e.crm = body; throw e;
  }
  cache.set(PROCS, { at: Date.now(), body });
  return body;
}

// GET /countries → { status, code, message, data: { countries: [{ name, country_code: "+971", max_phone_length: 9 }] } }
// Public in the CRM, 20 calls a minute per IP: kept 10 minutes, like the procedures.
const COUNTRIES = '/countries';
async function countries(userId) {
  const hit = fresh(COUNTRIES); if (hit) return hit;
  const body = await auth.crmCall(userId, 'GET', COUNTRIES, { public: true });
  const list = body && body.data && body.data.countries;
  if (!Array.isArray(list) || !list.length || !list.every(c => typeof c.name === 'string' && /^\+?\d{1,4}$/.test(String(c.country_code)) && Number.isInteger(c.max_phone_length))) {
    const e = new HttpError(502, 'The CRM sent the country list in a form the dialer does not know'); e.crm = body; throw e;
  }
  cache.set(COUNTRIES, { at: Date.now(), body });
  return body;
}
// An international number (digits only, country code first) checked against the last country list fetched, however
// old: the country is the longest matching code (+971 before +97), and the digits after it must fit its maximum.
// → a message for the person dialling, or null when it fits, the code is not in the list, or no list was fetched yet.
function intlProblem(num) {
  const c = cache.get(COUNTRIES); if (!c) return null;
  const d = String(num || '').replace(/\D/g, '');
  const hit = c.body.data.countries.map(x => Object.assign({}, x, { cc: String(x.country_code).replace(/\D/g, '') }))
    .filter(x => d.startsWith(x.cc)).sort((a, b) => b.cc.length - a.cc.length)[0];
  if (!hit) return null;
  const rest = d.length - hit.cc.length;
  return rest > hit.max_phone_length ? `${hit.name} numbers have at most ${hit.max_phone_length} digits after +${hit.cc} — this one has ${rest}` : null;
}

// GET /leads/today-calling/dump-1 → { status, code, message, data: { leads: [Dump1LeadItem], meta: { total, filtered, page, per_page, last_page } } }
// The signed-in user's own Today Calling queue, by the CRM's rules. Not cached: it changes with every call.
const DUMP1_FILTERS = ['page', 'per_page', 'lead_status_id', 'procedure_category_id', 'call_status', 'sort_by', 'followup_date_from', 'followup_date_to', 'created_at_from', 'created_at_to', 'q'];
async function dump1(userId, query = {}) {
  const qs = new URLSearchParams();
  for (const k of DUMP1_FILTERS) { const v = query[k]; if (v !== undefined && v !== null && String(v).trim() !== '') qs.set(k, String(v).trim().slice(0, 100)); }
  const body = await auth.crmCall(userId, 'GET', '/leads/today-calling/dump-1' + (qs.size ? '?' + qs : ''), { timeout: 15000 });
  const d = body && body.data;
  if (!d || !Array.isArray(d.leads) || !d.leads.every(l => Number.isInteger(l.id))) {
    const e = new HttpError(502, 'The CRM sent the Today Calling list in a form the dialer does not know'); e.crm = body; throw e;
  }
  grant(userId, d.leads.map(l => l.id)); for (const l of d.leads) rows.set(userId + ':' + l.id, { at: Date.now(), row: l });
  return body;
}

// GET /leads/lookup?phone= → { data: { lead: { id, name, mobile (masked), lead_status_name, lead_stage_name, lead_owner_name, … } } }
// Org-wide: the most recent CRM lead with this mobile or alternate mobile. The CRM's 404 ("no lead") is an answer, not a
// failure: it comes back as found:false with the CRM's own body. The phone goes only to the CRM (the log drops the query).
async function lookup(userId, phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 8) throw new HttpError(422, 'This number is too short to look up in the CRM');
  let body;
  try { body = await auth.crmCall(userId, 'GET', '/leads/lookup?phone=' + digits.slice(-15), { timeout: 10000 }); }
  catch (e) { if (e.code === 404) return Object.assign({}, e.crm || {}, { found: false }); throw e; }
  const l = body && body.data && body.data.lead;
  if (!l || !Number.isInteger(l.id) || typeof l.name !== 'string') {
    const e = new HttpError(502, 'The CRM sent the lead lookup in a form the dialer does not know'); e.crm = body; throw e;
  }
  grant(userId, [l.id]);
  return Object.assign({}, body, { found: true });
}

// CRM lead ids each person has been given (by the lookup or their Today Calling list), so the call history route can
// only open those, not any id typed into the browser. Kept in memory for an hour; after a restart the lead is looked up again.
const SEEN_TTL = 60 * 60000, seen = new Map();   // userId → Map(crmLeadId → at)
function grant(userId, ids) { let m = seen.get(userId); if (!m) seen.set(userId, m = new Map()); const t = Date.now(); for (const id of ids) m.set(id, t); }
// The rows of each caller's Today Calling list, so Call names a CRM lead and the number comes from here, not from the browser
const rows = new Map();   // 'userId:crmLeadId' → { at, row }
function dumpRow(userId, id) { const t = Date.now(); if (rows.size > 5000) for (const [k, v] of rows) if (t - v.at > SEEN_TTL) rows.delete(k); const r = rows.get(userId + ':' + id); return r && t - r.at < SEEN_TTL ? r.row : null; }
function mayOpenCrmLead(userId, id) { const m = seen.get(userId), t = m && m.get(id); return !!t && Date.now() - t < SEEN_TTL; }

// GET /leads/lookup/{lead}/call-logs?page=&per_page= → { data: { call_logs: [{ id, call_date, call_status, call_status_label,
//   call_duration "00:00:09", lead_status {id,name}, procedure_category {id,name}, called_by {id,name}, followup_date,
//   description, cost_given_label }], meta: { total, page, per_page, last_page } } }. Not kept: each call adds a row.
async function callLogs(userId, crmLeadId, query = {}) {
  const id = Number(crmLeadId); if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Which CRM lead?');
  const page = Math.max(1, Math.min(1000, parseInt(query.page, 10) || 1)), per = Math.max(1, Math.min(100, parseInt(query.per_page, 10) || 20));
  let body;
  try { body = await auth.crmCall(userId, 'GET', `/leads/lookup/${id}/call-logs?page=${page}&per_page=${per}`, { timeout: 10000 }); }
  catch (e) { if (e.code === 404) e.message = 'This lead is no longer in the CRM'; throw e; }   // the CRM's own 404 text is a Laravel model name
  const d = body && body.data;
  if (!d || !Array.isArray(d.call_logs) || !d.call_logs.every(c => c && Number.isInteger(c.id))) {
    const e = new HttpError(502, 'The CRM sent the call history in a form the dialer does not know'); e.crm = body; throw e;
  }
  return body;
}

// GET /user-breaks/reasons → { data: { break_reasons: [{ value: 'tea_break', label: 'Tea Break', max_duration_minutes: 15 | null }] } }
// The desk's break list. The dialer keys a break by its label (reports, alerts), so the list becomes { label: minutes },
// null = no time limit. Kept 10 minutes; until it is fetched (or if the CRM fails) the dialer's own list is used.
const BREAKS = '/user-breaks/reasons';
async function breakReasons(userId) {
  const hit = fresh(BREAKS); if (hit) return hit;
  const body = await auth.crmCall(userId, 'GET', BREAKS);
  const list = body && body.data && body.data.break_reasons;
  if (!Array.isArray(list) || !list.length || !list.every(r => r && typeof r.value === 'string' && r.value && typeof r.label === 'string' && r.label.trim())) {
    cache.delete(BREAKS);
    const e = new HttpError(502, 'The CRM sent the break reasons in a form the dialer does not know'); e.crm = body; throw e;
  }
  cache.set(BREAKS, { at: Date.now(), body });
  return body;
}
const breakItems = () => { const c = cache.get(BREAKS); return c ? c.body.data.break_reasons : null; };
// { label: allowed minutes or null } from the last list fetched; null until one has been fetched
function breakList() { const l = breakItems(); return l ? Object.fromEntries(l.map(r => [r.label.trim(), +r.max_duration_minutes > 0 ? +r.max_duration_minutes : null])) : null; }
// the CRM's code for a label (for POST /user-breaks/start), and the label for a code
const breakValue = label => { const r = (breakItems() || []).find(x => x.label.trim() === label); return r ? r.value : null; };
const breakLabel = value => { const r = (breakItems() || []).find(x => x.value === value); return r ? r.label.trim() : null; };

// POST /user-breaks/start { break_reason: 'tea_break' } → { data: { break: { id, break_reason, start_time, end_time, is_active } } }
// The CRM refuses with 422 when a break is already running (or the code is not one of its reasons).
async function startBreak(userId, value) {
  const body = await auth.crmCall(userId, 'POST', '/user-breaks/start', { body: { break_reason: value }, timeout: 10000 });
  const b = body && body.data && body.data.break;
  if (!b || !Number.isInteger(b.id)) { const e = new HttpError(502, 'The CRM sent the break in a form the dialer does not know'); e.crm = body; throw e; }
  return body;
}

// POST /user-breaks/end (no body) → { data: { break: { id, …, end_time, is_active: false } } }; 422 when no break is open
async function endBreak(userId) {
  const body = await auth.crmCall(userId, 'POST', '/user-breaks/end', { timeout: 10000 });
  const b = body && body.data && body.data.break;
  if (!b || !Number.isInteger(b.id)) { const e = new HttpError(502, 'The CRM sent the break in a form the dialer does not know'); e.crm = body; throw e; }
  return body;
}

// GET /user-breaks/current → { data: { has_active_break: true|false, break: { id, break_reason, break_reason_label, start_time, … } | null } }
async function currentBreak(userId) {
  const body = await auth.crmCall(userId, 'GET', '/user-breaks/current', { timeout: 10000 });
  const d = body && body.data;
  if (!d || typeof d.has_active_break !== 'boolean' || (d.has_active_break && !(d.break && Number.isInteger(d.break.id)))) {
    const e = new HttpError(502, 'The CRM sent the current break in a form the dialer does not know'); e.crm = body; throw e;
  }
  return body;
}

// Agent live status for the CRM's live agents board. All three answer { data: { status: { status: 'idle', status_label,
// meta, status_changed_at, last_seen_at } } }; GET also gives allowed_statuses { offline, idle, ringing, on_call, wrap_up }.
const AGENT_STATUSES = ['offline', 'idle', 'ringing', 'on_call', 'wrap_up'];
function agentStatusBody(body, what) {
  const s = body && body.data && body.data.status;
  if (!s || typeof s.status !== 'string') { const e = new HttpError(502, `The CRM sent ${what} in a form the dialer does not know`); e.crm = body; throw e; }
  return body;
}
// GET /agent/status
async function agentStatus(userId) { return agentStatusBody(await auth.crmCall(userId, 'GET', '/agent/status', { timeout: 10000 }), 'the agent status'); }
// PUT /agent/status { status, meta }
async function setAgentStatus(userId, status, meta) {
  if (!AGENT_STATUSES.includes(status)) throw new HttpError(400, 'Unknown agent status ' + status);
  return agentStatusBody(await auth.crmCall(userId, 'PUT', '/agent/status', { body: { status, meta: meta || null }, timeout: 10000 }), 'the agent status');
}
// POST /agent/heartbeat (no body): the CRM keeps last_seen_at
async function heartbeat(userId) { return agentStatusBody(await auth.crmCall(userId, 'POST', '/agent/heartbeat', { timeout: 10000 }), 'the heartbeat'); }

module.exports = { AGENT_STATUSES, agentStatus, setAgentStatus, heartbeat, currentBreak, endBreak, startBreak, breakReasons, breakList, breakValue, breakLabel, statusRule, callLogs, mayOpenCrmLead, dumpRow, grant, lookup, dump1, leadStatuses, lostIds, knownStatus, procedureCategories, countries, intlProblem, _cache: cache, _seen: seen };
