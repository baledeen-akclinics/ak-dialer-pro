// Screen preview: the real dialer in simulator mode, on a throw-away database of invented patients, with a role
// switcher in place of sign-in. Run: npm run preview, then open http://localhost:8090
// The switcher exists only here, never in server/, and answers only this computer (127.0.0.1).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const PORT = +process.env.AKD_PREVIEW_PORT || 8090, INNER = PORT + 10000;
const TMP = path.join(os.tmpdir(), 'akd-preview-');
// left behind when the window was closed instead of Ctrl+C
for (const f of fs.readdirSync(os.tmpdir())) if (f.startsWith('akd-preview-')) { const p = path.join(os.tmpdir(), f); try { if (Date.now() - fs.statSync(p).mtimeMs > 86400000) fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} }
const dir = fs.mkdtempSync(TMP);
const password = crypto.randomBytes(18).toString('base64url');   // of the inner server; never shown
// nothing from the developer's .env: no CRM, no Asterisk, no real database
for (const k of Object.keys(process.env)) if (/^(AKD|AWS)_/.test(k)) delete process.env[k];
Object.assign(process.env, { AKD_DATA: dir, AKD_ENV_FILE: path.join(dir, 'none.env'), PORT: String(INNER), AKD_INITIAL_PASSWORD: password, AKD_TELEPHONY_DRIVER: 'simulator' });

const VIEW_AS = require('./seed').seed();
require('../../server/index');
const mock = require('./mock-api');

const PUB = path.join(__dirname, '..', '..', 'public');
const FILES = { '/preview/client.js': [path.join(__dirname, 'client.js'), 'text/javascript; charset=utf-8'], '/calling.js': [path.join(PUB, 'calling.js'), 'text/javascript; charset=utf-8'], '/calling.css': [path.join(PUB, 'calling.css'), 'text/css; charset=utf-8'] };
const page = () => fs.readFileSync(path.join(PUB, 'index.html'), 'utf8')
  .replace('</head>', '<link rel="stylesheet" href="/calling.css">\n</head>')
  .replace('<script src="/app.js">', '<script src="/preview/client.js"></script>\n<script src="/app.js">')
  .replace('</body>', '<script src="/calling.js"></script>\n</body>');

// Cookies are shared by every port of localhost, so the preview keeps its own name and never signs you out of a real copy.
const inward = c => String(c || '').split(/;\s*/).filter(x => x.startsWith('akd_preview=')).map(x => 'akd=' + x.slice(12)).join('; ');
const outward = list => (list || []).map(c => c.replace(/^akd=/, 'akd_preview='));
function forward(req, res) {
  const up = http.request({ agent: false, host: '127.0.0.1', port: INNER, method: req.method, path: req.url, headers: Object.assign({}, req.headers, { cookie: inward(req.headers.cookie) }) }, r => {
    const h = Object.assign({}, r.headers); if (h['set-cookie']) h['set-cookie'] = outward(h['set-cookie']);
    res.writeHead(r.statusCode, h); r.pipe(res);
  });
  up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => up.destroy()); req.pipe(up);
}
async function signInAs(role, res) {
  const username = VIEW_AS[role]; if (!username) { res.writeHead(404); return res.end('Unknown role'); }
  const r = await fetch(`http://127.0.0.1:${INNER}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: username, password }) });
  res.writeHead(302, { Location: '/', 'Set-Cookie': outward(r.headers.getSetCookie()), 'Cache-Control': 'no-store' }); res.end();
}
const answer = async (req, res) => {
  try {
    // a page on another site must not reach this server through the browser (DNS rebinding)
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) { res.writeHead(403); return res.end(); }
    const url = new URL(req.url, 'http://localhost'); const p = url.pathname;
    if (p.startsWith('/preview/as/')) return await signInAs(p.slice(12), res);
    if (p === '/') {
      if (!mock.userOf(req)) return await signInAs('agent', res);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(page());
    }
    if (Object.hasOwn(FILES, p)) { res.writeHead(200, { 'Content-Type': FILES[p][1], 'Cache-Control': 'no-store' }); return fs.createReadStream(FILES[p][0]).pipe(res); }
    if (await mock.handle(req, res, url)) return;
    forward(req, res);
  } catch (e) { console.error('[preview]', e); if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"Preview error"}'); }
};
const server = http.createServer(answer);
server.listen(PORT, '127.0.0.1', () => console.log(`\n  SCREEN PREVIEW (sample data only): http://localhost:${PORT}\n  Press Ctrl+C to stop.\n`));
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use — the preview may already be running: http://localhost:${PORT}` : e.message); process.exit(1); });
http.createServer(answer).on('error', () => {}).listen(PORT, '::1');   // Windows tries IPv6 first for "localhost"
process.on('exit', () => { try { require('../../server/db').db.close(); } catch (e) {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} });
