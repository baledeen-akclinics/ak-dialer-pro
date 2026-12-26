'use strict';
const { db, dbm } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const auth = require('../server/auth');
const users = require('../server/users');

// a stand-in for the CRM that follows CRM_API_v1: envelope, 401 for a bad password, refresh tokens that rotate
const crm = { calls: [], mode: 'ok', refresh: new Map(), n: 0, people: { 'one@example.com': { id: 501, name: 'Agent One' }, 'two@example.com': { id: 502, name: 'Agent Two' }, 'ghost@example.com': { id: 599, name: 'Not In Dialer' }, 'new@example.com': { id: 601, name: 'New Caller', roles: ['Telecaller'] }, 'boss@example.com': { id: 602, name: 'CRM Admin', roles: ['Admin'] } } };
const issue = email => { const t = { access_token: 'acc-' + ++crm.n, refresh_token: 'ref-' + crm.n, token_type: 'Bearer', expires_in: 3600 }; crm.refresh.set(t.refresh_token, email); return t; };
const server = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c; const b = raw ? JSON.parse(raw) : {}; crm.calls.push(req.url);
  const out = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: code === 200, code, message: '', data })); };
  if (crm.mode === '500') return out(500); if (crm.mode === '429') return out(429);
  if (req.url === '/auth/login') { const p = crm.people[b.email]; return p && b.password === 'crm-pass' ? out(200, { ...issue(b.email), user: { roles: [], ...p, email: b.email, is_active: true } }) : out(401); }
  if (req.url === '/auth/refresh') { await new Promise(r => setTimeout(r, 30)); const e = crm.refresh.get(b.refresh_token); if (!e) return out(401); crm.refresh.delete(b.refresh_token); return out(200, issue(e)); }
  if (req.url === '/auth/logout') { crm.loggedOut = (crm.loggedOut || []).concat(req.headers.authorization); return out(200, {}); }
  if (req.url === '/auth/me') {
    if (crm.me === 'cut') return req.socket.destroy();
    if (crm.me === '401once') { crm.me = 'ok'; return out(401); }
    if (crm.me && crm.me !== 'ok') return out(+crm.me);
    return out(200, { user: { id: 501, name: 'Agent One' } });
  }
  out(200, {});
});
const admin = db.prepare("SELECT * FROM users WHERE username='admin'").get();
const byEmail = e => db.prepare('SELECT * FROM users WHERE email=?').get(e);
const signIn = (login, password, ip = '10.0.0.' + crypto.randomInt(250)) => auth.login({ login, password, ip, ua: 'test' });
const refused = code => e => e.code === code;

test.before(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.env.AKD_CRM_API_BASE = `http://127.0.0.1:${server.address().port}`; process.env.AKD_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  dbm.setSetting('crm_api_base', process.env.AKD_CRM_API_BASE);
  users.save({ email: 'one@example.com', name: 'x', role: 'agent' }, admin); users.save({ email: 'two@example.com', name: 'y', role: 'agent' }, admin);
});
test.after(() => { server.close(); server.closeAllConnections(); });

test('CRM sign-in links the account by email and stores the tokens encrypted', async () => {
  const s = await signIn('One@Example.com', 'crm-pass'); const u = byEmail('one@example.com');
  assert.equal(s.user.id, u.id); assert.equal(u.crm_user_id, 501); assert.equal(u.name, 'Agent One'); assert.equal(u.pass_hash, null);
  const t = db.prepare('SELECT * FROM crm_tokens WHERE user_id=?').get(u.id);
  assert.ok(!JSON.stringify(t).includes('acc-') && !JSON.stringify(t).includes('ref-'));
  assert.match(await auth.crmToken(u.id), /^acc-/);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit').all()).includes('crm-pass'));
});

test('a CRM person who is not in the dialer is refused', () => assert.rejects(signIn('ghost@example.com', 'crm-pass'), e => e.code === 403 && /not set up/.test(e.message)));

test('five wrong passwords lock the sign-in, even with the right one after', async () => {
  for (let i = 0; i < 5; i++) await assert.rejects(signIn('two@example.com', 'nope', 'lock'), refused(401));
  await assert.rejects(signIn('two@example.com', 'crm-pass', 'lock'), refused(429));
  await signIn('two@example.com', 'crm-pass', 'other-pc');
});

