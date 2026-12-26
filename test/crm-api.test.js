'use strict';
// CRM REST API per screen (server/crm-api.js), against a stand-in CRM.
const { db, dbm } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const auth = require('../server/auth');
const crmApi = require('../server/crm-api');

const STATUSES = [
  { id: 1, name: 'Grade 0: ( Not Contact So Far)', color: 'info', is_lost: false, max_followup_days: 2, followup_locked_to_appointment: false },
  { id: 13, name: 'Lost Lead: Wrong Enquiry', color: 'danger', is_lost: true, max_followup_days: null, followup_locked_to_appointment: false },
  { id: 18, name: 'Language Barrier: (Telugu)', color: 'danger', is_lost: true, max_followup_days: null, followup_locked_to_appointment: false },
];
const crm = { calls: [], statuses: 'ok', procs: 'ok', countries: 'ok', auth: {} };
const COUNTRIES = [{ name: 'United Arab Emirates (UAE)', country_code: '+971', max_phone_length: 9 }, { name: 'Qatar', country_code: '+974', max_phone_length: 8 }, { name: 'United States', country_code: '+1', max_phone_length: 10 }];
const PROCS = [{ id: 4, name: 'Hair Transplant' }, { id: 1, name: 'Anti-aging Treatment' }];
const DUMP1 = [{ id: 55, name: 'Patient', mobile: '98781*****', followup_date: '2026-12-25T10:00:00+05:30', lead_status: { id: 3, name: 'Grade 2: (Contact in Future)' }, called_today: false }];
const LOOKUP = { id: 101, name: 'John Doe', mobile: '98765*****', lead_status_id: 3, lead_status_name: 'Grade 2: (Contact in Future)', lead_owner_name: 'Desk Agent', is_opportunity_dump: false };
const LOGS = [{ id: 24, call_date: '2026-12-22T09:01:56+05:30', call_status: 'not_connected', call_status_label: 'Not Connected', call_duration: '00:00:09', lead_status: { id: 3, name: 'Grade 2' }, called_by: { id: 701, name: 'Desk Agent' }, description: 'test' }];
const BREAKS = [{ value: 'meeting_with_tl', label: 'Meeting With TL', max_duration_minutes: null }, { value: 'tea_break', label: 'Tea Break', max_duration_minutes: 15 }];
const server = http.createServer(async (req, res) => {
  for await (const c of req) void c; crm.calls.push(req.url); crm.auth[req.url] = req.headers.authorization || null;   // read the body, not needed here
  const out = (code, data, message = '') => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: code === 200, code, message, data })); };
  if (req.url === '/auth/login') return out(200, { access_token: 'acc', refresh_token: 'ref', expires_in: 3600, user: { id: 701, name: 'Desk Agent', email: 'desk@example.com', is_active: true, roles: ['Telecaller'] } });
  if (req.url === '/leads/lead-statuses') {
    if (crm.statuses === 'odd') return out(200, { statuses: 'x' });
    if (crm.statuses !== 'ok') return out(+crm.statuses);
    return out(200, { lead_statuses: STATUSES }, 'Lead statuses retrieved successfully.');
  }
  if (req.url === '/procedure-categories') return crm.procs === 'ok' ? out(200, { procedure_categories: PROCS }, 'Procedure categories retrieved successfully.') : out(+crm.procs);
  if (req.url === '/countries') return crm.countries === 'ok' ? out(200, { countries: COUNTRIES }, 'Countries retrieved successfully.') : out(+crm.countries);
  if (req.url.startsWith('/leads/today-calling/dump-1')) {
    if (crm.dump1 === 'odd') return out(200, { rows: [] });
    if (crm.dump1 && crm.dump1 !== 'ok') return out(+crm.dump1);
    return out(200, { leads: DUMP1, meta: { total: 1, filtered: 1, page: 1, per_page: 100, last_page: 1 } }, 'Dump 1 leads retrieved successfully.');
  }
  if (req.url === '/user-breaks/reasons') {
    if (crm.breaks === 'odd') return out(200, { break_reasons: [{ value: 'tea_break' }] });
    if (crm.breaks && crm.breaks !== 'ok') return out(+crm.breaks);
    return out(200, { break_reasons: BREAKS }, 'Break reasons retrieved successfully.');
  }
  if (/^\/leads\/lookup\/\d+\/call-logs/.test(req.url)) {
    if (crm.logs === 'odd') return out(200, { logs: {} });
    if (req.url.startsWith('/leads/lookup/999/')) return out(404, null, 'No query results for model [App\\Models\\Lead\\Lead] 999');
    if (crm.logs && crm.logs !== 'ok') return out(+crm.logs);
    return out(200, { call_logs: LOGS, meta: { total: 1, filtered: 1, page: 1, per_page: 5, last_page: 1 } }, 'Call logs retrieved successfully.');
  }
  if (req.url.startsWith('/leads/lookup?')) {
    if (crm.lookup === 'odd') return out(200, { leads: [] });
    if (crm.lookup && crm.lookup !== 'ok') return out(+crm.lookup, null, crm.lookup === '404' ? 'No lead found for this phone.' : 'Nope');
    return out(200, { lead: LOOKUP }, 'Lead found.');
  }
  out(404);
});
let userId;
test.before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.AKD_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  dbm.setSetting('crm_api_base', `http://127.0.0.1:${server.address().port}`);
  userId = (await auth.login({ login: 'desk@example.com', password: 'x', ip: 'crm-api', ua: 'test' })).user.id;
});
test.after(() => { server.close(); server.closeAllConnections(); });

