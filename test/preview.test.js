'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const PORT = 18291, B = `http://127.0.0.1:${PORT}`; let proc;
const as = async role => { const r = await fetch(`${B}/preview/as/${role}`, { redirect: 'manual' }); assert.equal(r.status, 302); return r.headers.getSetCookie()[0].split(';')[0]; };
const get = async (cookie, p, body) => { const r = await fetch(B + p, { method: body ? 'POST' : 'GET', headers: { cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { code: r.status, data: await r.json() }; };

test.before(async () => {
  proc = spawn(process.execPath, ['tools/preview/index.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, AKD_PREVIEW_PORT: String(PORT) }, stdio: 'ignore' });
  for (let i = 0; i < 150; i++) { try { if ((await fetch(B + '/calling.css')).ok) return; } catch (e) { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error('the preview did not start');
});
test.after(() => { proc.kill('SIGINT'); });

test('every role opens without a password and sees only its own people', async () => {
  const agent = await as('agent'), manager = await as('manager'), admin = await as('admin');
  assert.match(agent, /^akd_preview=/, 'its own cookie name: never replaces the cookie of a real copy on this computer');
  const [a, m, all] = await Promise.all([agent, manager, admin].map(c => get(c, '/api/dashboard')));
  assert.ok(a.data.totals.calls > 0 && a.data.totals.calls < m.data.totals.calls && m.data.totals.calls < all.data.totals.calls);
  assert.equal(a.data.sims, null); assert.equal(all.data.sims.length, 21); assert.equal(all.data.sims.filter(s => s.intl).length, 2);
  assert.ok((await get(agent, '/api/agent/up-next')).data.length > 0);
});
test('new endpoints keep the role rules and hide full phone numbers', async () => {
  const agent = await as('agent'), manager = await as('manager');
  assert.equal((await get('', '/api/dashboard')).code, 401);
  assert.equal((await get(agent, '/api/admin/crm-outbox')).code, 403); assert.equal((await get(manager, '/api/admin/recordings')).code, 403);
  const cb = (await get(manager, '/api/callbacks')).data, open = cb.find(c => c.status === 'pending'); assert.ok(open); assert.ok(cb.every(c => /^xxxxxx\d{4}$/.test(c.phone)));
  assert.equal((await get(agent, `/api/callbacks/${open.id}/close`, { reason: 'spam' })).code, 403);
  assert.equal((await get(manager, `/api/callbacks/${open.id}/close`, { reason: 'nonsense' })).code, 400);
  assert.equal((await get(manager, `/api/callbacks/${open.id}/close`, { reason: 'spam' })).code, 200); assert.equal((await get(manager, '/api/callbacks')).data.find(c => c.id === open.id).status, 'closed');
  assert.equal((await get(manager, `/api/callbacks/${open.id}/close`, { reason: 'spam' })).code, 409);
});
test('a finished call has an ordered trace', async () => {
  const c = await as('manager'), call = (await get(c, '/api/calls?connected=1&minTalk=20')).data.find(x => x.end && x.direction === 'out');
  const t = (await get(c, `/api/calls/${call.id}/trace`)).data; const types = t.events.map(e => e.type);
  assert.deepEqual(types.filter(x => ['created', 'agent_leg_answered', 'customer_answered', 'bridged', 'hangup'].includes(x)), ['created', 'agent_leg_answered', 'customer_answered', 'bridged', 'hangup']);
});
test('another web address cannot reach the preview', async () => {
  const code = await new Promise((ok, no) => http.get({ host: '127.0.0.1', port: PORT, path: '/preview/as/admin', headers: { Host: 'evil.example' } }, r => { r.resume(); ok(r.statusCode); }).on('error', no)); assert.equal(code, 403);
});