test('parallel guesses cannot pass the limit', async () => {
  crm.calls.length = 0;
  await Promise.allSettled(Array.from({ length: 20 }, () => signIn('two@example.com', 'nope', 'burst')));
  assert.ok(crm.calls.length <= 5, `${crm.calls.length} guesses reached the CRM`);
});

test('a CRM rate limit or outage is not counted against the person', async () => {
  crm.mode = '429'; for (let i = 0; i < 6; i++) await assert.rejects(signIn('two@example.com', 'crm-pass', 'busy'), refused(429));
  crm.mode = '500'; for (let i = 0; i < 6; i++) await assert.rejects(signIn('two@example.com', 'crm-pass', 'busy'), refused(503));
  crm.mode = 'ok'; await signIn('two@example.com', 'crm-pass', 'busy');
});

test('the local admin signs in while the CRM is down; an unknown name never reaches the CRM', async () => {
  crm.mode = '500'; crm.calls.length = 0;
  assert.equal((await signIn('admin', process.env.AKD_INITIAL_PASSWORD)).user.role, 'admin');
  await assert.rejects(signIn('nobody', 'x'), refused(401)); assert.equal(crm.calls.length, 0); crm.mode = 'ok';
});

test('twenty requests at once refresh the CRM token only once', async () => {
  const id = byEmail('one@example.com').id; db.prepare('UPDATE crm_tokens SET expires_at=0 WHERE user_id=?').run(id); crm.calls.length = 0;
  const got = await Promise.all(Array.from({ length: 20 }, () => auth.crmToken(id)));
  assert.equal(crm.calls.filter(c => c === '/auth/refresh').length, 1); assert.equal(new Set(got).size, 1);
});

test('a refused refresh asks for a new sign-in; an outage keeps the tokens', async () => {
  const id = byEmail('one@example.com').id; const has = () => !!db.prepare('SELECT 1 FROM crm_tokens WHERE user_id=?').get(id);
  db.prepare('UPDATE crm_tokens SET expires_at=0 WHERE user_id=?').run(id);
  crm.mode = '500'; await assert.rejects(auth.crmToken(id), refused(502)); assert.ok(has());
  crm.mode = '429'; await assert.rejects(auth.crmToken(id), e => e.code === 429 && /too many requests/.test(e.message)); assert.ok(has(), 'the CRM allows 10 refreshes a minute: the tokens are kept');
  const log = db.prepare("SELECT path, status, error FROM crm_api_log WHERE path='/auth/refresh' ORDER BY id DESC LIMIT 2").all();
  assert.deepEqual(log.map(r => r.status), [429, 500]); assert.ok(log.every(r => !/acc-|ref-/.test(r.error || '')));
  crm.mode = 'ok'; crm.refresh.clear(); await assert.rejects(auth.crmToken(id), refused(401)); assert.ok(!has());
});

test('an agent has one session, a supervisor may have several', async () => {
  const a = await signIn('one@example.com', 'crm-pass'), b = await signIn('one@example.com', 'crm-pass');
  assert.equal(auth.sessionUser(a.token), null); assert.ok(auth.sessionUser(b.token));
  const x = await signIn('sup1', process.env.AKD_INITIAL_PASSWORD); await signIn('sup1', process.env.AKD_INITIAL_PASSWORD); assert.ok(auth.sessionUser(x.token));
});

test('an expired session ends, but never during a call', async () => {
  const s = await signIn('one@example.com', 'crm-pass'); db.prepare('UPDATE sessions SET expires_at=1 WHERE token=?').run(s.token);
  auth.hooks.isBusy = () => true; assert.ok(auth.sessionUser(s.token)); assert.throws(() => auth.logout(s.token), refused(409));
  auth.hooks.isBusy = () => false; assert.equal(auth.sessionUser(s.token), null);
});

test('a CRM Telecaller new to the dialer is added as an agent; a CRM admin is not added', async () => {
  const s = await signIn('new@example.com', 'crm-pass'); const u = byEmail('new@example.com');
  assert.equal(s.user.id, u.id); assert.equal(u.role, 'agent'); assert.equal(u.crm_user_id, 601); assert.equal(u.auth_source, 'crm');
  assert.equal(s.crm.status, true); assert.match(s.crm.data.access_token, /^acc-/);   // the CRM's answer, as it came
  await assert.rejects(signIn('boss@example.com', 'crm-pass'), e => e.code === 403 && /not set up/.test(e.message));
});

