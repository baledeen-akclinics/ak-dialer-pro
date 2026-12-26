// AK Dialer Pro — HTTP server (no external dependencies: Node.js 22+ only)
'use strict';
process.removeAllListeners('warning'); process.on('warning', w => { if (w.name !== 'ExperimentalWarning') console.warn(w); });
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { db, DATA_DIR, DB_FILE, hashPassword, checkPassword, getSetting, setSetting, audit } = require('./db');
const upgrade = require('./upgrade');   // schema upgrades + recovery after crash/restart (before the engine starts)
const { Engine, S, LOST } = require('./engine');
const reports = require('./reports');
const crm = require('./crm');
const maint = require('./maintenance');
const gsm = require('./gsm');
const msg = require('./messaging');
const activity = require('./activity');
const wa = require('./waactivity');
const auth = require('./auth');
const crmApi = require('./crm-api');
const users = require('./users');
const recordings = require('./recordings');
const calling = require('./calling-api');
const callbacks = require('./callbacks');
const leads = require('./leads');
const crmDial = require('./crm-dial');
const live = require('./live');
const { HttpError } = require('./http-error');
const { can, permsOf, isCaller, scopeOf, inScope, scopeSql, leadInScope } = require('./scope');
const { SimulatorDriver } = require('./telephony/simulator');
const { AsteriskDriver } = require('./telephony/asterisk');

const PORT = +process.env.PORT || +getSetting('port') || 8080;
const PUB = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;

