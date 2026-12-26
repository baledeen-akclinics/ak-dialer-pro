// AK Dialer Pro — sign-in, sessions and each user's CRM tokens.
// People sign in with their CRM email and password; accounts with auth_source='local' (the break-glass admin,
// demo installs) are checked against the dialer's own password hash and keep working when the CRM is down.
'use strict';
const crypto = require('node:crypto');
const { db, getSetting, audit, checkPassword } = require('./db');
const { HttpError } = require('./http-error');

const MIN = 60000, MAX_FAILS = 5, WINDOW = 5 * MIN, LOCK = 5 * MIN;
const maxAge = () => Math.max(1, +getSetting('session_max_hours') || 24) * 3600000, idleMax = () => Math.max(5, +getSetting('session_idle_min') || 720) * MIN;
const list = k => String(getSetting(k) || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const USER_COLS = 'id,username,email,name,role,reports_to,team,extension,crm_user_id,auth_source,must_change,active,is_tl';

// set by the server: isBusy(userId) = the seat is on a call; onEnd(userId) = sessions of this user were closed
const hooks = { isBusy: () => false, onEnd: () => {}, onCreated: () => {}, crmIdle: async () => {} };   // onCreated(userId): a CRM sign-in added a user; crmIdle(userId): their queued CRM calls are done

// ---------------- CRM REST client ----------------
// passwords and tokens go over this link, so plain http is accepted only for a CRM on this same computer (tests)
function crmBase() { const b = String(getSetting('crm_api_base') || '').trim().replace(/\/+$/, ''); return /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(b) ? b : ''; }
// → { status, data, body }; status 0 = no usable answer (network error, timeout)
async function crmRequest(method, path, { body, token, timeout = 8000 } = {}) {
  try {
    const r = await fetch(crmBase() + path, { method, signal: AbortSignal.timeout(timeout), redirect: 'error',
      headers: Object.assign({ Accept: 'application/json' }, body ? { 'Content-Type': 'application/json' } : {}, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => null);
    return { status: r.status, data: j && j.status === true ? j.data || {} : null, body: j };
  } catch (e) { return { status: 0, data: null, body: null, error: (e.cause && e.cause.code) || e.name }; }
}

// ---------------- CRM tokens (encrypted at rest, one row per user) ----------------
function secretKey() { const k = Buffer.from(String(process.env.AKD_SECRET_KEY || ''), 'base64'); return k.length === 32 ? k : null; }
function encrypt(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function decrypt(blob) {
  const b = Buffer.from(blob, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', secretKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}
const tokenRow = id => db.prepare('SELECT * FROM crm_tokens WHERE user_id=?').get(id);
const dropTokens = id => db.prepare('DELETE FROM crm_tokens WHERE user_id=?').run(id);
function saveTokens(userId, d) {
  db.prepare(`INSERT INTO crm_tokens(user_id,access_enc,refresh_enc,expires_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET access_enc=excluded.access_enc, refresh_enc=excluded.refresh_enc, expires_at=excluded.expires_at, updated_at=excluded.updated_at`)
    .run(userId, encrypt(d.access_token), encrypt(d.refresh_token), Date.now() + (+d.expires_in || 3600) * 1000, Date.now());
}
const refreshing = new Map();   // userId → Promise: the CRM rotates refresh tokens, so two refreshes must never run at once
// The user's CRM access token, refreshed when it is about to expire. Throws HttpError 401 when they must sign in again.
async function crmToken(userId) {
  const row = tokenRow(userId); if (!row) throw new HttpError(401, 'Sign in again to keep saving to the CRM');
  let access; try { access = decrypt(row.access_enc); } catch (e) { return lost(userId, 'cannot decrypt'); }   // AKD_SECRET_KEY was changed
  if (row.expires_at - Date.now() >= MIN) return access;
  if (!refreshing.has(userId)) refreshing.set(userId, refresh(userId, row).finally(() => refreshing.delete(userId)));
  return refreshing.get(userId);
}
function lost(userId, why) { dropTokens(userId); audit(userId, 'crm-token-lost', why); throw new HttpError(401, 'Sign in again to keep saving to the CRM'); }
async function refresh(userId, row) {
  let old; try { old = decrypt(row.refresh_enc); } catch (e) { return lost(userId, 'cannot decrypt'); }
  const t = Date.now(), r = await crmRequest('POST', '/auth/refresh', { body: { refresh_token: old } });
  const good = r.status === 200 && r.data && r.data.access_token && r.data.refresh_token;
  record(userId, 'POST', '/auth/refresh', r.status, Date.now() - t, good ? null : r.error || crmMessage(r)[1]);   // never the tokens
  const cur = tokenRow(userId); if (!cur) throw new HttpError(401, 'Sign in again to keep saving to the CRM');   // signed out meanwhile
  if (cur.refresh_enc !== row.refresh_enc) return decrypt(cur.access_enc);                                       // signed in again meanwhile
  if (good) { saveTokens(userId, r.data); return r.data.access_token; }
  if (r.status === 401 || r.status === 422) return lost(userId, 'refresh refused');   // the refresh token is no good: sign in again
  const [code, msg] = crmMessage(r); throw new HttpError(code === 401 ? 503 : code, msg);   // outage, 429 (10 a minute per IP), 5xx: the tokens are kept
}

// ---------------- CRM API calls made for a signed-in user (shared by every screen) ----------------
// One place for: the user's token (refreshed when needed), one retry after a 401, a log line per call, and a plain
// message for each kind of failure. Returns the CRM's body as it came; throws HttpError with that body attached
// (e.crm), so the dialer's API can pass the CRM's own answer to the browser even when it is an error.
const logCall = db.prepare('INSERT INTO crm_api_log(ts,user_id,method,path,status,ms,error) VALUES(?,?,?,?,?,?,?)');
function record(userId, method, path, status, ms, error) {
  const p = path.replace(/\?.*$/, '').replace(/\d{8,}/g, '…');   // no query strings (phone numbers) in the log
  try { logCall.run(Date.now(), userId || null, method, p, status, ms, error ? String(error).slice(0, 300) : null); } catch (e) { /* a lost log line must never stop the screen */ }
  console.log(`[crm] ${method} ${p} → ${status || 'no answer'} in ${ms} ms${error ? ' — ' + error : ''}`);
}
function crmMessage(r) {
  const b = r.body, f = b && (b.fields_error || b.errors || (b.data && b.data.errors));   // the CRM puts field errors in data.errors
  const fields = f && typeof f === 'object' ? Object.values(f).flat().filter(x => typeof x === 'string').join(' ') : '';
  if (r.status === 0) return [503, 'CRM is not reachable — check the internet connection and try again'];
  if (r.status === 401) return [401, 'Your CRM sign-in has expired — sign out and sign in again'];
  if (r.status === 403) return [403, 'The CRM does not allow this for your account'];
  if (r.status === 404) return [404, (b && b.message) || 'Not found in the CRM'];
  if (r.status === 422) return [422, fields || (b && b.message) || 'The CRM did not accept these details'];
  if (r.status === 429) return [429, 'The CRM is getting too many requests — wait a minute and try again'];
  if (r.status >= 500) return [502, 'The CRM had a problem — try again in a minute'];
  return [502, (b && b.message) || 'The CRM did not answer as expected'];   // e.g. 200 with status:false, or no JSON
}
// opts.public: an endpoint the CRM serves without sign-in (no token sent, so no refresh either)
async function crmCall(userId, method, path, opts = {}) {
  let token = opts.public ? null : await crmToken(userId), t = Date.now();
  let r = await crmRequest(method, path, Object.assign({}, opts, { token }));
  if (r.status === 401 && token) {   // token revoked or expired early: refresh once and try again
    record(userId, method, path, 401, Date.now() - t, 'token refused, refreshing');
    const row = tokenRow(userId); if (!row) throw new HttpError(401, 'Sign in again to keep using the CRM');
    if (!refreshing.has(userId)) refreshing.set(userId, refresh(userId, row).finally(() => refreshing.delete(userId)));
    token = await refreshing.get(userId); t = Date.now();
    r = await crmRequest(method, path, Object.assign({}, opts, { token }));
    if (r.status === 401) dropTokens(userId);
  }
  const good = r.status >= 200 && r.status < 300 && r.body && r.body.status === true;
  const [code, msg] = good ? [] : crmMessage(r);
  record(userId, method, path, r.status, Date.now() - t, good ? null : (r.error || msg));
  if (good) return r.body;
  const e = new HttpError(code, msg); e.crm = r.body; throw e;
}

// ---------------- failed-attempt limit (in the database, so a restart does not reset it) ----------------
function assertNotLocked(key) {
  const a = db.prepare('SELECT * FROM login_attempts WHERE key=?').get(key); const left = a && a.locked_until ? a.locked_until - Date.now() : 0;
  if (left > 0) { const m = Math.ceil(left / MIN); throw new HttpError(429, `Too many attempts — wait ${m} minute${m > 1 ? 's' : ''}`); }
}
function countFailure(key) {
  const t = Date.now(); const a = db.prepare('SELECT * FROM login_attempts WHERE key=?').get(key);
  const live = a && !a.locked_until && t - a.first_at < WINDOW; const n = live ? a.n + 1 : 1;
  db.prepare('INSERT OR REPLACE INTO login_attempts(key,n,first_at,locked_until) VALUES(?,?,?,?)').run(key, n, live ? a.first_at : t, n >= MAX_FAILS ? t + LOCK : null);
}
function uncountFailure(key) { db.prepare('UPDATE login_attempts SET n=MAX(0,n-1), locked_until=NULL WHERE key=?').run(key); }

// ---------------- sign-in ----------------
async function login({ login: name, password, ip = '', ua = '' }) {
  name = String(name || '').trim().toLowerCase().slice(0, 120); password = String(password || '');
  const key = ip + ':' + name; assertNotLocked(key);
  const u = name ? db.prepare('SELECT * FROM users WHERE username=? OR email=?').get(name, name) : null;
  const refuse = counted => {
    if (!counted) countFailure(key);
    audit(u && u.id, 'signin-failed', { ip });   // never the typed text: people type passwords into the wrong box
    throw new HttpError(401, 'Wrong email or password');
  };
  const localOk = () => !!(u && u.pass_hash && checkPassword(password, u.pass_hash));
  if (!name || !password) refuse();

  if ((u && u.auth_source === 'local') || getSetting('auth_mode') === 'local_only') {
    if (!localOk()) refuse();
    return open(u, 'local', { key, ip, ua });
  }
  if (!u && !name.includes('@')) refuse();   // not an email: the CRM cannot know it

  // CRM down or not set up: only the named break-glass accounts may use their local password
  const crmDown = (msg, counted) => {
    if (u && list('break_glass_users').includes(u.username)) { if (!localOk()) refuse(counted); return open(u, 'break-glass', { key, ip, ua }); }
    if (counted) uncountFailure(key);
    throw new HttpError(503, msg);
  };
  if (!crmBase() || !secretKey()) { if (!u) refuse(); return crmDown('CRM sign-in is not set up on this server — ask your admin'); }
  if (u && !u.email) throw new HttpError(403, 'Your account has no CRM email — ask your admin');

  countFailure(key);   // counted before the wait, so parallel guesses cannot slip past the limit; cleared on success
  const r = await crmRequest('POST', '/auth/login', { body: { email: u ? u.email : name, password } });
  if (r.status === 401 || r.status === 422) refuse(true);
  if (r.status === 429) { uncountFailure(key); throw new HttpError(429, 'The CRM is limiting sign-ins — wait a minute and try again'); }
  const d = r.data, cu = d && d.user;
  if (r.status !== 200 || !cu || !cu.id || !d.access_token || !d.refresh_token) return crmDown('CRM is not reachable — try again in a minute or ask your admin', true);
  uncountFailure(key);
  const email = String(cu.email || '').trim().toLowerCase();
  const me = db.prepare("SELECT * FROM users WHERE crm_user_id=? AND auth_source='crm'").get(+cu.id)
    || db.prepare("SELECT * FROM users WHERE email=? AND crm_user_id IS NULL AND auth_source='crm'").get(email)
    || provision(cu, email);
  if (!me) throw new HttpError(403, 'Your CRM account is not set up in the dialer — ask your admin');
  if (!me.active || cu.is_active === false) throw new HttpError(403, 'Account disabled');
  const taken = email && db.prepare('SELECT 1 FROM users WHERE (email=? OR username=?) AND id<>?').get(email, email, me.id);
  db.prepare('UPDATE users SET crm_user_id=?, name=?, email=?, updated_at=? WHERE id=?').run(+cu.id, String(cu.name || me.name), email && !taken ? email : me.email, Date.now(), me.id);
  saveTokens(me.id, d);
  return Object.assign(open(me, 'crm', { key, ip, ua }), { crm: r.body });   // the CRM's answer as it came, shown to the browser for debugging
}
// First CRM sign-in of someone the dialer does not know yet: add them with the role their CRM role maps to
// (setting crm_role_map). Admin is never given this way: an existing admin sets that role on the Users page.
function crmRole(cu) {
  let map = {}; try { map = JSON.parse(getSetting('crm_role_map') || '{}'); } catch (e) { /* bad JSON: nothing maps */ }
  const norm = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const names = (Array.isArray(cu.roles) ? cu.roles : []).map(r => String((r && r.name) || r).trim().toLowerCase());
  const RANK = { agent: 1, qa: 1, manager: 2, supervisor: 3 };   // several CRM roles: the highest one wins
  return names.map(n => norm[n]).filter(r => RANK[r]).sort((a, b) => RANK[b] - RANK[a])[0] || null;
}
function provision(cu, email) {
  if (getSetting('crm_auto_provision') !== '1' || !email) return null;
  const role = crmRole(cu); if (!role) return null;
  if (db.prepare('SELECT 1 FROM users WHERE username=? OR email=? OR crm_user_id=?').get(email, email, +cu.id)) return null;   // a local account owns it: the admin links it
  const id = Number(db.prepare(`INSERT INTO users(username,email,name,role,is_tl,crm_user_id,auth_source,pass_hash,must_change,active,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'crm',NULL,0,1,?,?)`).run(email, email, String(cu.name || email).slice(0, 120), role, role === 'manager' ? 1 : 0, +cu.id, Date.now(), Date.now()).lastInsertRowid);
  audit(null, 'user-created', { id, username: email, role, source: 'crm-signin' });
  hooks.onCreated(id);
  return db.prepare('SELECT * FROM users WHERE id=?').get(id);
}
function open(u, source, { key, ip, ua }) {
  if (!u.active) throw new HttpError(403, 'Account disabled');
  const t = Date.now(), max = maxAge(), token = crypto.randomBytes(24).toString('hex');
  db.prepare('DELETE FROM login_attempts WHERE key=?').run(key);
  const single = list('single_session_roles').includes(u.role) && db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id).changes;
  db.prepare('INSERT INTO sessions(token,user_id,created_at,last_seen,expires_at,ip,user_agent) VALUES(?,?,?,?,?,?,?)').run(token, u.id, t, t, t + max, ip, String(ua).slice(0, 200));
  db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(t, u.id);
  audit(u.id, 'signin', { ip, source });
  if (single) hooks.onEnd(u.id, 'replaced');   // after the new session exists: the seat moves to the new browser, it is not logged out
  return { token, maxAge: max / 1000, user: db.prepare(`SELECT ${USER_COLS} FROM users WHERE id=?`).get(u.id) };
}

// ---------------- sessions ----------------
function sessionUser(token) {
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token=?').get(token); if (!s) return null;
  const u = db.prepare(`SELECT ${USER_COLS} FROM users WHERE id=?`).get(s.user_id); if (!u || !u.active) return null;
  const t = Date.now(), end = s.expires_at || s.created_at + maxAge();
  // an expired session stays usable until the call and its wrap-up are finished
  if ((t > end || t - s.last_seen > idleMax()) && !hooks.isBusy(u.id)) {
    db.prepare('DELETE FROM sessions WHERE token=?').run(token); audit(u.id, 'session-expired', ''); hooks.onEnd(u.id, 'expired'); return null;
  }
  return u;
}
function touch(token) { const t = Date.now(); db.prepare('UPDATE sessions SET last_seen=? WHERE token=? AND last_seen<?').run(t, token, t - MIN); }
function logout(token) {
  const s = db.prepare('SELECT user_id FROM sessions WHERE token=?').get(token); if (!s) return;
  if (hooks.isBusy(s.user_id)) throw new HttpError(409, 'Finish the current call first');
  db.prepare('DELETE FROM sessions WHERE token=?').run(token); audit(s.user_id, 'signout', '');
  const last = !db.prepare('SELECT 1 FROM sessions WHERE user_id=?').get(s.user_id);
  hooks.onEnd(s.user_id, 'signout');   // first: signing out ends a break and reports "offline" to the CRM, with the user's token
  return last ? revokeCrm(s.user_id).catch(e => console.error('[crm] logout', e.message)) : Promise.resolve();
}
// POST /auth/logout: revokes the CRM tokens, once the user's queued CRM calls are done (at most 10 s). Not if they signed in again.
async function revokeCrm(userId) {
  if (!tokenRow(userId)) return;
  await Promise.race([Promise.resolve(hooks.crmIdle(userId)).catch(() => {}), new Promise(r => setTimeout(r, 10000).unref())]);
  if (db.prepare('SELECT 1 FROM sessions WHERE user_id=?').get(userId)) return;
  const row = tokenRow(userId); if (!row) return; dropTokens(userId);
  let access; try { access = decrypt(row.access_enc); } catch (e) { return; }
  const t = Date.now(), r = await crmRequest('POST', '/auth/logout', { token: access });
  record(userId, 'POST', '/auth/logout', r.status, Date.now() - t, r.status === 200 ? null : r.status === 401 ? 'token had already ended' : r.error || crmMessage(r)[1]);
}
function logoutAll(userId, byUserId) {
  const n = db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId).changes;
  if (byUserId) audit(byUserId, 'force-signout', { user: userId, sessions: n });
  hooks.onEnd(userId, 'forced'); return n;
}
function housekeeping() {
  const t = Date.now();
  db.prepare('DELETE FROM login_attempts WHERE first_at<?').run(t - 86400000);
  for (const s of db.prepare('SELECT token FROM sessions').all()) sessionUser(s.token);   // closes the expired ones
}
const crmLinked = u => u.auth_source !== 'crm' || !!tokenRow(u.id);

module.exports = { login, logout, logoutAll, sessionUser, touch, crmToken, crmRequest, crmCall, crmLinked, dropTokens, housekeeping, hooks, secretKey, crmBase };