test('a CRM call: the answer as it came, one retry after a 401, a plain message for each failure, a log line', async () => {
  const id = (await signIn('two@example.com', 'crm-pass', 'me')).user.id; db.prepare('DELETE FROM crm_api_log').run();
  crm.me = 'ok'; assert.deepEqual((await auth.crmCall(id, 'GET', '/auth/me')).data.user, { id: 501, name: 'Agent One' });
  crm.me = '401once'; crm.calls.length = 0; assert.equal((await auth.crmCall(id, 'GET', '/auth/me')).status, true);
  assert.deepEqual(crm.calls, ['/auth/me', '/auth/refresh', '/auth/me']);
  for (const [m, code] of [['403', 403], ['404', 404], ['422', 422], ['429', 429], ['500', 502], ['cut', 503]]) {
    crm.me = m; await assert.rejects(auth.crmCall(id, 'GET', '/auth/me'), e => e.code === code && e.message.length > 5, `CRM ${m}`);
  }
  crm.me = '500'; await assert.rejects(auth.crmCall(id, 'GET', '/auth/me'), e => e.crm && e.crm.code === 500);   // the CRM's body rides along
  crm.me = '401'; await assert.rejects(auth.crmCall(id, 'GET', '/auth/me'), refused(401));
  assert.equal(db.prepare('SELECT 1 FROM crm_tokens WHERE user_id=?').get(id), undefined);   // refused twice: sign in again
  const log = db.prepare('SELECT * FROM crm_api_log ORDER BY id').all();
  assert.ok(log.length >= 10 && log.every(l => ['/auth/me', '/auth/refresh'].includes(l.path))); assert.ok(log.some(l => l.path === '/auth/refresh'));   // refreshes are logged too assert.ok(!JSON.stringify(log).includes('acc-'));
  crm.me = 'ok';
});

test('without the secret key CRM sign-in is refused, not stored in the clear', async () => {
  const k = process.env.AKD_SECRET_KEY; delete process.env.AKD_SECRET_KEY;
  try { await assert.rejects(signIn('one@example.com', 'crm-pass'), refused(503)); } finally { process.env.AKD_SECRET_KEY = k; }
});

test('sign-out: the agent leaves the engine with the CRM token still usable; then the tokens are revoked (POST /auth/logout)', async () => {
  const s = await signIn('two@example.com', 'crm-pass'), id = byEmail('two@example.com').id; crm.loggedOut = [];
  const access = 'Bearer ' + await auth.crmToken(id);
  let usable = null, release; const idle = new Promise(r => { release = r; });
  auth.hooks.onEnd = uid => { usable = auth.crmToken(uid).then(() => true, () => false); };   // e.g. the break end and "offline"
  auth.hooks.crmIdle = () => idle;
  const done = auth.logout(s.token);
  assert.equal(await usable, true); assert.ok(db.prepare('SELECT 1 FROM crm_tokens WHERE user_id=?').get(id), 'kept until the queued CRM calls are done');
  release(); await done;
  assert.ok(!db.prepare('SELECT 1 FROM crm_tokens WHERE user_id=?').get(id)); assert.deepEqual(crm.loggedOut, [access]);
  assert.equal(db.prepare("SELECT status FROM crm_api_log WHERE path='/auth/logout' ORDER BY id DESC").get().status, 200);
  auth.hooks.onEnd = () => {}; auth.hooks.crmIdle = async () => {};
});
test('sign-out: signing in again before the revoke keeps the new CRM tokens', async () => {
  const s = await signIn('two@example.com', 'crm-pass'), id = byEmail('two@example.com').id; crm.loggedOut = [];
  let release; auth.hooks.crmIdle = () => new Promise(r => { release = r; });
  const done = auth.logout(s.token); await signIn('two@example.com', 'crm-pass'); release(); await done;
  assert.ok(db.prepare('SELECT 1 FROM crm_tokens WHERE user_id=?').get(id)); assert.deepEqual(crm.loggedOut, []);
  auth.hooks.crmIdle = async () => {};
});
