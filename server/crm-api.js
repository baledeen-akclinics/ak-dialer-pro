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

module.exports = { leadStatuses, lostIds, knownStatus, procedureCategories, _cache: cache };