const engine = new Engine();
engine.setDriver(getSetting('telephony_driver') === 'asterisk' ? new AsteriskDriver() : new SimulatorDriver());
crm.attach(engine);
require('./crm-breaks').attach(engine);
require('./crm-status').attach(engine);
recordings.attach(engine);
msg.attach(engine);
upgrade.autoImport(crm);
gsm.monitor(engine);
setInterval(() => { try { engine.tick(); } catch (e) { console.error('[tick]', e); } }, 1000);
// housekeeping: expired sessions every 5 minutes, automatic backup every 6 hours
setInterval(() => { try { auth.housekeeping(); } catch (e) { console.error('[sessions]', e); } }, 300000);
setInterval(backup, 6 * 3600000);
maint.schedule(engine);
function backup() { return maint.backup(); }
function _oldBackup() { const f = path.join(DATA_DIR, 'backups', 'akdialer-' + new Date().toISOString().slice(0, 13).replace(/[:T]/g, '-') + '.db'); try { db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`); const all = fs.readdirSync(path.join(DATA_DIR, 'backups')).sort(); while (all.length > 28) fs.unlinkSync(path.join(DATA_DIR, 'backups', all.shift())); } catch (e) { console.error('[backup]', e.message); } return f; }

// ---------------- helpers ----------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2' };
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) { res.writeHead(code, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, extra)); res.end(type.startsWith('application/json') ? JSON.stringify(body) : body); }
const ok = (res, b = { ok: true }) => send(res, 200, b);
const fail = (res, code, msg) => send(res, code, { error: msg });
function body(req) { return new Promise((resolve, reject) => { let d = ''; req.on('data', c => { d += c; if (d.length > 25e6) { reject(new Error('Payload too large')); req.destroy(); } }); req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(new Error('Invalid JSON')); } }); }); }
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(s => s.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
const tokenOf = req => cookies(req).akd;
const maskOn = u => u.role !== 'admin' && getSetting('mask_numbers') === '1';
const hiddenPhone = db.prepare('SELECT phone_masked FROM leads WHERE crm_lead_id=? AND phone_masked IS NOT NULL LIMIT 1');
const crmPhone = id => (hiddenPhone.get(id) || {}).phone_masked || 'CRM #' + id;   // called by CRM id: only what the CRM shows
const mask = (p, u) => !p ? p : crmDial.idOf(p) ? crmPhone(crmDial.idOf(p)) : maskOn(u) ? 'xxxxxx' + String(p).slice(-4) : String(p);
// the person's seat: a call in progress keeps the session alive; the seat goes off the floor with the last session
auth.hooks.isBusy = id => { const a = engine.agents.get(+id); return !!(a && a.callId && !a.bot); };
auth.hooks.onEnd = (id, why) => {
  const a = engine.agents.get(+id); if (why === 'replaced' || !a || a.bot || a.callId || a.state === S.OFF) return;
  if (!db.prepare('SELECT 1 FROM sessions WHERE user_id=?').get(id)) engine.logout(+id);
};
auth.hooks.crmIdle = id => { const a = engine.agents.get(+id); return a ? Promise.all([a.crmQueue, a.crmStatusQ]) : null; };   // break end and "offline" go out before the tokens are revoked
auth.hooks.onCreated = () => { require('./scope').changed(); engine.loadAgents(); };   // a CRM sign-in added a user: give them a seat
const sessionCookie = (req, value, maxAge) => `akd=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${getSetting('cookie_secure') === '1' || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
// a caller may open a lead of their own, the one on their line, and any they have already spoken to
function mayOpenLead(u, lead) {
  if (leadInScope(u, lead)) return true; if (!isCaller(u.role)) return false;
  const a = engine.agents.get(u.id), c = a && a.callId ? engine.calls.get(a.callId) : null;
  const cb = callbacks.openRow(lead.phone); if (cb && cb.owner_user_id === u.id) return true;   // a missed call given to them
  return !!(c && c.lead && c.lead.id === lead.id) || !!db.prepare('SELECT 1 FROM calls WHERE lead_id=? AND user_id=? LIMIT 1').get(lead.id, u.id);
}

const crmMobile = (p, u) => /[*xX]/.test(p || '') ? p : mask(p, u);   // a number the CRM already hides stays as it came
// calls in progress keep a copy of their lead: show what was just changed
function showLead(l) { for (const c of engine.calls.values()) if (c.lead && c.lead.id === l.id) Object.assign(c.lead, { name: l.name, city: l.city, procedure: l.procedure, source: l.source, notes: l.notes, crm_lead_id: l.crm_lead_id, assigned_user_id: l.assigned_user_id, updated_at: l.updated_at }); return l; }

// ---------------- live stream (Server-Sent Events) ----------------
const clients = new Set();
// what each signed-in person sees live: the floor below them (live.view) and, for callers, their own seat
function snapshotFor(u, snap) {
  return Object.assign({ t: snap.t }, can(u, 'live.view') ? floorFor(u, snap) : null, isCaller(u.role) ? seatFor(u, snap) : null);
}
const seesAlert = u => { const scope = scopeOf(u); return a => a.userId ? scope.has(a.userId) : u.role !== 'manager'; };   // server and SIM alerts: supervisors and up
function floorFor(u, snap) {   // snap is shared by everyone this second: copy, never change it
  const scope = scopeOf(u), team = u.role === 'manager', sees = seesAlert(u);
  const out = { campaigns: snap.campaigns, lines: snap.lines, gsm: snap.gsm,
    agents: snap.agents.filter(a => scope.has(a.id)).map(a => a.call ? Object.assign({}, a, { call: Object.assign({}, a.call, { phone: mask(a.call.phone, u) }) }) : a),
    // calls nobody has yet (queued, still dialling) are counted for everyone; a manager does not see whose they are
    calls: snap.calls.filter(c => !c.userId || scope.has(c.userId)).map(c => Object.assign({}, c, !c.userId && team ? { phone: '', leadName: '' } : { phone: mask(c.phone, u) })),
    alerts: snap.alerts.filter(sees).slice(0, 80) };
  if (!team) out.msg = msg.summary();
  return out;
}
function seatFor(u, snap) {
    const a = engine.agents.get(u.id); const call = a && a.callId ? engine.calls.get(a.callId) : null;
    const failed = !call && a && a.failed ? a.failed : null, seat = l => l ? calling.named(Object.assign(l, { phone: mask(l.phone, u) })) : null, F = a && a.campaignId && engine.camp.get(a.campaignId);
    let lead = null; if (failed && failed.leadId) lead = seat(db.prepare('SELECT * FROM leads WHERE id=?').get(failed.leadId)); if (call && call.lead) { lead = db.prepare('SELECT * FROM leads WHERE id=?').get(call.lead.id); lead = seat(lead); }
    const camp = a && a.campaignId ? engine.camp.get(a.campaignId) : null;
    return { me: a ? { state: a.state, since: a.since, reason: a.reason, campaignId: a.campaignId, pauseAfterCall: a.pauseAfterCall, crmBreak: a.crmBreak || null, crmBreakEnd: a.crmBreakEnd || null, crmOpenBreak: a.crmOpenBreak || null, crmBoard: a.crmBoard || null, crmBeat: a.crmBeat && a.crmBeat.error ? a.crmBeat : null, bot: a.bot, lastCallEnd: a.lastCallEnd, session: a.session, sessionEnd: a.sessionEnd || null, failed: failed ? { callId: failed.callId, result: failed.result, at: failed.at } : null } : null,
      call: call ? { id: call.id, dir: call.dir, state: call.state, phone: mask(call.phone, u), start: call.start, connect: call.connect, end: call.end, mode: call.mode, sim: call.port ? +String(call.port).slice(-2) : null, leg: call.leg, by: call.hangupBy || null, holdSec: call.holdSec || 0, ringAt: call.agentRingAt || null, ringFor: ((call.campaignId && engine.camp.get(call.campaignId) ? +engine.camp.get(call.campaignId).c.ring_next_sec : 0) || 20) * 1000, queueWait: call.queuedAt && call.agentRingAt ? Math.round((call.agentRingAt - call.queuedAt) / 1000) : null } : null,
      lead, script: camp ? camp.c.script : '', campaignName: camp ? camp.c.name : '', preview_sec: F ? +F.c.preview_sec || 0 : 0, wrapup: camp ? camp.c.wrapup_sec : 90,
      notes: db.prepare('SELECT * FROM notes WHERE to_user=? AND read=0 ORDER BY ts DESC LIMIT 5').all(u.id),
      peers: snap.agents.filter(x => x.state === 'IDLE' && x.id !== u.id).map(x => ({ id: x.id, name: x.name })).slice(0, 40),
      queue: snap.calls.filter(c => c.state === 'queued').length, msgUnread: msg.unread(u.id),
      preview: a && a.preview ? (() => { const l = db.prepare('SELECT * FROM leads WHERE id=?').get(a.preview.leadId); if (!l) return null; seat(l); const cp = engine.camp.get(a.preview.campaignId); return { lead: l, at: a.preview.at, autoSec: a.preview.autoSec, left: a.preview.autoSec ? Math.max(0, Math.ceil(a.preview.autoSec - engine.previewAge(a))) : null, held: a.preview.holdWhy || null, campaign: cp ? cp.c.name : '', script: cp ? cp.c.script : '' }; })() : null };
}
setInterval(() => {
  if (!clients.size) return; const snap = engine.snapshot();
  for (const c of clients) {
    try {
      const u = auth.sessionUser(c.token);   // read again every second: a new role, team or sign-out applies at once
      if (!u) { clients.delete(c); c.res.end('event: signedout\ndata: {}\n\n'); continue; }
      c.res.write(`data: ${JSON.stringify(snapshotFor(u, snap))}\n\n`);
    } catch (e) { console.error('[stream]', e); }
  }
}, 1000);
function stream(req, res, u) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const c = { token: tokenOf(req), res }; clients.add(c);
  const a = isCaller(u.role) ? engine.agents.get(u.id) : null;
  if (a) { a.online++; if (a.bot) { a.bot = false; if (!a.callId && a.state !== S.OFF) engine.setState(a, S.OFF); } clearTimeout(a.offTimer); }
  res.on('close', () => {
    clients.delete(c);
    if (a) { a.online = Math.max(0, a.online - 1); if (!a.online) a.offTimer = setTimeout(() => { if (!a.online && a.state !== S.OFF && !a.bot) { engine.autoLogout(a); if (a.state === S.OFF) audit(u.id, 'auto-logout', 'browser closed'); } }, Math.max(10, +getSetting('offline_logout_sec') || 60) * 1000); }
  });
}
// a wrong value here would stop calls or lose them: refuse it with the reason
function badSetting(k, v) {
  if (['calling_start', 'calling_end', 'followup_min', 'followup_max'].includes(k) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return 'Enter times as HH:MM';
  if (['idle_threshold_min', 'offline_logout_sec'].includes(k) && !(+v >= 1)) return 'Enter a number above zero';
  if (k === 'calling_days' && !/^[1-7](,[1-7])*$/.test(v)) return 'Choose at least one calling day';
  if (k === 's3_bucket' && v && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v)) return 'The bucket name may have small letters, numbers and dashes only';
  if (k === 's3_region' && v && !/^[a-z]{2}(-[a-z]+)+-\d$/.test(v)) return 'Enter the region like ap-south-1';
  return null;
}
// ---------------- API ----------------
async function api(req, res, url) {
  const p = url.pathname; const M = req.method; const Q = Object.fromEntries(url.searchParams);
  if (p === '/api/health') return ok(res, { ok: true, version: VERSION, driver: engine.driver.status(), uptime: process.uptime() });
  if (p === '/api/login' && M === 'POST') {
    const b = await body(req);
    const s = await auth.login({ login: b.login ?? b.username, password: b.password, ip: req.socket.remoteAddress || '', ua: req.headers['user-agent'] || '' }); const u = s.user;
    // CRM sign-in: the CRM's login response is passed through as it came (status, code, message, data with tokens),
    // so it can be read in the browser's dev tools; ok and user are the dialer's own fields
    return send(res, 200, { ...(s.crm || {}), ok: true, user: { id: u.id, username: u.username, name: u.name, role: u.role, team: u.team, reports_to: u.reports_to, must_change: u.must_change } }, undefined, { 'Set-Cookie': sessionCookie(req, s.token, s.maxAge) });
  }
  if (p === '/api/wa-counter') {   // "AK WhatsApp Counter" extension on agent PCs — key-protected, numbers only
    if (M === 'OPTIONS') return send(res, 204, '', 'text/plain', { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST' });
    if (M !== 'POST') return fail(res, 405, 'Use POST');
    let raw = ''; await new Promise(r => { req.on('data', c => { raw += c; if (raw.length > 20000) req.destroy(); }); req.on('end', r); });
    let b = {}; try { b = JSON.parse(raw || '{}'); } catch (e) { return fail(res, 400, 'Bad JSON'); }
    const r = wa.fromExtension(b); return send(res, r.error ? 403 : 200, r.error ? { error: r.error } : r, undefined, { 'Access-Control-Allow-Origin': '*' });
  }
  if (p.startsWith('/api/hooks/')) {   // SMS gateway / DLT provider / WATI callbacks — token-protected, no session
    let b = {}; const raw = M === 'POST' ? await new Promise(r => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => r(d)); }) : '';
    try { b = raw ? JSON.parse(raw) : {}; } catch (e) { b = Object.fromEntries(new URLSearchParams(raw)); }
    if (M === 'GET') b = Object.assign({}, Q, b);
    try { return ok(res, msg.hook(p.slice(11), b, Q)); } catch (e) { return fail(res, e.code || 400, e.message); }
  }
  if (p === '/api/ext/agents' && M === 'GET') return ok(res, live.ext(req, engine));
  const u = auth.sessionUser(tokenOf(req));
  if (!u) return fail(res, 401, 'Please sign in');
  auth.touch(tokenOf(req));
  const allow = perm => { if (!can(u, perm)) throw new HttpError(403, 'Not allowed'); };
  const within = id => { if (!inScope(u, id)) throw new HttpError(403, 'Not in your team'); };
  // reports: limit every query to the viewer's people (the client can never set scope itself)
  delete Q.scope; if (u.role !== 'admin') Q.scope = [...scopeOf(u)];
  // CRM: GET /auth/me — who the CRM says this user is; checks the stored CRM token works (home screen, after sign-in)
  if (p === '/api/crm/me' && M === 'GET') {
    if (u.auth_source !== 'crm') return fail(res, 409, 'This account does not sign in through the CRM');
    return ok(res, await auth.crmCall(u.id, 'GET', '/auth/me'));
  }
  // CRM: GET /leads/lead-statuses — the grade list for the wrap-up form (kept 10 minutes on the server)
  if (p === '/api/crm/lead-statuses' && M === 'GET') {
    if (u.auth_source !== 'crm') return fail(res, 409, 'This account does not sign in through the CRM — the built-in grade list is used');
    return ok(res, await crmApi.leadStatuses(u.id));
  }
  // CRM: GET /user-breaks/reasons — the break list on the desk (kept 10 minutes on the server)
  if (p === '/api/crm/break-reasons' && M === 'GET') {
    if (u.auth_source !== 'crm') return fail(res, 409, 'This account does not sign in through the CRM — the built-in break list is used');
    return ok(res, await crmApi.breakReasons(u.id));
  }
  // CRM: GET /procedure-categories — the procedure list for the wrap-up form (public in the CRM; kept 10 minutes)
  if (p === '/api/crm/procedure-categories' && M === 'GET') return ok(res, await crmApi.procedureCategories(u.id));
  // CRM: GET /countries — dial codes and the longest phone number per country, for the international call box
  if (p === '/api/crm/countries' && M === 'GET') return ok(res, await crmApi.countries(u.id));
  // CRM: GET /leads/today-calling/dump-1 — the signed-in caller's own Today Calling queue, filters passed through
  if (p === '/api/crm/dump-1' && M === 'GET') {
    if (!isCaller(u.role)) return fail(res, 403, 'Only callers have a Today Calling list');
    if (u.auth_source !== 'crm') return fail(res, 409, 'This account does not sign in through the CRM');
    // Call sends the lead id and the server knows the number, so the browser gets it hidden like every other number
    const r = await crmApi.dump1(u.id, Q);
    return ok(res, Object.assign({}, r, { data: Object.assign({}, r.data, { leads: r.data.leads.map(l => Object.assign({}, l, { mobile: crmMobile(l.mobile, u), can_call: /[*xX]/.test(l.mobile || '') ? engine.canDialById() : leads.isPhone(l.mobile) })) }) }));
  }
  // CRM: GET /leads/lookup?phone= — who this patient is in the CRM, for the lead on the desk or a missed call. The browser
  // names a dialer lead it may open; the server sends that lead's number, so no other number can be searched from here
  if (p === '/api/crm/lookup' && M === 'GET') {
    if (u.auth_source !== 'crm') return fail(res, 409, 'This account does not sign in through the CRM');
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(+Q.leadId || 0); if (!lead) return fail(res, 404, 'Lead not found');
    if (!mayOpenLead(u, lead)) return fail(res, 403, 'Not your lead');
    if (crmDial.idOf(lead.phone)) {   // no number to look up: who it is, is already known
      crmApi.grant(u.id, [lead.crm_lead_id]);
      return ok(res, { found: true, data: { lead: { id: lead.crm_lead_id, name: lead.name, mobile: lead.phone_masked, lead_status_id: lead.grade, lead_status_name: null, procedure_category_name: lead.procedure, lead_source_name: lead.source } } });
    }
    const r = await crmApi.lookup(u.id, lead.phone);
    if (r.found && !lead.is_intl) showLead(leads.linkCrm(leads.get(lead.id), r.data.lead, u.id));   // this patient's call logs can now go to the CRM
    return ok(res, r.found ? Object.assign({}, r, { data: Object.assign({}, r.data, { lead: Object.assign({}, r.data.lead, { mobile: crmMobile(r.data.lead.mobile, u) }) }) }) : r);
  }
  // CRM: GET /leads/lookup/{lead}/call-logs — the CRM call history of a patient this person was given by the lookup or
  // Today Calling. After a restart that memory is empty: the dialer lead (leadId) is looked up again first
  if (p === '/api/crm/call-logs' && M === 'GET') {
    if (u.auth_source !== 'crm') return fail(res, 409, 'This account does not sign in through the CRM');
    const crmId = +Q.crmLeadId; if (!Number.isInteger(crmId) || crmId < 1) return fail(res, 400, 'Which CRM lead?');
    if (!crmApi.mayOpenCrmLead(u.id, crmId) && Q.leadId) {
      const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(+Q.leadId || 0);
      if (lead && mayOpenLead(u, lead)) { if (crmDial.idOf(lead.phone)) crmApi.grant(u.id, [lead.crm_lead_id]); else await crmApi.lookup(u.id, lead.phone); }
    }
    if (!crmApi.mayOpenCrmLead(u.id, crmId)) return fail(res, 403, 'Look this patient up in the CRM first');
    return ok(res, await crmApi.callLogs(u.id, crmId, Q));
  }
  if (p === '/api/me') return ok(res, { waKey: isCaller(u.role) ? wa.keyFor(u.id) : undefined, waCfg: wa.config(), perms: permsOf(u), scopeCount: scopeOf(u).size, crmLinked: auth.crmLinked(u), callById: engine.canDialById(), manager: u.reports_to ? db.prepare('SELECT id, name FROM users WHERE id=?').get(u.reports_to) : null, intl: can(u, 'call.intl') ? gsm.intlFree() : undefined, activity: activity.config(), waNumber: (db.prepare('SELECT wa_number FROM users WHERE id=?').get(u.id) || {}).wa_number || null, waTarget: msg.S('wa_click_target'), user: u, company: getSetting('company'), version: VERSION, teams: users.teamsOf(u), breaks: crmApi.breakList() || JSON.parse(getSetting('breaks')), qaForm: JSON.parse(getSetting('qa_form')), driver: engine.driver.status().driver, recordingNotice: getSetting('recording_notice'), campaigns: isCaller(u.role) ? engine.agentCampaigns(engine.agents.get(u.id)).map(c => ({ id: c.id, name: c.name, type: c.type, status: c.status })) : undefined });
  if (p === '/api/signout' && M === 'POST') { auth.logout(tokenOf(req)); return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': sessionCookie(req, '', 0) }); }
  if (p === '/api/password' && M === 'POST') {
    if (u.auth_source !== 'local') return fail(res, 400, 'Change your password in the CRM');
    const b = await body(req); const row = db.prepare('SELECT pass_hash FROM users WHERE id=?').get(u.id);
    if (!checkPassword(String(b.old || ''), row.pass_hash)) return fail(res, 400, 'Current password is wrong');
    if (!/^(?=.*[A-Za-z])(?=.*\d).{8,}$/.test(b.new || '')) return fail(res, 400, 'Use at least 8 characters with letters and numbers');
    db.prepare('UPDATE users SET pass_hash=?, must_change=0 WHERE id=?').run(hashPassword(b.new), u.id); audit(u.id, 'password-changed', ''); return ok(res);
  }
  // a temporary password (first start, or reset by an admin) must be replaced before anything else works
  if (u.must_change) return fail(res, 403, 'Set your own password first');
  if (p === '/api/stream') return stream(req, res, u);

  const page = await calling.handle({ u, p, M, engine, body: () => body(req), mask: v => mask(v, u) });
  if (page !== undefined) return ok(res, page);
  // ---- agent actions ----
  if (p.startsWith('/api/agent/')) {
    allow('call.make');
    const act = p.slice(11);
    if (M !== 'POST' && !['calls', 'stats', 'leads', 'history', 'intl-status', 'qa'].includes(act)) return fail(res, 405, 'Use POST');
    const b = M === 'POST' ? await body(req) : {};
    const uid = u.id; if (act !== 'activity' && act !== 'screen' && M === 'POST') engine.activity(uid);   // those two are sent by the PC itself, not by the agent
    if (['dial', 'intl-dial', 'history'].includes(act) && (b.leadId || Q.leadId)) { const l = db.prepare('SELECT * FROM leads WHERE id=?').get(+(b.leadId || Q.leadId)); if (!l) return fail(res, 404, 'Lead not found'); if (!mayOpenLead(u, l)) return fail(res, 403, 'Not your lead'); }
    switch (act) {
      case 'login': engine.login(uid, { campaignId: b.campaignId }); return ok(res);
      case 'logout': engine.logout(uid); return ok(res);
      case 'ready': engine.ready(uid); return ok(res);
      case 'pause': engine.pause(uid, b.reason); return ok(res);
      case 'crm-break-retry': await require('./crm-breaks').retry(engine, uid); return ok(res);
      case 'crm-break-end-retry': await require('./crm-breaks').retryEnd(engine, uid); return ok(res);
      case 'crm-break-check': await require('./crm-breaks').recheck(engine, uid); return ok(res);
      case 'crm-break-close': await require('./crm-breaks').closeOpen(engine, uid); return ok(res);
      case 'campaign': engine.switchCampaign(uid, b.campaignId); return ok(res);
      case 'dial-crm': {   // a row of the CRM's Today Calling list; the call keeps the CRM lead id
        const row = crmApi.dumpRow(uid, +b.crmLeadId || 0); if (!row) return fail(res, 409, 'Refresh the Today Calling list, then call again');
        const a = engine.agents.get(uid); if (!a || a.state !== S.IDLE) return fail(res, 409, 'You must be Ready (idle) to dial');
        const c = engine.manualDial(uid, { leadId: leads.fromCrm(u, row, a.campaignId).id }); return ok(res, { callId: c && c.id });
      }
      case 'dial': { const c = engine.manualDial(uid, b); return ok(res, { callId: c && c.id }); }
      case 'answer': engine.answerInbound(uid); return ok(res);
      case 'hold': engine.hold(uid); return ok(res);
      case 'hangup': engine.hangup(uid); return ok(res);
      case 'decline': { const c = engine.calls.get((engine.agents.get(uid) || {}).callId); if (!c || c.state !== 'agent_ring') return fail(res, 409, 'This call is no longer ringing'); engine.hangup(uid); return ok(res); }
      case 'session/start': engine.startSession(uid, b.filter); return ok(res);
      case 'session/stop': engine.endSession(engine.agents.get(uid), 'stopped'); return ok(res);
      case 'next': engine.next(uid); return ok(res);
      case 'activity-ping': return ok(res);
      case 'transfer': engine.transfer(uid, b.toUserId); return ok(res);
      case 'dispose': engine.dispose(uid, b); return ok(res);
      case 'wa-call': {
        const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(+b.leadId); if (!lead) return fail(res, 404, 'Lead not found');
        if (lead.assigned_user_id !== uid && lead.callback_user_id !== uid) return fail(res, 403, 'You can WhatsApp-call only your own leads');
        if (msg.optedOut(lead.phone, 'whatsapp')) return fail(res, 400, 'Customer has opted out of WhatsApp');
        const c = engine.whatsappCall(uid, lead.id); return ok(res, { callId: c.id, url: msg.waLink(lead.phone) });
      }
      case 'activity': {
        if (b.missing) { activity.missing(uid, b.missing); const a = engine.agents.get(uid); if (a && a.state !== 'OFF') engine.alert('trk-' + uid, a, 'warn', `${a.name}: PC activity tracker not running (${String(b.missing).slice(0, 40)})`); return ok(res); }
        activity.save(uid, b); if (b.waDesk) wa.fromDesktop(uid, Object.assign({ day: b.day }, b.waDesk)); const cfg = activity.config(); const a = engine.agents.get(uid);
        if (a && (+(b.totals || {}).nonwork || 0) > cfg.nonworkAlertMin * 60) engine.alert('nw-' + uid + '-' + Math.floor(((b.totals || {}).nonwork || 0) / 600), a, 'warn', `${a.name}: ${Math.round(b.totals.nonwork / 60)} min on non-work apps/sites today`);
        return ok(res);
      }
      case 'auto-answer': { const a = engine.agents.get(uid); if (a) a.autoAnswer = !!b.on; return ok(res, { on: !!(a && a.autoAnswer) }); }
      case 'preview-call': { const c = engine.previewCall(uid); return ok(res, { callId: c.id }); }
      case 'preview-skip': engine.previewSkip(uid, b.reason); return ok(res);
      case 'preview-hold': engine.previewHold(uid, !!b.hold, String(b.why || '').slice(0, 20)); return ok(res);
      case 'intl-dial': {
        await crmApi.countries(uid).catch(() => {});   // fresh CRM phone lengths if the CRM answers; otherwise the last list, or none
        const c = engine.intlDial(uid, b); return ok(res, { callId: c.id });
      }
      case 'intl-status': return ok(res, gsm.intlFree());
      case 'wa-answered': engine.whatsappAnswered(uid); return ok(res);
      case 'wa-noanswer': engine.whatsappNoAnswer(uid, b.result); return ok(res);
      case 'screen': { const a = engine.agents.get(uid); if (a) a.screenReport = b.screen === 'hidden' ? 'non-work' : 'crm'; return ok(res); }
      case 'note-read': db.prepare('UPDATE notes SET read=1 WHERE to_user=?').run(uid); return ok(res);
      case 'leads': {
        const f = Q.filter || 'due'; const now = Date.now(); let w = 'l.assigned_user_id=? OR l.callback_user_id=?'; const pa = [uid, uid];
        let extra = " AND l.status IN ('new','retry','callback')";
        let intlW = ' AND COALESCE(l.is_intl,0)=0'; if (f === 'intl') { allow('call.intl'); intlW = ' AND l.is_intl=1'; }
        if (f === 'due') { extra += ' AND l.next_attempt_at<=?'; pa.push(now); } else if (f === 'fresh') extra = " AND l.status='new'"; else if (f === 'callbacks') extra = " AND l.status='callback'"; else if (f === 'closed') extra = " AND l.status NOT IN ('new','retry','callback')"; else if (f === 'all') extra = '';
        let sql = `SELECT l.*, c.name campaign FROM leads l LEFT JOIN campaigns c ON c.id=l.campaign_id WHERE (${w})${extra}${intlW}`;
        if (Q.campaignId) { sql += ' AND COALESCE(c.id,0)=?'; pa.push(+Q.campaignId || 0); }
        if (Q.q) { sql += ' AND (l.name LIKE ? OR l.phone LIKE ? OR l.city LIKE ? OR l.crm_lead_id = ?)'; pa.push('%' + Q.q + '%', '%' + Q.q + '%', '%' + Q.q + '%', +Q.q || -1); }
        const rows = db.prepare(sql + ' ORDER BY (l.status=\'callback\') DESC, l.next_attempt_at, l.priority, l.id LIMIT 300').all(...pa);
        const campaigns = leads.byCampaign(uid, now);
        const counts = db.prepare(`SELECT SUM(status IN ('new','retry','callback') AND next_attempt_at<=?) due, SUM(status='callback') callbacks, SUM(status IN ('new','retry','callback')) open, COUNT(*) total FROM leads WHERE assigned_user_id=? OR callback_user_id=?`).get(now, uid, uid);
        return ok(res, { rows: rows.map(r => Object.assign(r, { phone: mask(r.phone, u) })), counts, campaigns });
      }
      case 'history': { const rows = db.prepare('SELECT c.*, u.name agent FROM calls c LEFT JOIN users u ON u.id=c.user_id WHERE lead_id=? ORDER BY start DESC LIMIT 30').all(+Q.leadId); return ok(res, rows.map(r => Object.assign(r, { phone: mask(r.phone, u) }))); }
      case 'calls': { const rows = db.prepare("SELECT c.*, l.name lead_name, l.crm_lead_id, (SELECT o.last_error FROM crm_outbox o WHERE o.call_id=c.id AND o.state IN ('failed','blocked','pending')) crm_error FROM calls c LEFT JOIN leads l ON l.id=c.lead_id WHERE c.user_id=? AND c.start>=? ORDER BY c.start DESC LIMIT 60").all(uid, reports.range({}).from); return ok(res, rows.map(r => Object.assign(r, { phone: mask(r.phone, u) }))); }
      case 'stats': return ok(res, reports.agentMetrics(u, reports.range({}).from, Date.now()));
      case 'qa': return ok(res, db.prepare('SELECT r.*, u.name reviewer, c.start call_start, c.talk_sec FROM qa_reviews r LEFT JOIN users u ON u.id=r.reviewer_id LEFT JOIN calls c ON c.id=r.call_id WHERE r.agent_id=? ORDER BY r.created_at DESC LIMIT 50').all(uid));
      case 'qa-ack': db.prepare('UPDATE qa_reviews SET agent_ack=1 WHERE id=? AND agent_id=?').run(+b.id, uid); return ok(res);
    }
    return fail(res, 404, 'Unknown agent action');
  }
  // ---- supervisor / admin floor control ----
  if (p.startsWith('/api/sup/')) {
    allow('live.control');
    if (M !== 'POST') return fail(res, 405, 'Use POST');
    const b = await body(req); const a = engine.agents.get(+b.userId);
    if (p === '/api/sup/monitor/leave') { const left = await engine.unmonitor(String(b.callId), u); if (left) audit(u.id, 'monitor-leave', b.callId); return ok(res); }
    if (p === '/api/sup/monitor') { if (!['listen', 'whisper', 'barge'].includes(b.mode)) return fail(res, 400, 'Choose Listen, Whisper or Barge'); allow('monitor.' + b.mode); const call = engine.calls.get(b.callId); if (!call) return fail(res, 404, 'That call has ended'); if (!call.userId) return fail(res, 409, 'No agent is on that call yet'); within(call.userId); }
    else { if (!a || !isCaller(a.role)) return fail(res, 404, 'Agent not found'); within(a.id); }
    switch (p.slice(9)) {
      case 'ready': engine.forced(u.id, () => engine.ready(a.id)); audit(u.id, 'force-ready', a.name); return ok(res);
      case 'pause': engine.forced(u.id, () => engine.pause(a.id, b.reason || crmApi.breakLabel('meeting_with_tl') || 'Meeting with TL')); audit(u.id, 'force-pause', a.name); return ok(res);
      case 'logout': engine.logout(a.id, u.id); return ok(res);
      case 'note': db.prepare('INSERT INTO notes(to_user,from_user,text,ts) VALUES(?,?,?,?)').run(a.id, u.id, String(b.text || '').slice(0, 500), Date.now()); return ok(res);
      case 'monitor': { const r = await engine.monitor(b.callId, db.prepare('SELECT * FROM users WHERE id=?').get(u.id), b.mode); audit(u.id, 'monitor-' + b.mode, b.callId); return ok(res, r); }
    }
    return fail(res, 404, 'Unknown action');
  }
  // ---- live status ----
  if (p === '/api/live/board' || p === '/api/live/summary') {
    allow('live.view'); const f = floorFor(u, engine.snapshot()), a = f.agents.filter(x => (!Q.team || x.team === Q.team) && (!Q.campaign || x.campaignId === +Q.campaign) && (!Q.state || x.display === Q.state));
    if (p.endsWith('board')) return ok(res, a);
    return ok(res, Object.assign(live.summary(a), { teams: Object.fromEntries([...new Set(a.map(x => x.team || ''))].map(t => [t, live.summary(a.filter(x => (x.team || '') === t)).states])), queue: f.calls.filter(c => c.state === 'queued').length, lines: f.lines, sims: f.gsm }));
  }
  if (p === '/api/alerts') { allow('live.view'); return ok(res, live.recent().filter(seesAlert(u)).filter(x => Q.ack === undefined || !!x.ackBy === (Q.ack === '1'))); }
  if (/^\/api\/alerts\/\d+\/ack$/.test(p) && M === 'POST') { allow('live.control'); live.ack(engine, u, +p.split('/')[3], seesAlert(u)); return ok(res); }
  // ---- campaigns ----
  if (p === '/api/campaigns' && M === 'GET') {
    allow('campaigns.view');
    const rows = db.prepare('SELECT * FROM campaigns ORDER BY id').all().map(c => Object.assign(c, { agents: db.prepare('SELECT user_id FROM campaign_agents WHERE campaign_id=?').all(c.id).map(r => r.user_id), leads: db.prepare("SELECT COUNT(*) total, SUM(status IN ('new','retry','callback')) open FROM leads WHERE campaign_id=?").get(c.id) }));
    return ok(res, rows);
  }
  let m;
  if ((m = p.match(/^\/api\/campaigns\/(\d+)\/(status|pacing)$/)) && M === 'POST') {
    allow('campaigns.edit');
    const b = await body(req); const id = +m[1];
    if (m[2] === 'status') db.prepare('UPDATE campaigns SET status=? WHERE id=?').run(b.status === 'active' ? 'active' : 'paused', id);
    else db.prepare('UPDATE campaigns SET max_ratio=?, target_abandon=? WHERE id=?').run(Math.min(5, Math.max(1, +b.max_ratio || 2)), Math.min(10, Math.max(1, +b.target_abandon || 3)), id);
    engine.loadCampaigns(); audit(u.id, 'campaign-' + m[2], { id, ...b }); return ok(res);
  }
  if (p.startsWith('/api/campaigns')) allow('campaigns.edit');
  if (p === '/api/campaigns' && M === 'POST') {
    const b = await body(req); const f = ['name', 'type', 'status', 'ownership', 'max_ratio', 'target_abandon', 'ring_timeout', 'max_attempts', 'retry_minutes', 'start_time', 'end_time', 'caller_id', 'wrapup_sec', 'amd', 'recording', 'script', 'inbound_did', 'crm_sync', 'route', 'preview_sec', 'daily_reset', 'priority_agents', 'ivr_enabled', 'ivr_greeting', 'ivr_options', 'ivr_timeout', 'lead_order', 'ring_next_sec', 'max_queue_wait_sec', 'inbound_owner_first', 'callback_reassign_hours'];
    if (!b.name) return fail(res, 400, 'Campaign name is required');
    if (!b.route) b.route = 'gsm';
    if (!['followup_due_first', 'priority', 'oldest_first', 'rotation'].includes(b.lead_order)) b.lead_order = 'followup_due_first';
    const lim = (k, lo, hi, d) => { b[k] = Math.min(hi, Math.max(lo, Math.round(+b[k]) || d)); }; lim('ring_next_sec', 5, 60, 20); lim('max_queue_wait_sec', 20, 900, 120); lim('callback_reassign_hours', 1, 24, 4); b.inbound_owner_first = b.inbound_owner_first === undefined ? 1 : +b.inbound_owner_first ? 1 : 0;
    // inbound: up to 10 priority agents (in order) and an optional IVR menu (key 0–9 → inbound campaign)
    b.priority_agents = (Array.isArray(b.priority_agents) ? b.priority_agents : String(b.priority_agents || '').split(',')).map(Number).filter((x, i, a) => x > 0 && a.indexOf(x) === i).slice(0, 10).join(',');
    let io = {}; try { io = typeof b.ivr_options === 'object' && b.ivr_options ? b.ivr_options : JSON.parse(b.ivr_options || '{}'); } catch (e) { return fail(res, 400, 'IVR options are not valid'); }
    io = Object.fromEntries(Object.entries(io).filter(([k, v]) => /^[0-9]$/.test(k) && +v > 0).map(([k, v]) => [k, +v]));
    for (const v of Object.values(io)) { const t = db.prepare('SELECT type FROM campaigns WHERE id=?').get(v); if (!t || t.type !== 'inbound') return fail(res, 400, 'Each IVR key must lead to an inbound campaign'); }
    b.ivr_options = JSON.stringify(io); b.ivr_enabled = b.type === 'inbound' && +b.ivr_enabled && Object.keys(io).length ? 1 : 0;
    b.ivr_timeout = Math.min(20, Math.max(2, +b.ivr_timeout || 6)); b.ivr_greeting = String(b.ivr_greeting || 'akd-ivr-welcome').replace(/[^\w\-\/.]/g, '').slice(0, 120) || 'akd-ivr-welcome';
    if (b.priority_agents) { const bad = b.priority_agents.split(',').filter(id => !db.prepare("SELECT 1 FROM users WHERE id=? AND role IN ('agent','manager') AND active=1").get(+id)); if (bad.length) return fail(res, 400, 'Priority list contains a user who is not an active agent'); }
    if (b.inbound_did) { const mine = String(b.inbound_did).split(/[,\s]+/).filter(Boolean); for (const o of db.prepare("SELECT id, name, inbound_did FROM campaigns WHERE type='inbound' AND id<>? AND COALESCE(inbound_did,'')<>''").all(+b.id || 0)) { const dup = String(o.inbound_did).split(/[,\s]+/).find(x => mine.includes(x)); if (dup) return fail(res, 400, `Number ${dup} is already used by inbound campaign "${o.name}"`); } b.inbound_did = mine.join(', '); }
    if (b.type === 'predictive' && b.route !== 'trunk' && !getSetting('gsm_predictive_ack')) return fail(res, 400, 'Predictive dialing over GSM SIMs needs the one-time confirmation on the GSM Gateways page first');
    if (b.id) db.prepare(`UPDATE campaigns SET ${f.map(k => k + '=?').join(',')} WHERE id=?`).run(...f.map(k => b[k] ?? null), +b.id);
    else b.id = Number(db.prepare(`INSERT INTO campaigns(${f.join(',')},created_at) VALUES(${f.map(() => '?').join(',')},?)`).run(...f.map(k => b[k] ?? null), Date.now()).lastInsertRowid);
    if (Array.isArray(b.agents) && b.priority_agents) b.priority_agents.split(',').forEach(id => { if (!b.agents.map(Number).includes(+id)) b.agents.push(+id); });
    if (Array.isArray(b.agents)) { db.prepare('DELETE FROM campaign_agents WHERE campaign_id=?').run(b.id); const ins = db.prepare('INSERT OR IGNORE INTO campaign_agents(campaign_id,user_id) VALUES(?,?)'); b.agents.forEach(id => ins.run(b.id, +id)); }
    engine.loadCampaigns(); audit(u.id, 'campaign-save', { id: b.id, name: b.name }); return ok(res, { id: b.id });
  }
  if (p === '/api/campaigns/ivr-greeting' && M === 'POST') {
    const b = await body(req); const name = 'ivr-' + (+b.campaignId || 0) + '-' + Date.now().toString(36);
    const buf = Buffer.from(String(b.data || '').replace(/^data:[^,]*,/, ''), 'base64'); if (buf.length < 2000 || buf.length > 8e6) return fail(res, 400, 'Choose a WAV or MP3 file (max 8 MB)');
    const dir = getSetting('ivr_sound_dir') || '/var/lib/asterisk/sounds/akd'; const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return fail(res, 500, 'Cannot write to ' + dir + ' — run update-asterisk.sh once'); }
    const src = path.join(dir, name + '.upload'); fs.writeFileSync(src, buf);
    const conv = spawnSync('sox', [src, '-r', '8000', '-c', '1', '-b', '16', path.join(dir, name + '.wav')], { timeout: 30000 });
    fs.unlinkSync(src);
    if (conv.status !== 0) return fail(res, 400, 'Could not convert the file (is it a WAV or MP3?)' + (conv.error ? ' — sox is not installed: run update-asterisk.sh' : ''));
    audit(u.id, 'ivr-greeting', name); return ok(res, { greeting: path.join(dir, name) });
  }
  if ((m = p.match(/^\/api\/campaigns\/(\d+)$/)) && M === 'DELETE') {
    const id = +m[1]; if (engine.snapshot().agents.some(a => a.campaignId === id && a.state !== 'OFF')) return fail(res, 400, 'Agents are logged into this campaign');
    db.prepare('DELETE FROM campaign_agents WHERE campaign_id=?').run(id); db.prepare("UPDATE leads SET status='archived' WHERE campaign_id=?").run(id); db.prepare('DELETE FROM campaigns WHERE id=?').run(id);
    engine.loadCampaigns(); audit(u.id, 'campaign-delete', id); return ok(res);
  }
  if ((m = p.match(/^\/api\/campaigns\/(\d+)\/leads$/)) && M === 'POST') {
    const b = await body(req); const cid = +m[1]; const r = importLeads(cid, b.csv || '', b.assign || 'round_robin'); audit(u.id, 'leads-upload', { campaign: cid, ...r }); return ok(res, r);
  }
  if ((m = p.match(/^\/api\/campaigns\/(\d+)\/redistribute$/)) && M === 'POST') {
    allow('leads.assign');
    const b = await body(req); const cid = +m[1]; if (b.userIds) b.userIds.forEach(within); if (b.fromUserId) within(b.fromUserId);
    const ag = b.userIds && b.userIds.length ? b.userIds.map(Number) : db.prepare('SELECT user_id FROM campaign_agents WHERE campaign_id=?').all(cid).map(r => r.user_id).filter(id => inScope(u, id));
    if (!b.pool && !ag.length) return fail(res, 400, 'None of your people is in this campaign');
    let sql = `SELECT id FROM leads WHERE campaign_id=? AND status IN ('new','retry') AND (assigned_user_id IS NULL OR ${scopeSql(u, 'assigned_user_id')})`; const pa = [cid]; if (b.fromUserId) { sql += ' AND assigned_user_id=?'; pa.push(+b.fromUserId); } else if (b.onlyUnassigned) sql += ' AND assigned_user_id IS NULL';
    const ids = db.prepare(sql).all(...pa).map(r => r.id); const up = db.prepare('UPDATE leads SET assigned_user_id=? WHERE id=?');
    db.exec('BEGIN'); ids.forEach((id, i) => up.run(b.pool ? null : ag[i % ag.length], id)); db.exec('COMMIT');
    audit(u.id, 'leads-redistribute', { campaign: cid, n: ids.length }); return ok(res, { moved: ids.length });
  }
  if ((m = p.match(/^\/api\/campaigns\/(\d+)\/recycle$/)) && M === 'POST') {
    const b = await body(req); const r = db.prepare(`UPDATE leads SET status='retry', attempts=0, next_attempt_at=0 WHERE campaign_id=? AND status IN (${(b.statuses || ['max_attempts']).map(() => '?').join(',')})`).run(+m[1], ...(b.statuses || ['max_attempts']));
    audit(u.id, 'leads-recycle', { campaign: +m[1], n: r.changes }); return ok(res, { recycled: r.changes });
  }
  if ((m = p.match(/^\/api\/campaigns\/(\d+)\/import-crm$/)) && M === 'POST') {
    const b = await body(req); try { const r = await crm.importFollowups({ campaignId: +m[1], date: b.date, statuses: b.statuses }); audit(u.id, 'crm-import', r); return ok(res, r); } catch (e) { return fail(res, 400, e.message); }
  }
  // ---- one lead: the form on the desk, in My Data and on the Leads page ----
  if (p === '/api/leads/form' && M === 'GET') { allow('call.make'); return ok(res, leads.form(u, null)); }
  if (p === '/api/leads' && M === 'POST') { allow('call.make'); const l = leads.create(u, await body(req)); return ok(res, { id: l.id }); }
  if ((m = p.match(/^\/api\/leads\/(\d+)$/))) {
    allow('leads.view'); const b = M === 'POST' ? await body(req) : null, l = leads.get(m[1]); if (!l) return fail(res, 404, 'Lead not found');
    if (!mayOpenLead(u, l)) return fail(res, 403, 'Not your lead');
    if (b) { showLead(leads.update(u, l, b, [...engine.calls.values()].some(c => c.lead && c.lead.id === l.id))); return ok(res); }
    return ok(res, Object.assign({ lead: calling.named(Object.assign(l, { phone: mask(l.phone, u) })) }, leads.form(u, l)));
  }
  // ---- leads browse (admin / supervisor) ----
  if (p === '/api/leads' && M === 'GET') {
    allow('leads.view'); const mine = `(${scopeSql(u, 'l.assigned_user_id')}${can(u, 'leads.assign') ? ' OR l.assigned_user_id IS NULL' : ''})`;
    let sql = 'SELECT l.*, u.name owner FROM leads l LEFT JOIN users u ON u.id=l.assigned_user_id WHERE ' + mine; const pa = [];
    if (Q.campaignId) { sql += ' AND l.campaign_id=?'; pa.push(+Q.campaignId); } if (Q.status) { sql += ' AND l.status=?'; pa.push(Q.status); } if (Q.userId) { sql += ' AND l.assigned_user_id=?'; pa.push(+Q.userId); }
    if (Q.q) { sql += ' AND (l.name LIKE ? OR l.phone LIKE ?)'; pa.push('%' + Q.q + '%', '%' + Q.q + '%'); }
    const total = db.prepare(sql.replace('SELECT l.*, u.name owner', 'SELECT COUNT(*) n')).get(...pa).n;
    const rows = db.prepare(sql + ' ORDER BY l.id DESC LIMIT 200 OFFSET ?').all(...pa, (+Q.page || 0) * 200);
    const byStatus = Q.campaignId ? db.prepare('SELECT status, COUNT(*) n FROM leads l WHERE campaign_id=? AND ' + mine + ' GROUP BY status').all(+Q.campaignId) : [];
    return ok(res, { total, rows: rows.map(r => Object.assign(r, { phone: mask(r.phone, u) })), byStatus });
  }
  // ---- users ----
  if (p === '/api/people') { if (u.role !== 'qa') allow('users.view'); return ok(res, users.people(u)); }
  if (p === '/api/users' && M === 'GET') { allow('users.view'); return ok(res, users.listUsers(u, Q)); }
  if (p === '/api/users/tree') { allow('users.view'); return ok(res, users.orgTree(u, id => { const a = engine.agents.get(id); return a ? a.state : 'OFF'; })); }
  if (p.startsWith('/api/users')) {
    allow('users.manage'); if (M !== 'POST') return fail(res, 405, 'Use POST');
    const b = await body(req); let r;
    if (p === '/api/users') r = { id: users.save(b, u) };
    else if (p === '/api/users/import') r = users.importCsv(b.csv, u);
    else if (p === '/api/users/bulk-move') r = { moved: users.move(b.ids, b.reports_to, u) };
    else if ((m = p.match(/^\/api\/users\/(\d+)\/(move|signout-all|reset-password)$/))) {
      if (m[2] === 'move') r = { moved: users.move([+m[1]], b.reports_to, u) };
      else if (m[2] === 'signout-all') r = { sessions: auth.logoutAll(+m[1], u.id) };
      else { users.resetPassword(+m[1], b.password, u); r = { ok: true }; }
    } else return fail(res, 404, 'Not found');
    engine.loadAgents(); return ok(res, r);
  }
  // ---- DNC ----
  if (p === '/api/dnc') {
    allow('dnc.edit');
    if (M === 'GET') return ok(res, db.prepare('SELECT d.*, u.name by_name FROM dnc d LEFT JOIN users u ON u.id=d.added_by ORDER BY added_at DESC LIMIT 1000').all().map(r => Object.assign(r, { phone: crmDial.idOf(r.phone) ? 'CRM ' + r.phone : mask(r.phone, u) })));
    const b = await body(req); const nums = String(b.phones || '').split(/[\s,;]+/).map(x => crmDial.idOf(x) ? x : x.replace(/\D/g, '').slice(-10)).filter(x => crmDial.idOf(x) || x.length === 10);   // #123: a patient by CRM lead id
    if (M === 'POST') { const ins = db.prepare('INSERT OR IGNORE INTO dnc(phone,reason,added_by,added_at) VALUES(?,?,?,?)'); nums.forEach(n => ins.run(n, b.reason || 'Requested', u.id, Date.now())); db.prepare(`UPDATE leads SET status='dnc' WHERE substr(phone,-10) IN (${nums.map(() => '?').join(',') || "''"})`).run(...nums); audit(u.id, 'dnc-add', nums.length); return ok(res, { added: nums.length }); }
    if (M === 'DELETE') { allow('dnc.remove'); nums.forEach(n => db.prepare('DELETE FROM dnc WHERE phone=?').run(n)); audit(u.id, 'dnc-remove', nums.length); return ok(res); }
  }
  if (p === '/api/userwise') {   // one row per agent: time, calls by route, WhatsApp, SMS, CRM — for the User-wise view
    allow('reports.view');
    const { from, to } = reports.range(Q); const qq = Object.assign({}, Q, { from, to });
    const prod = reports.productivity(qq).rows; const mr = Object.fromEntries(msg.report(qq).rows.map(r => [r.id, r]));
    const cr = Object.fromEntries(db.prepare(`SELECT user_id,
        SUM(port IS NOT NULL) gsm, SUM(port IS NOT NULL AND result='connected') gsm_conn,
        SUM(port IS NULL AND COALESCE(extra,'') NOT LIKE '%"mode":"whatsapp"%' AND direction='out') trunk, SUM(port IS NULL AND COALESCE(extra,'') NOT LIKE '%"mode":"whatsapp"%' AND direction='out' AND result='connected') trunk_conn,
        SUM(direction='in') inb, MAX(start) last_call FROM calls WHERE start>=? AND start<? GROUP BY user_id`).all(from, to).map(r => [r.user_id, r]));
    const wn = Object.fromEntries(db.prepare('SELECT id, wa_number FROM users').all().map(r => [r.id, r.wa_number])); const pa = activity.byUser(from, to); const wact = wa.byUser(from, to);
    const rows = prod.map(r => { const m = mr[r.id] || {}; const c = cr[r.id] || {};
      return Object.assign({}, r, { wa_number: wn[r.id] ? mask(wn[r.id], u) : null, gsm: c.gsm || 0, gsm_conn: c.gsm_conn || 0, trunk: c.trunk || 0, trunk_conn: c.trunk_conn || 0, inb: c.inb || 0, last_call: c.last_call || null,
        wa_calls: m.wa_calls || 0, wa_calls_connected: m.wa_calls_connected || 0, wa_call_talk: m.wa_call_talk || 0, pc: pa[r.id] || null, wact: wact[r.id] || null, own_wa: m.click_chats || 0, wa_api: m.wa || 0, wa_read: m.wa_read || 0, sms: m.sms || 0, sms_delivered: m.sms_delivered || 0, replies: m.replies || 0, unread: m.unread || 0, msg_appts: m.appointments_7d || 0 }); });
    rows.forEach(r => { const a = engine.agents.get(r.id); r.live = a ? { state: a.state, since: a.since, reason: a.reason, bot: !!a.bot } : null; });
    return ok(res, { from, to, rows, activityEnabled: activity.config().enabled });
  }
  // ---- SMS & WhatsApp ----
  if (p.startsWith('/api/msg/')) {
    const act = p.slice(9);
    if (M === 'GET' && ['send', 'seen', 'optout'].includes(act)) return fail(res, 405, 'Use POST');
    const b = M === 'POST' || M === 'PUT' ? await body(req) : {};
    const mrow = r => Object.assign(r, { phone: mask(r.phone, u) });
    if (act === 'config') return ok(res, { waTarget: msg.S('wa_click_target'), smsMode: msg.S('sms_mode'), waMode: msg.S('wa_mode'), smsRoute: msg.S('sms_route'), smsFree: msg.S('sms_free_text') === '1', waFree: msg.S('wa_free_text') === '1', click: msg.S('wa_click_allowed') === '1', hours: msg.S('msg_hours') });
    if (act === 'templates' && M === 'GET') { const rows = db.prepare(`SELECT * FROM msg_templates ${can(u, 'settings.edit') && Q.all ? '' : 'WHERE active=1'} ORDER BY channel, name`).all(); rows.forEach(r => r.vars = msg.varsOf(r.body)); return ok(res, rows); }
    if (act === 'templates' && M === 'POST') {
      allow('settings.edit');
      const ch = b.channel === 'sms' ? 'sms' : 'whatsapp'; if (!String(b.name || '').trim() || !String(b.body || '').trim()) return fail(res, 400, 'Name and text are required');
      const bad = msg.varsOf(b.body).filter(v => !msg.VARS.includes(v)); if (bad.length) return fail(res, 400, 'Unknown placeholder: ' + bad.join(', ') + ' — use ' + msg.VARS.map(v => '{{' + v + '}}').join(' '));
      if (ch === 'whatsapp' && !String(b.wati_template || '').trim()) return fail(res, 400, 'WATI template name is required (exactly as approved in WATI)');
      const vals = [ch, String(b.name).trim(), String(b.body).trim(), b.category === 'promotional' ? 'promotional' : 'service', b.wati_template || null, b.dlt_template_id || null, b.active === undefined ? 1 : +b.active];
      if (b.id) db.prepare('UPDATE msg_templates SET channel=?,name=?,body=?,category=?,wati_template=?,dlt_template_id=?,active=? WHERE id=?').run(...vals, +b.id);
      else db.prepare('INSERT INTO msg_templates(channel,name,body,category,wati_template,dlt_template_id,active,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(...vals, u.id, Date.now());
      audit(u.id, 'msg-template-save', b.name); return ok(res);
    }
    if (act === 'send' && M === 'POST') { try { return ok(res, await msg.send(u, b)); } catch (e) { return fail(res, 400, e.message); } }
    if (act === 'lead') {
      const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(+Q.leadId); if (!lead) return fail(res, 404, 'Lead not found');
      if (u.role !== 'qa' && !mayOpenLead(u, lead)) return fail(res, 403, 'Not your lead');
      const rows = db.prepare("SELECT m.*, us.name agent, t.name template FROM messages m LEFT JOIN users us ON us.id=m.user_id LEFT JOIN msg_templates t ON t.id=m.template_id WHERE m.phone=? ORDER BY m.created_at DESC LIMIT 100").all(msg.last10(lead.phone)).map(mrow);
      if (isCaller(u.role)) db.prepare("UPDATE messages SET seen=1 WHERE phone=? AND direction='in' AND user_id=?").run(msg.last10(lead.phone), u.id);
      return ok(res, { lead: { id: lead.id, name: lead.name, phone: mask(lead.phone, u), procedure: lead.procedure, city: lead.city }, rows, optout: { sms: msg.optedOut(lead.phone, 'sms'), whatsapp: msg.optedOut(lead.phone, 'whatsapp') }, session: msg.sessionOpen(lead.phone) });
    }
    if (act === 'mine') {
      const f = Q.filter || 'all'; const from = Date.now() - (+Q.days || 7) * 86400000;
      let w = 'm.user_id=? AND m.created_at>=?'; if (f === 'replies') w += " AND m.direction='in'"; else if (f === 'unread') w += " AND m.direction='in' AND m.seen=0"; else if (f === 'failed') w += " AND m.status='failed'";
      const rows = db.prepare(`SELECT m.*, l.name lead_name, t.name template FROM messages m LEFT JOIN leads l ON l.id=m.lead_id LEFT JOIN msg_templates t ON t.id=m.template_id WHERE ${w} ORDER BY m.created_at DESC LIMIT 400`).all(u.id, from).map(mrow);
      const today = db.prepare("SELECT SUM(channel='sms' AND direction='out') sms, SUM(channel='whatsapp' AND direction='out') wa, SUM(direction='in') replies, SUM(direction='in' AND seen=0) unread, SUM(direction='out' AND status IN ('delivered','read','replied')) delivered, SUM(direction='out' AND read_at IS NOT NULL) read, SUM(direction='out' AND status='failed') failed FROM messages WHERE user_id=? AND created_at>=?").get(u.id, reports.range({}).from);
      return ok(res, { rows, today, caps: { sms: +msg.S('msg_agent_daily_sms'), wa: +msg.S('msg_agent_daily_wa') } });
    }
    if (act === 'seen' && M === 'POST') { db.prepare("UPDATE messages SET seen=1 WHERE user_id=? AND direction='in'" + (b.id ? ' AND id=?' : '')).run(...[u.id].concat(b.id ? [b.id] : [])); return ok(res); }
    if (act === 'optout' && M === 'POST') {
      const lead = b.leadId ? db.prepare('SELECT phone FROM leads WHERE id=?').get(+b.leadId) : null; const ph = msg.last10(lead ? lead.phone : b.phone); if (ph.length !== 10) return fail(res, 400, 'Number?');
      const ch = ['sms', 'whatsapp', 'all'].includes(b.channel) ? b.channel : 'all';
      if (b.remove) { allow('dnc.remove'); db.prepare('DELETE FROM msg_optout WHERE phone=? AND channel=?').run(ph, ch); }
      else db.prepare('INSERT OR REPLACE INTO msg_optout(phone,channel,at,source,by_user) VALUES(?,?,?,?,?)').run(ph, ch, Date.now(), b.reason || 'Customer asked', u.id);
      audit(u.id, b.remove ? 'msg-optout-remove' : 'msg-optout', ch); return ok(res);
    }
    allow('messages.track');
    if (act === 'log') {
      const { from, to } = reports.range(Q); let w = 'm.created_at>=? AND m.created_at<? AND ' + scopeSql(u, 'm.user_id'); const pa = [from, to];
      if (Q.channel) { w += ' AND m.channel=?'; pa.push(Q.channel); } if (Q.userId) { w += ' AND m.user_id=?'; pa.push(+Q.userId); }
      if (Q.status) { if (Q.status === 'in') w += " AND m.direction='in'"; else { w += ' AND m.status=?'; pa.push(Q.status); } }
      if (Q.team) { w += ' AND us.team=?'; pa.push(Q.team); }
      const rows = db.prepare(`SELECT m.*, us.name agent, us.team, l.name lead_name, t.name template FROM messages m LEFT JOIN users us ON us.id=m.user_id LEFT JOIN leads l ON l.id=m.lead_id LEFT JOIN msg_templates t ON t.id=m.template_id WHERE ${w} ORDER BY m.created_at DESC LIMIT ${Q.format === 'csv' ? 50000 : 500}`).all(...pa).map(mrow);
      if (Q.format === 'csv') return send(res, 200, reports.toCSV([['id', 'Message'], ['created_at', 'Time', v => new Date(v).toISOString()], ['channel', 'Channel'], ['direction', 'Dir'], ['agent', 'Agent'], ['team', 'Team'], ['lead_name', 'Lead'], ['crm_lead_id', 'CRM lead'], ['phone', 'Number'], ['template', 'Template'], ['body', 'Text'], ['provider', 'Route'], ['port', 'SIM'], ['status', 'Status'], ['error', 'Error'], ['delivered_at', 'Delivered', v => v ? new Date(v).toISOString() : ''], ['read_at', 'Read', v => v ? new Date(v).toISOString() : ''], ['replied_at', 'Replied', v => v ? new Date(v).toISOString() : '']], rows), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="messages.csv"' });
      return ok(res, rows);
    }
    if (act === 'optouts') return ok(res, db.prepare('SELECT o.*, us.name by_name FROM msg_optout o LEFT JOIN users us ON us.id=o.by_user ORDER BY at DESC LIMIT 500').all().map(r => Object.assign(r, { phone: mask(r.phone, u) })));
    if (act === 'sims') { const c = msg.smsPortCounts(); return ok(res, { counts: c, dailyCap: +msg.S('sms_port_daily_cap'), hourlyCap: +msg.S('sms_port_hourly_cap') }); }
    return fail(res, 404, 'Unknown');
  }
  // ---- settings / system ----
  if (p === '/api/settings') {
    allow('settings.edit');
    if (M === 'GET') { const rows = Object.fromEntries(db.prepare('SELECT key,value FROM settings').all().map(r => [r.key, /pass|secret/.test(r.key) && r.value ? '••••••' : r.value])); return ok(res, rows); }
    const b = await body(req); const before = getSetting('telephony_driver');
    for (const [k, v] of Object.entries(b)) { const bad = badSetting(k, v); if (bad) return fail(res, 400, bad); }
    for (const [k, v] of Object.entries(b)) { if (/pass|secret/.test(k) && v === '••••••') continue; if (k === 'wa_counter_secret') continue; setSetting(k, typeof v === 'object' ? JSON.stringify(v) : v); }
    if (getSetting('telephony_driver') !== before) { engine.setDriver(getSetting('telephony_driver') === 'asterisk' ? new AsteriskDriver() : new SimulatorDriver()); }
    audit(u.id, 'settings-save', Object.keys(b)); return ok(res);
  }
  if (p === '/api/settings/test-billing' && M === 'POST') { allow('settings.edit'); try { const r = await crm.testBilling(); return ok(res, r); } catch (e) { return fail(res, 400, e.message); } }
  if (p === '/api/settings/test-crm' && M === 'POST') { allow('settings.edit'); try { return ok(res, await crm.test()); } catch (e) { return fail(res, 400, e.message); } }
  if (p === '/api/telephony') { allow('system.view'); return ok(res, engine.driver.status()); }
  if (p.startsWith('/api/gsm')) {
    allow('gsm.view');
    if (p === '/api/gsm' && M === 'GET') { const d = gsm.detail(); if (maskOn(u)) d.ports.forEach(x => { if (x.sim_number) x.sim_number = 'xxxxxx' + String(x.sim_number).slice(-4); }); return ok(res, d); }
    allow('gsm.edit');
    if (M !== 'POST') return fail(res, 405, 'Use POST');
    const b = await body(req);
    const F = ['sim_number', 'operator', 'enabled', 'daily_cap', 'hourly_cap', 'min_gap_sec', 'note', 'intl', 'owner_user_id', 'inbound_campaign_id'];
    const upd = (id, o) => { const keys = F.filter(k => o[k] !== undefined && o[k] !== ''); if (!keys.length) return; db.prepare(`UPDATE gsm_ports SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => ['owner_user_id', 'inbound_campaign_id'].includes(k) ? (+o[k] || null) : ['enabled', 'daily_cap', 'hourly_cap', 'min_gap_sec', 'intl'].includes(k) ? +o[k] : String(o[k])), id); };
    if (p === '/api/gsm/port') { upd(+b.id, b); audit(u.id, 'gsm-port-edit', b); return ok(res); }
    if (p === '/api/gsm/bulk') { const ids = b.ids && b.ids.length ? b.ids : db.prepare('SELECT id FROM gsm_ports').all().map(r => r.id); ids.forEach(id => upd(+id, b)); audit(u.id, 'gsm-bulk-edit', { n: ids.length, ...b }); return ok(res, { updated: ids.length }); }
    if (p === '/api/gsm/check') { const r = await gsm.checkHealth(engine); return ok(res, r || { note: 'Telephony driver cannot report registrations' }); }
    if (p === '/api/gsm/unblock') { db.prepare('UPDATE gsm_ports SET blocked=0, blocked_reason=NULL, fail_streak=0 WHERE id=?').run(+b.id); audit(u.id, 'gsm-port-unblock', b.id); return ok(res); }
    if (p === '/api/gsm/ack') { if (!b.name || !b.confirm) return fail(res, 400, 'Name and confirmation are required'); setSetting('gsm_predictive_ack', `${b.name} · ${new Date().toISOString().slice(0, 10)}`); audit(u.id, 'gsm-predictive-ack', b.name); return ok(res); }
    if (p === '/api/gsm/ack-revoke') { setSetting('gsm_predictive_ack', ''); db.prepare("UPDATE campaigns SET status='paused' WHERE type='predictive' AND route<>'trunk'").run(); engine.loadCampaigns(); audit(u.id, 'gsm-predictive-ack-revoked', ''); return ok(res); }
    if (p === '/api/gsm/gateways') { if (!Array.isArray(b.gateways) || !b.gateways.length || b.gateways.some(g => !/^\d{1,3}(\.\d{1,3}){3}$/.test(String(g.ip || '').trim()))) return fail(res, 400, 'Each gateway needs a LAN IP like 192.168.1.201'); b.gateways.forEach(g => { g.ip = String(g.ip).trim(); }); let nextId = Math.max(0, ...b.gateways.map(g => +g.id || 0), ...JSON.parse(getSetting('gsm_gateways') || '[]').map(g => +g.id || 0)); setSetting('gsm_gateways', JSON.stringify((b.gateways || []).map((g, i) => ({ id: +g.id || ++nextId, name: String(g.name || 'GSM Gateway ' + (i + 1)), ip: String(g.ip || ''), ports: Math.min(64, Math.max(1, +g.ports || 32)) })))); gsm.syncPorts(); audit(u.id, 'gsm-gateways', b.gateways); return ok(res); }
    return fail(res, 404, 'Unknown');
  }
  if (p === '/api/system') { allow('system.view'); return ok(res, maint.health(engine)); }
  if (p === '/api/system/maintenance' && M === 'POST') { allow('system.manage'); return ok(res, await maint.nightly()); }
  if (p === '/api/timeline') {
    allow('reports.view'); const uid = +Q.userId || u.id; within(uid); const { from, to } = reports.range(Q);
    return ok(res, db.prepare('SELECT state,start,COALESCE(end,?) end,reason FROM agent_events WHERE user_id=? AND start<? AND (end IS NULL OR end>?) ORDER BY start').all(Date.now(), uid, to, from));
  }
  if (p === '/api/audit') {   // filters: from, to, userId, action, q; 200 rows a page
    allow('audit.view'); let w = scopeSql(u, 'a.user_id'); const pa = [];
    if (+Q.from) { w += ' AND a.ts>=?'; pa.push(+Q.from); } if (+Q.to) { w += ' AND a.ts<?'; pa.push(+Q.to); }
    if (+Q.userId) { w += ' AND a.user_id=?'; pa.push(+Q.userId); } if (Q.action) { w += ' AND a.action=?'; pa.push(Q.action); } if (Q.q) { w += ' AND a.detail LIKE ?'; pa.push('%' + Q.q + '%'); }
    const csv = Q.format === 'csv'; const rows = db.prepare(`SELECT a.*, u.name FROM audit a LEFT JOIN users u ON u.id=a.user_id WHERE ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...pa, csv ? 50000 : 200, csv ? 0 : Math.max(0, Math.floor(+Q.page) || 0) * 200);
    if (csv) { allow('reports.export'); return send(res, 200, reports.toCSV([['ts', 'When', v => new Date(v).toISOString()], ['name', 'User'], ['action', 'Action'], ['detail', 'Detail']], rows), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="audit.csv"' }); }
    return ok(res, { rows, actions: db.prepare(`SELECT DISTINCT a.action FROM audit a WHERE ${scopeSql(u, 'a.user_id')} ORDER BY a.action`).all().map(r => r.action) });
  }
  if (p === '/api/crm/log') { allow('system.view'); return ok(res, db.prepare(`SELECT g.* FROM crm_log g LEFT JOIN calls c ON c.id=g.call_id WHERE c.user_id IS NULL OR ${scopeSql(u, 'c.user_id')} ORDER BY g.id DESC LIMIT 200`).all()); }
  if (p === '/api/backup') { allow('system.manage'); const f = backup(); audit(u.id, 'backup-download', path.basename(f)); res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(f)}"` }); return fs.createReadStream(f).pipe(res); }
  // ---- calls & QA ----
  if (p === '/api/calls') {
    allow('recording.play'); if (Q.format === 'csv') allow('reports.export');
    const mine = u.role === 'manager' || u.role === 'agent' ? scopeSql(u, 'c.user_id') : `(c.user_id IS NULL OR ${scopeSql(u, 'c.user_id')})`;   // calls nobody answered: supervisors and QA see them too
    let sql = 'SELECT c.*, u.name agent, l.name lead_name, l.crm_lead_id, k.name campaign, (SELECT total FROM qa_reviews r WHERE r.call_id=c.id LIMIT 1) qa FROM calls c LEFT JOIN users u ON u.id=c.user_id LEFT JOIN leads l ON l.id=c.lead_id LEFT JOIN campaigns k ON k.id=c.campaign_id WHERE c.start>=? AND c.start<? AND ' + mine; const { from, to } = reports.range(Q); const pa = [from, to];
    if (Q.userId) { sql += ' AND c.user_id=?'; pa.push(+Q.userId); } if (Q.campaignId) { sql += ' AND c.campaign_id=?'; pa.push(+Q.campaignId); }
    if (Q.result) { sql += ' AND c.result=?'; pa.push(Q.result); } if (Q.connected) sql += " AND c.connect IS NOT NULL AND c.result='connected'";
    if (Q.unreviewed) sql += ' AND c.wrap_end IS NOT NULL AND NOT EXISTS (SELECT 1 FROM qa_reviews r WHERE r.call_id=c.id)';
    if (Q.minTalk) { sql += ' AND c.talk_sec>=?'; pa.push(+Q.minTalk); }    if (Q.recorded) sql += " AND (c.recording LIKE '%.wav' OR c.recording LIKE '%.mp3')";
    if (Q.q) { const digits = String(Q.q).replace(/\D/g, ''); sql += ' AND (l.name LIKE ? OR c.comment LIKE ? OR c.id LIKE ?' + (digits.length >= 4 ? ' OR c.phone LIKE ?' : '') + ')'; pa.push('%' + Q.q + '%', '%' + Q.q + '%', '%' + Q.q + '%'); if (digits.length >= 4) pa.push('%' + digits.slice(-10) + '%'); }
    const rows = db.prepare(sql + ' ORDER BY c.start DESC LIMIT ?').all(...pa, Math.min(+Q.limit || 300, 2000)).map(r => Object.assign(r, { phone: mask(r.phone, u) }));
    if (Q.format === 'csv') return send(res, 200, reports.toCSV([['id', 'Call'], ['start', 'Start', v => new Date(v).toISOString()], ['agent', 'Agent'], ['campaign', 'Campaign'], ['direction', 'Dir'], ['phone', 'Number'], ['result', 'Result'], ['ring_sec', 'Ring s'], ['talk_sec', 'Talk s'], ['hold_sec', 'Hold s'], ['acw_sec', 'ACW s'], ['status_id', 'Grade'], ['followup', 'Follow-up'], ['comment', 'Comment'], ['crm_state', 'CRM'], ['qa', 'QA']], rows), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="calls.csv"' });
    return ok(res, rows);
  }
  if ((m = p.match(/^\/api\/recording\/([A-Z0-9-]+)$/))) {
    allow('recording.play'); if (Q.download === '1') allow('recording.download');
    if (u.role !== 'admin') { const c = db.prepare('SELECT user_id FROM calls WHERE id=?').get(m[1]); if (!c) return fail(res, 404, 'Call not found'); within(c.user_id); }
    const s3Key = (db.prepare('SELECT recording_s3_key k FROM calls WHERE id=?').get(m[1]) || {}).k;
    if (s3Key) { const dl = Q.download === '1'; let to; try { to = recordings.link(s3Key, dl); } catch (e) { return fail(res, 503, e.message); } audit(u.id, dl ? 'recording-download' : 'recording-play', m[1]); res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end(); }
    const dirs = [path.join(DATA_DIR, 'recordings'), getSetting('recordings_dir') || '/var/spool/asterisk/recording'];
    for (const d of dirs) for (const ext of ['.wav', '.mp3']) { const f = path.join(d, m[1] + ext); if (fs.existsSync(f)) { const dl = Q.download === '1'; audit(u.id, dl ? 'recording-download' : 'recording-play', m[1]); res.writeHead(200, Object.assign({ 'Content-Type': MIME[ext] }, dl ? { 'Content-Disposition': `attachment; filename="${m[1]}${ext}"` } : {})); return fs.createReadStream(f).pipe(res); } }
    return fail(res, 404, 'No recording file: recording off, not answered, simulator or WhatsApp call, or deleted after the retention period');
  }
  if (p === '/api/qa/review' && M === 'POST') {
    allow('qa.review');
    const b = await body(req); if (!b.callId || typeof b.callId !== 'string') return fail(res, 400, 'Pick a call to review'); const call = db.prepare('SELECT * FROM calls WHERE id=?').get(b.callId); if (!call) return fail(res, 404, 'Call not found'); within(call.user_id);
    const form = JSON.parse(getSetting('qa_form')); let tot = 0, max = 0, fatal = 0;
    for (const f of form) { const v = Math.max(0, Math.min(f.w, +((b.scores || {})[f.k] ?? 0))); tot += v; max += f.w; if (f.fatal && b.fatal && b.fatal[f.k]) fatal = 1; }
    const total = fatal ? 0 : Math.round(tot / max * 1000) / 10;
    db.prepare('DELETE FROM qa_reviews WHERE call_id=? AND reviewer_id=?').run(b.callId, u.id);
    db.prepare('INSERT INTO qa_reviews(call_id,agent_id,reviewer_id,scores,total,fatal,comments,created_at) VALUES(?,?,?,?,?,?,?,?)').run(b.callId, call.user_id, u.id, JSON.stringify(b.scores || {}), total, fatal, String(b.comments || '').slice(0, 2000), Date.now());
    audit(u.id, 'qa-review', { call: b.callId, total }); return ok(res, { total });
  }
  if (p === '/api/qa/reviews') { allow('qa.review'); return ok(res, db.prepare('SELECT r.*, a.name agent, v.name reviewer FROM qa_reviews r LEFT JOIN users a ON a.id=r.agent_id LEFT JOIN users v ON v.id=r.reviewer_id WHERE ' + scopeSql(u, 'r.agent_id') + ' ORDER BY r.created_at DESC LIMIT 300').all()); }
  // ---- reports ----
  if ((m = p.match(/^\/api\/reports\/(\w+)$/))) {
    allow('reports.view'); if (Q.format === 'csv') allow('reports.export');
    const open = { agent: ['productivity', 'hourly', 'gaps'], manager: ['productivity', 'hourly', 'gaps', 'dispositions', 'qa', 'messages', 'whatsapp'], qa: ['productivity', 'hourly', 'gaps', 'campaigns', 'dispositions', 'qa', 'messages', 'whatsapp', 'sims'] }[u.role];   // supervisor, admin: all
    if (open && !open.includes(m[1])) return fail(res, 403, 'Not allowed');
    if (m[1] === 'conversion') { try { const r = await crm.conversion(reports.range(Q)); if (Q.format === 'csv') return send(res, 200, reports.toCSV(Object.keys(r.rows[0] || {}).map(k => [k, k]), r.rows), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="conversion.csv"' }); return ok(res, r); } catch (e) { return fail(res, 400, e.message); } }
    const fn = { sims: q => { const { from, to } = reports.range(q); return { from, to, rows: gsm.simReport(from, to) }; }, whatsapp: q => { const { from, to } = reports.range(q); const w = wa.byUser(from, to); const us = db.prepare(`SELECT id, name, team FROM users WHERE role IN ('agent','manager') AND active=1 AND ${scopeSql(u, 'id')}` + (q.team ? ' AND team=?' : '') + ' ORDER BY name').all(...(q.team ? [q.team] : [])); return { from, to, rows: us.map(x => { const r = w[x.id] || {}; return { agent: x.name, team: x.team, msgs_sent: r.sent || 0, msgs_received: r.received || 0, chats: r.chats || 0, wa_calls: r.calls || 0, calls_out: r.calls_out || 0, calls_in: r.calls_in || 0, calls_missed: r.calls_missed || 0, desktop_calls: r.desk_calls || 0, call_time_sec: r.talk || 0, counter: r.ext_at ? 'on' : 'not reporting' }; }) }; }, productivity: reports.productivity, hourly: reports.hourly, gaps: reports.gaps, campaigns: reports.campaigns, dispositions: reports.dispositions, qa: reports.qaSummary, messages: q => msg.report(q) }[m[1]];
    if (!fn) return fail(res, 404, 'Unknown report');
    const r = fn(Q);
    if (Q.format === 'csv' && r.rows) { const keys = Object.keys(r.rows[0] || {}).filter(k => !r.rows.some(x => x[k] != null && typeof x[k] === 'object')); return send(res, 200, reports.toCSV(keys.map(k => [k, k]), r.rows), 'text/csv; charset=utf-8', { 'Content-Disposition': `attachment; filename="${m[1]}.csv"` }); }
    return ok(res, r);
  }
  return fail(res, 404, 'Not found');
}
// CSV lead import: columns name, phone, city, procedure, source, grade, crm_lead_id, agent (username) — header row required
function importLeads(cid, csv, assign) {
  const lines = String(csv).replace(/\r/g, '').split('\n').filter(l => l.trim());
  if (lines.length < 2) return { added: 0, error: 'No rows' };
  const split = l => { const out = []; let cur = '', qq = false; for (const ch of l) { if (ch === '"') qq = !qq; else if (ch === ',' && !qq) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out.map(s => s.trim()); };
  const hdr = split(lines[0]).map(h => h.toLowerCase().replace(/[^a-z_]/g, ''));
  const col = n => hdr.findIndex(h => h === n || (n === 'phone' && ['mobile', 'number', 'phoneno', 'contact'].includes(h)) || (n === 'agent' && ['username', 'owner', 'assigned_to'].includes(h)));
  const ci = { name: col('name'), phone: col('phone'), city: col('city'), procedure: col('procedure'), source: col('source'), grade: col('grade'), crm: col('crm_lead_id'), agent: col('agent'), fu: col('followup') };
  if (ci.phone < 0) return { added: 0, error: 'A "phone" column is required' };
  const agents = db.prepare('SELECT user_id FROM campaign_agents WHERE campaign_id=? ORDER BY user_id').all(cid).map(r => r.user_id);
  const byName = Object.fromEntries(db.prepare("SELECT id, username FROM users WHERE role IN ('agent','manager')").all().map(r => [r.username, r.id]));
  const dnc = new Set(db.prepare('SELECT phone FROM dnc').all().map(r => r.phone));
  const dupe = db.prepare("SELECT 1 FROM leads WHERE campaign_id=? AND substr(phone,-10)=? AND status IN ('new','retry','callback')");
  const ins = db.prepare('INSERT INTO leads(campaign_id,crm_lead_id,name,phone,city,procedure,source,grade,assigned_user_id,status,followup_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  let added = 0, bad = 0, dup = 0, onDnc = 0, i = 0, intl = 0;
  db.exec('BEGIN');
  for (const l of lines.slice(1)) {
    const v = split(l); const raw = String(v[ci.phone] || '').trim(); const digits = raw.replace(/\D/g, '').replace(/^00/, '');
    if ((raw.startsWith('+') || raw.startsWith('00')) && !digits.startsWith('91') && digits.length >= 8 && digits.length <= 15) {   // international number → Team Leaders only
      const tls = db.prepare('SELECT u.id FROM users u JOIN campaign_agents ca ON ca.user_id=u.id AND ca.campaign_id=? WHERE u.is_tl=1 ORDER BY u.id').all(cid).map(r => r.id);
      db.prepare('INSERT INTO leads(campaign_id,name,phone,city,procedure,source,assigned_user_id,status,created_at,is_intl) VALUES(?,?,?,?,?,?,?,?,?,1)').run(cid, ci.name >= 0 ? v[ci.name] : '', digits, ci.city >= 0 ? v[ci.city] : null, ci.procedure >= 0 ? v[ci.procedure] : null, ci.source >= 0 ? v[ci.source] : null, tls.length ? tls[(i++) % tls.length] : null, 'new', Date.now());
      intl++; added++; continue;
    }
    const ph = digits.slice(-10);
    if (ph.length !== 10) { bad++; continue; } if (dnc.has(ph)) { onDnc++; continue; } if (dupe.get(cid, ph)) { dup++; continue; }
    let owner = null;
    if (assign === 'column' && ci.agent >= 0) owner = byName[String(v[ci.agent] || '').toLowerCase()] || null;
    else if (assign === 'round_robin' && agents.length) owner = agents[i++ % agents.length];
    ins.run(cid, ci.crm >= 0 ? (+v[ci.crm] || null) : null, ci.name >= 0 ? v[ci.name] : '', ph, ci.city >= 0 ? v[ci.city] : null, ci.procedure >= 0 ? v[ci.procedure] : null, ci.source >= 0 ? v[ci.source] : null, ci.grade >= 0 ? (+v[ci.grade] || null) : null, owner, 'new', ci.fu >= 0 ? v[ci.fu] || null : null, Date.now());
    added++;
  }
  db.exec('COMMIT');
  return { added, invalid: bad, duplicates: dup, dnc: onDnc, international: intl };
}
// ---------------- static ----------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let f = path.normalize(path.join(PUB, url.pathname === '/' ? 'index.html' : url.pathname));
    if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUB, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': f.endsWith('.html') ? 'no-store' : 'max-age=300' });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    if (e instanceof HttpError) { if (!res.headersSent) send(res, e.code, Object.assign({}, e.crm || {}, { error: e.message })); return; }   // e.crm: the CRM's own answer, for the dev tools
    // a plain Error is a refused action ("You must be Ready"): one line; anything else is a fault: full detail
    if (e && e.constructor === Error) console.warn(`[${new Date().toISOString()}] refused ${req.method} ${url.pathname}: ${e.message}`); else console.error(e);
    if (!res.headersSent) fail(res, 400, e && e.constructor === Error ? e.message : 'Something went wrong. Please try again.');
  }
});
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  AK Dialer Pro v${VERSION} running`);
  console.log(`  Open:      http://localhost:${PORT}   (other PCs: http://<this-computer-IP>:${PORT})`);
  console.log(`  Telephony: ${engine.driver.status().driver}   CRM: ${getSetting('crm_mode')}   Data: ${DB_FILE}\n`);
  if (process.env.AKD_CRM_API_BASE && !auth.crmBase()) console.warn('  WARNING: AKD_CRM_API_BASE must start with https:// — CRM sign-in is off.\n');
  if (auth.crmBase() && !auth.secretKey()) console.warn('  WARNING: AKD_SECRET_KEY is missing or not 32 bytes (base64) — CRM sign-in is off. See .env.example.\n');
  if (getSetting('telephony_driver') === 'asterisk' && ['', 'change-me'].includes(getSetting('ari_pass'))) console.warn('  WARNING: the Asterisk ARI password is empty or the old default. Set AKD_ARI_PASS in .env (and the same password in Asterisk ari.conf).\n');
});
process.on('SIGINT', () => { console.log('Saving and stopping…'); for (const a of engine.agents.values()) if (a.evId) db.prepare('UPDATE agent_events SET end=? WHERE id=?').run(Date.now(), a.evId); process.exit(0); });
process.on('SIGTERM', () => process.emit('SIGINT'));