test('lead statuses: the CRM answer as it came, kept 10 minutes, its lost list used by the wrap-up check', async () => {
  crmApi._cache.clear(); crm.calls.length = 0; assert.equal(crmApi.lostIds(), null); assert.ok(crmApi.knownStatus(22));   // nothing fetched: built-in rules
  const r = await crmApi.leadStatuses(userId);
  assert.equal(r.message, 'Lead statuses retrieved successfully.'); assert.deepEqual(r.data.lead_statuses, STATUSES);
  await crmApi.leadStatuses(userId); assert.equal(crm.calls.filter(c => c === '/leads/lead-statuses').length, 1);
  assert.deepEqual(crmApi.lostIds(), [13, 18]); assert.ok(crmApi.knownStatus(18)); assert.ok(!crmApi.knownStatus(22));
});

test('lead statuses: a CRM failure or an unknown shape is a plain error with the CRM body, and is not kept', async () => {
  for (const [mode, code] of [['429', 429], ['500', 502], ['odd', 502]]) {
    crmApi._cache.clear(); crm.statuses = mode;
    await assert.rejects(crmApi.leadStatuses(userId), e => e.code === code && e.crm && e.message.length > 5, mode);
    assert.equal(crmApi.lostIds(), null);
  }
  crm.statuses = 'ok';
  assert.ok(db.prepare("SELECT COUNT(*) n FROM crm_api_log WHERE path='/leads/lead-statuses' AND status=429").get().n >= 1);
});

test('procedure categories: public (no token sent), the answer as it came, kept 10 minutes; a 429 is a plain message', async () => {
  crmApi._cache.clear(); crm.calls.length = 0;
  const r = await crmApi.procedureCategories(userId); assert.deepEqual(r.data.procedure_categories, PROCS);
  assert.equal(crm.auth['/procedure-categories'], null);
  await crmApi.procedureCategories(userId); assert.equal(crm.calls.filter(c => c === '/procedure-categories').length, 1);
  crmApi._cache.clear(); crm.procs = '429';
  await assert.rejects(crmApi.procedureCategories(userId), e => e.code === 429 && /wait a minute/.test(e.message) && !!e.crm);
  crm.procs = 'ok';
});

test('countries: public, kept 10 minutes; an international number must fit its country\'s length', async () => {
  crmApi._cache.clear(); crm.calls.length = 0;
  assert.equal(crmApi.intlProblem('971501234567890'), null);   // no list yet: no CRM rule
  const r = await crmApi.countries(userId); assert.deepEqual(r.data.countries, COUNTRIES); assert.equal(crm.auth['/countries'], null);
  await crmApi.countries(userId); assert.equal(crm.calls.filter(c => c === '/countries').length, 1);
  assert.equal(crmApi.intlProblem('971501234567'), null);                         // UAE: 9 digits after +971
  assert.match(crmApi.intlProblem('9715012345678'), /United Arab Emirates.*at most 9.*has 10/);
  assert.match(crmApi.intlProblem('974551234567'), /Qatar.*at most 8.*has 9/);         // +974, not +97
  assert.equal(crmApi.intlProblem('12025550123'), null);                          // +1, 10 digits
  assert.equal(crmApi.intlProblem('8801712345678999'), null);                     // a code the CRM does not list: not blocked
  crmApi._cache.delete('/countries'); crm.countries = '500';
  await assert.rejects(crmApi.countries(userId), e => e.code === 502 && !!e.crm); crm.countries = 'ok';
});

test('today calling (dump 1): the caller\'s token, known filters passed on, the answer as it came; failures are plain', async () => {
  crm.calls.length = 0; crm.dump1 = 'ok';
  const r = await crmApi.dump1(userId, { per_page: 100, sort_by: 'priority', q: ' ravi ', lead_owner_id: 9, phone: '9876543210', scope: [1, 2] });
  assert.equal(r.message, 'Dump 1 leads retrieved successfully.'); assert.deepEqual(r.data.leads, DUMP1);
  const url = crm.calls.find(c => c.startsWith('/leads/today-calling/dump-1'));
  assert.equal(url, '/leads/today-calling/dump-1?per_page=100&sort_by=priority&q=ravi');   // no owner, phone or scope from the browser
  assert.match(crm.auth[url], /^Bearer /);
  await crmApi.dump1(userId); assert.equal(crm.calls.filter(c => c.startsWith('/leads/today-calling')).length, 2);   // never cached
  for (const [m, code] of [['403', 403], ['422', 422], ['odd', 502]]) { crm.dump1 = m; await assert.rejects(crmApi.dump1(userId), e => e.code === code && !!e.crm, m); }
  crm.dump1 = 'ok';
});

