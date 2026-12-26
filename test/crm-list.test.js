// The real server with a stand-in CRM that sends full numbers: the browser never gets them, and Call works from the lead id.
'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const os = require('node:os'), fs = require('node:fs'), path = require('node:path'), net = require('node:net'), http = require('node:http');
const { spawn, execFileSync } = require('node:child_process'), { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'akd-list-')), NUM = '9123470001';
const LEADS = [{ id: 901, name: 'Full Number', mobile: '+91 ' + NUM }, { id: 902, name: 'Hidden', mobile: '98781*****' }, { id: 903, name: 'Abroad', mobile: '+97150123456' }].map(l => ({ ...l, lead_status: { id: 3 }, called_today: false }));
const crm = http.createServer(async (req, res) => {
  let sent = ''; for await (const c of req) sent += c; const out = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: code === 200, code, message: '', data })); };
  if (req.url === '/auth/login') return out(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600, user: { ...(sent.includes('second@') ? { id: 802, name: 'Second Agent', email: 'second@example.com' } : { id: 801, name: 'List Agent', email: 'list@example.com' }), is_active: true, roles: ['Telecaller'] } });
  if (req.url.startsWith('/leads/today-calling/dump-1')) return out(200, { leads: LEADS, meta: { total: 3, page: 1, per_page: 100, last_page: 1 } });
  if (req.url.startsWith('/leads/lookup?')) return out(200, { lead: { id: 901, name: 'Full Number', mobile: NUM } });
  out(404, null);
});
let child, base, db;
const env = extra => { const e = { ...process.env, AKD_DATA: dir, AKD_ENV_FILE: path.join(dir, 'no.env'), AKD_INITIAL_PASSWORD: 'Test-Initial-123' }; for (const k of Object.keys(e)) if (/^AKD_(CRM|ARI|TELEPHONY|SECRET)/.test(k)) delete e[k]; return Object.assign(e, extra); };
test.before(async () => {
  await new Promise(r => crm.listen(0, '127.0.0.1', r)); const port = await new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); }); base = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, stdio: 'ignore', env: env({ PORT: String(port), AKD_CRM_API_BASE: 'http://127.0.0.1:' + crm.address().port, AKD_SECRET_KEY: Buffer.alloc(32, 7).toString('base64') }) });
  for (let i = 0; ; i++) { try { if ((await fetch(base + '/api/health')).ok) break; } catch (e) { if (i > 150) throw e; } await new Promise(r => setTimeout(r, 200)); }
  db = new DatabaseSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.db')))); db.exec('PRAGMA busy_timeout=5000');
});
test.after(async () => { if (db) db.close(); if (child) { const gone = new Promise(r => child.once('exit', r)); child.kill(); await gone; } crm.close(); crm.closeAllConnections(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* still locked on Windows */ } });

test('Today Calling: numbers reach the browser hidden, and Call dials the full number with its CRM id', async () => {
  const l = await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ login: 'list@example.com', password: 'x' }) }); assert.equal(l.status, 200); const cookie = l.headers.get('set-cookie').split(';')[0];
  const call = (m, u, b) => fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: b && JSON.stringify(b) });
  const text = await (await call('GET', '/api/crm/dump-1')).text(); assert.ok(!text.includes(NUM) && !text.includes('97150123456'), 'no full number in the answer');
  assert.deepEqual(JSON.parse(text).data.leads.map(x => [x.mobile, x.can_call]), [['xxxxxx0001', true], ['98781*****', true], ['xxxxxx3456', false]]);   // the simulator can call a hidden one
  const u = db.prepare("SELECT id FROM users WHERE name='List Agent'").get(), camp = db.prepare("SELECT id FROM campaigns WHERE type<>'inbound' AND status='active' LIMIT 1").get();
  db.prepare("UPDATE users SET extension='7001' WHERE id=?").run(u.id); db.prepare('INSERT OR IGNORE INTO campaign_agents(campaign_id,user_id) VALUES(?,?)').run(camp.id, u.id);
  await fetch(base + '/api/login', { method: 'POST', body: JSON.stringify({ login: 'second@example.com', password: 'x' }) });   // a new person signs in: the server reads all seats again
  for (const step of ['login', 'ready']) assert.equal((await call('POST', '/api/agent/' + step, {})).status, 200, step);
  const abroad = await call('POST', '/api/agent/dial-crm', { crmLeadId: 903 }); assert.equal(abroad.status, 400); assert.match((await abroad.json()).error, /international/);
  const r = await call('POST', '/api/agent/dial-crm', { crmLeadId: 901 }), body = await r.json(); assert.equal(r.status, 200, body.error);
  const c = db.prepare('SELECT c.phone,l.crm_lead_id crm,l.phone lead,l.id FROM calls c JOIN leads l ON l.id=c.lead_id WHERE c.id=?').get(body.callId); assert.deepEqual([c.phone, c.crm, c.lead], [NUM, 901, NUM]);
  assert.ok(!(await (await call('GET', '/api/crm/lookup?leadId=' + c.id)).text()).includes(NUM), 'the lookup hides it too');
});
test('gateway calls: the caller comes from the name when the number is the SIM account', () => {
  const out = path.join(dir, 'ast'), d2 = path.join(dir, 'gen'); execFileSync(process.execPath, ['install/asterisk/generate-config.js', out], { cwd: ROOT, env: env({ AKD_DATA: d2 }), stdio: 'ignore' });
  const gsm = fs.readFileSync(path.join(out, 'extensions.conf'), 'utf8').split('[from-gsm]')[1].split('\n;')[0].trim();
  assert.equal(gsm, ['exten => _X.,1,Goto(s,1)', 'exten => s,1,Set(AKD_FROM=${CALLERID(num)})', ' same => n,ExecIf($["${AKD_FROM}" = "${CHANNEL(endpoint)}"]?Set(AKD_FROM=${FILTER(0-9,${CALLERID(name)})}))', ' same => n,Stasis(akdialer,in,${AKD_FROM},${CHANNEL(endpoint)})', ' same => n,Hangup()'].join('\n'));
});
