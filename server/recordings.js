// Call recordings → Amazon S3: convert to MP3, upload, check, and only then delete the local copy.
// Off until Settings → Recordings is switched on. A recording that cannot be stored stays on this server.
'use strict';
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { db, DATA_DIR, getSetting } = require('./db');
const { trace } = require('./trace');
const { localDateTime } = require('./engine');
const { recDirs } = require('./maintenance');
const s3 = require('./s3');

const MAX_TRIES = 10, enabled = () => getSetting('recording_upload') === '1';
const set = (id, o) => { const k = Object.keys(o); db.prepare(`UPDATE recording_uploads SET ${k.map(x => x + '=?').join(',')}, updated_at=? WHERE call_id=?`).run(...k.map(x => o[x]), Date.now(), id); };   // column names come only from this file
const localFile = id => { for (const d of recDirs()) for (const ext of ['.mp3', '.wav']) { const f = path.join(d, id + ext); if (fs.existsSync(f)) return f; } return null; };
const run = (cmd, args) => new Promise(ok => { const p = spawn(cmd, args, { stdio: 'ignore' }); p.on('error', () => ok(false)); p.on('exit', c => ok(c === 0)); });
async function toMp3(wav, out) {
  const ok = async done => await done && fs.existsSync(out) && fs.statSync(out).size > 0;
  return await ok(run('ffmpeg', ['-y', '-loglevel', 'error', '-i', wav, '-ac', '1', '-b:a', '32k', out])) || await ok(run('lame', ['--quiet', '-b', '32', '-m', 'm', wav, out]));
}
function queue(call) {
  if (!enabled()) return; const r = db.prepare('SELECT recording FROM calls WHERE id=?').get(call.id);
  if (r && /\.(wav|mp3)$/.test(r.recording || '')) { db.prepare('INSERT OR IGNORE INTO recording_uploads(call_id,next_try_at,updated_at) VALUES(?,?,?)').run(call.id, Date.now() + 10000, Date.now()); db.prepare("UPDATE calls SET recording_state='queued' WHERE id=?").run(call.id); }
}
async function store(row, driver, cloud) {
  const id = row.call_id, tmp = path.join(DATA_DIR, 'recordings', 'upload'); fs.mkdirSync(tmp, { recursive: true });
  const src = localFile(id), fetched = path.join(tmp, id + '.wav'), mp3 = path.join(tmp, id + '.mp3');
  try {
    set(id, { state: 'converting' }); let file = src;
    if (!file && driver && driver.fetchRecording) { const b = await driver.fetchRecording(id); if (b) { fs.writeFileSync(fetched, b); file = fetched; } }
    if (!file) throw new Error('The recording file was not found');
    if (file.endsWith('.wav') && await toMp3(file, mp3)) file = mp3;   // no converter installed: the WAV is stored as it is
    const buf = fs.readFileSync(file), ext = path.extname(file), sum = crypto.createHash('sha256').update(buf).digest('base64');
    const day = localDateTime(db.prepare('SELECT start FROM calls WHERE id=?').get(id).start).slice(0, 10).replace(/-/g, '/');
    const key = `${String(getSetting('s3_prefix') || '').replace(/^\/+/, '')}${day}/${id}${ext}`;
    set(id, { state: 'uploading', bytes: buf.length, sha256: sum, s3_key: key }); await cloud.put(key, buf, ext === '.mp3' ? 'audio/mpeg' : 'audio/wav');
    set(id, { state: 'verifying' }); const h = await cloud.head(key); if (h.bytes !== buf.length || (h.sha256 && h.sha256 !== sum)) throw new Error('The stored file does not match the recording');
    db.prepare("UPDATE calls SET recording_s3_key=?, recording_state='uploaded' WHERE id=?").run(key, id); set(id, { state: 'done', last_error: null }); trace(id, 'recording_uploaded');
    // stored and checked: the local copies may go. One that cannot be deleted is left for the nightly clean-up.
    if (src) try { fs.unlinkSync(src); } catch (e) { console.error('[recordings] could not delete', src, e.code); } else if (driver && driver.deleteRecording) await driver.deleteRecording(id).catch(() => {});
  } finally { for (const f of [fetched, mp3]) try { fs.unlinkSync(f); } catch (e) { /* not made */ } }
}
let busy = false;
async function work(engine, cloud = s3) {
  if (busy || !enabled()) return; busy = true;
  try {
    for (let row; (row = db.prepare("SELECT * FROM recording_uploads WHERE state='pending' AND next_try_at<=? ORDER BY next_try_at LIMIT 1").get(Date.now()));) {
      try { await store(row, engine.driver, cloud); } catch (e) {
        const n = row.attempts + 1, dead = n >= MAX_TRIES; set(row.call_id, { state: dead ? 'failed' : 'pending', attempts: n, next_try_at: Date.now() + Math.min(2 ** n, 60) * 60000, last_error: String(e.message).slice(0, 200) });
        if (dead) { db.prepare("UPDATE calls SET recording_state='failed' WHERE id=?").run(row.call_id); trace(row.call_id, 'recording_failed', 'Kept on this server'); engine.alert('rec-up:' + Math.floor(Date.now() / 3600000), { id: 0, name: 'Server' }, 'warn', 'A recording could not be stored in the cloud. See Recording Uploads.'); }
      }
    }
  } finally { busy = false; }
}
function attach(engine) {
  db.exec("UPDATE recording_uploads SET state='pending' WHERE state IN ('converting','uploading','verifying')");   // the server stopped halfway: start that file again
  engine.on('callend', queue); setInterval(() => work(engine).catch(e => console.error('[recordings]', e.message)), 15000).unref();
}
const list = from => db.prepare("SELECT r.call_id, u.name agent, c.talk_sec seconds, r.state, r.attempts, r.bytes, c.end ended_at, r.updated_at, r.last_error error FROM recording_uploads r JOIN calls c ON c.id=r.call_id LEFT JOIN users u ON u.id=c.user_id WHERE r.state<>'done' OR r.updated_at>=? ORDER BY r.updated_at DESC LIMIT 1000").all(from);
const counts = from => Object.fromEntries(db.prepare("SELECT state, COUNT(*) n FROM recording_uploads WHERE state<>'done' OR updated_at>=? GROUP BY state").all(from).map(r => [r.state, r.n]));
const retry = id => db.prepare("UPDATE recording_uploads SET state='pending', attempts=0, next_try_at=0, last_error=NULL WHERE call_id=? AND state='failed'").run(id).changes;
module.exports = { attach, work, queue, list, counts, retry, localFile, link: s3.link };