test('lead lookup: the caller\'s token, digits only, the answer as it came; "no lead" is found:false; failures are plain', async () => {
  crm.calls.length = 0; crm.lookup = 'ok';
  const r = await crmApi.lookup(userId, '+91 98765-43210');
  assert.equal(r.found, true); assert.equal(r.message, 'Lead found.'); assert.deepEqual(r.data.lead, LOOKUP);
  const url = crm.calls.find(c => c.startsWith('/leads/lookup')); assert.equal(url, '/leads/lookup?phone=919876543210');
  assert.equal(crm.auth[url], 'Bearer acc');
  const log = db.prepare("SELECT path, status FROM crm_api_log WHERE path LIKE '/leads/lookup%' ORDER BY id DESC").get();
  assert.deepEqual({ ...log }, { path: '/leads/lookup', status: 200 });   // the phone is not written to the log
  crm.lookup = '404'; const n = await crmApi.lookup(userId, '9876543210');
  assert.equal(n.found, false); assert.equal(n.message, 'No lead found for this phone.');
  crm.calls.length = 0; await assert.rejects(crmApi.lookup(userId, '12-34'), e => e.code === 422); assert.equal(crm.calls.length, 0);   // too short: the CRM is not asked
  for (const [mode, code] of [['403', 403], ['422', 422], ['500', 502], ['odd', 502]]) {
    crm.lookup = mode; await assert.rejects(crmApi.lookup(userId, '9876543210'), e => e.code === code && !!e.crm && e.message.length > 3, mode);
  }
  crm.lookup = 'ok';
});

test('Today Calling rows are kept on the server for the caller who got them, and only for them', async () => {
  crm.dump1 = 'ok'; await crmApi.dump1(userId, {}); assert.deepEqual(crmApi.dumpRow(userId, DUMP1[0].id), DUMP1[0]); assert.equal(crmApi.dumpRow(userId + 1, DUMP1[0].id), null); assert.equal(crmApi.dumpRow(userId, 987654), null);
});

test('call history: only CRM leads this person was given (lookup or Today Calling); page and size clamped; failures plain', async () => {
  crmApi._seen.clear(); crm.lookup = 'ok'; crm.logs = 'ok';
  assert.ok(!crmApi.mayOpenCrmLead(userId, 101)); assert.ok(!crmApi.mayOpenCrmLead(userId, 55));
  await crmApi.lookup(userId, '9876543210'); assert.ok(crmApi.mayOpenCrmLead(userId, 101));   // the lookup's lead
  await crmApi.dump1(userId, {}); assert.ok(crmApi.mayOpenCrmLead(userId, 55));               // a Today Calling lead
  assert.ok(!crmApi.mayOpenCrmLead(userId + 1, 101));                                          // not someone else's grant
  crm.calls.length = 0; const r = await crmApi.callLogs(userId, 101, { page: '0', per_page: '500' });
  assert.equal(r.message, 'Call logs retrieved successfully.'); assert.deepEqual(r.data.call_logs, LOGS);
  assert.deepEqual(crm.calls, ['/leads/lookup/101/call-logs?page=1&per_page=100']); assert.equal(crm.auth[crm.calls[0]], 'Bearer acc');
  await assert.rejects(crmApi.callLogs(userId, 'x'), e => e.code === 400);
  await assert.rejects(crmApi.callLogs(userId, 999), e => e.code === 404 && !!e.crm && e.message === 'This lead is no longer in the CRM');
  for (const [mode, code] of [['403', 403], ['500', 502], ['odd', 502]]) {
    crm.logs = mode; await assert.rejects(crmApi.callLogs(userId, 101), e => e.code === code && !!e.crm, mode);
  }
  crm.logs = 'ok';
});

test('break reasons: the caller\'s token, kept 10 minutes, { label: minutes } with null for no limit; failures plain, not kept', async () => {
  crmApi._cache.clear(); crm.calls.length = 0; crm.breaks = 'ok'; assert.equal(crmApi.breakList(), null);
  const r = await crmApi.breakReasons(userId); assert.equal(r.message, 'Break reasons retrieved successfully.'); assert.deepEqual(r.data.break_reasons, BREAKS);
  await crmApi.breakReasons(userId); assert.equal(crm.calls.filter(c => c === '/user-breaks/reasons').length, 1); assert.equal(crm.auth['/user-breaks/reasons'], 'Bearer acc');
  assert.deepEqual(crmApi.breakList(), { 'Meeting With TL': null, 'Tea Break': 15 });
  assert.equal(crmApi.breakValue('Tea Break'), 'tea_break'); assert.equal(crmApi.breakLabel('meeting_with_tl'), 'Meeting With TL'); assert.equal(crmApi.breakValue('Smoke'), null);
  for (const [mode, code] of [['403', 403], ['500', 502], ['odd', 502]]) {
    crmApi._cache.clear(); crm.breaks = mode;
    await assert.rejects(crmApi.breakReasons(userId), e => e.code === code && !!e.crm, mode); assert.equal(crmApi.breakList(), null);
  }
  crm.breaks = 'ok'; crmApi._cache.clear();
});
