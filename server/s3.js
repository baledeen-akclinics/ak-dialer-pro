// Amazon S3 with plain fetch (AWS Signature Version 4): store a file, check it, and make a short-lived link to play it.
// The access key comes only from the environment; it is never stored in the database or shown on a screen.
'use strict';
const crypto = require('node:crypto');
const { getSetting } = require('./db');

const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest(), sha = b => crypto.createHash('sha256').update(b).digest('hex');
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const stampOf = d => d.toISOString().replace(/[-:]|\.\d{3}/g, '');
function config() {
  const c = { bucket: getSetting('s3_bucket') || '', region: getSetting('s3_region') || 'ap-south-1', id: process.env.AKD_AWS_ACCESS_KEY_ID || '', secret: process.env.AKD_AWS_SECRET_ACCESS_KEY || '' };
  if (!c.bucket || !c.id || !c.secret) throw new Error('S3 is not set up: bucket name or access key is missing'); return c;
}
const hostOf = c => `${c.bucket}.s3.${c.region}.amazonaws.com`;
function signature(c, stamp, canonical) {
  const day = stamp.slice(0, 8), scope = `${day}/${c.region}/s3/aws4_request`;
  const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac('AWS4' + c.secret, day), c.region));
  return { scope, sig: hmac(key, `AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${sha(canonical)}`).toString('hex') };
}
function signedHeaders(c, method, key, headers, bodyHash, date = new Date()) {
  const stamp = stampOf(date), h = Object.assign({ host: c.host || hostOf(c), 'x-amz-content-sha256': bodyHash, 'x-amz-date': stamp }, headers);
  const names = Object.keys(h).map(k => k.toLowerCase()).sort(), low = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
  const { scope, sig } = signature(c, stamp, [method, '/' + key.split('/').map(enc).join('/'), '', ...names.map(n => n + ':' + low[n]), '', names.join(';'), bodyHash].join('\n'));
  low.authorization = `AWS4-HMAC-SHA256 Credential=${c.id}/${scope},SignedHeaders=${names.join(';')},Signature=${sig}`; delete low.host; return low;
}
function presign(c, key, seconds, extra = {}, date = new Date()) {
  const stamp = stampOf(date), host = c.host || hostOf(c), path = '/' + key.split('/').map(enc).join('/');
  const q = Object.assign({ 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${c.id}/${stamp.slice(0, 8)}/${c.region}/s3/aws4_request`, 'X-Amz-Date': stamp, 'X-Amz-Expires': seconds, 'X-Amz-SignedHeaders': 'host' }, extra);
  const qs = Object.keys(q).sort().map(k => enc(k) + '=' + enc(String(q[k]))).join('&');
  return `https://${host}${path}?${qs}&X-Amz-Signature=${signature(c, stamp, ['GET', path, qs, 'host:' + host, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n')).sig}`;
}
async function call(method, key, headers, body) {
  const c = config(), r = await fetch(`https://${hostOf(c)}/${key.split('/').map(enc).join('/')}`, { method, redirect: 'error', signal: AbortSignal.timeout(120000), headers: signedHeaders(c, method, key, headers, sha(body || '')), body });
  if (!r.ok) throw new Error(`S3 answered ${r.status}${method === 'HEAD' ? '' : ' ' + ((/<Code>(\w+)<\/Code>/.exec(await r.text().catch(() => '')) || [])[1] || '')}`.trim()); return r;
}
const put = (key, buf, type) => call('PUT', key, { 'content-type': type, 'x-amz-server-side-encryption': 'AES256', 'x-amz-checksum-sha256': crypto.createHash('sha256').update(buf).digest('base64') }, buf);   // S3 refuses the file if the checksum differs
async function head(key) { const r = await call('HEAD', key, { 'x-amz-checksum-mode': 'ENABLED' }); return { bytes: +r.headers.get('content-length'), sha256: r.headers.get('x-amz-checksum-sha256') }; }
const link = (key, download) => presign(config(), key, Math.min(3600, Math.max(30, +getSetting('recording_presign_sec') || 300)), { 'response-content-disposition': download ? `attachment; filename="${key.split('/').pop()}"` : 'inline' });
module.exports = { put, head, link, presign, signedHeaders, sha };
