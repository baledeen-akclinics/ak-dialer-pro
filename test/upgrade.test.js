// a 1.8.6 database is upgraded in place: nobody is lost, everyone can still sign in
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'akd-up-'));
test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* still locked on Windows */ } });
const env = { ...process.env, AKD_DATA: dir, AKD_ENV_FILE: path.join(dir, 'no.env'), AKD_INITIAL_PASSWORD: 'Test-Initial-123' };
const run = () => { const r = spawnSync(process.execPath, ['-e', "require('./server/db');require('./server/upgrade')"], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const open = () => new DatabaseSync(fs.readdirSync(dir).filter(f => f.endsWith('.db')).map(f => path.join(dir, f))[0]);

test('the old users table is rebuilt with roles, links and passwords kept', () => {
  run(); let db = open();   // turn the new database back into the old shape
  db.exec(`PRAGMA foreign_keys=OFF; CREATE TABLE old(id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','supervisor','qa','agent')), team TEXT, extension TEXT, crm_user_id INTEGER, pass_hash TEXT NOT NULL, must_change INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_at INTEGER, is_tl INTEGER DEFAULT 0, wa_number TEXT, custom_col TEXT);
    INSERT INTO old SELECT id,username,name,CASE role WHEN 'manager' THEN 'agent' ELSE role END,team,extension,crm_user_id,pass_hash,must_change,active,created_at,CASE role WHEN 'manager' THEN 1 ELSE 0 END,wa_number,'keep' FROM users;
    DROP TABLE users; ALTER TABLE old RENAME TO users; UPDATE users SET crm_user_id=77 WHERE username IN ('agent01','agent02'); DELETE FROM settings WHERE key='upg_users_v2';`);
  const before = db.prepare('SELECT id,username,pass_hash FROM users ORDER BY id').all(); const tls = db.prepare('SELECT COUNT(*) n FROM users WHERE is_tl=1').get().n; db.close();
  assert.match(run(), /database copied/);
  db = open(); const q = (s, ...p) => db.prepare(s).get(...p);
  assert.deepEqual(db.prepare('SELECT id,username,pass_hash FROM users ORDER BY id').all(), before);
  assert.equal(q("SELECT COUNT(*) n FROM users WHERE role='manager'").n, tls); assert.equal(q("SELECT COUNT(*) n FROM users WHERE auth_source<>'local' OR custom_col<>'keep'").n, 0);
  assert.equal(q('SELECT COUNT(*) n FROM users WHERE crm_user_id=77').n, 1);
  assert.equal(q("SELECT COUNT(*) n FROM users a JOIN users m ON m.id=a.reports_to WHERE a.role='agent' AND (m.role<>'manager' OR m.team<>a.team)").n, 0);
  assert.ok(q("SELECT COUNT(*) n FROM users WHERE role='agent' AND reports_to IS NOT NULL").n > 0);
  assert.equal(q("SELECT COUNT(*) n FROM users WHERE role='manager' AND reports_to IS NOT NULL").n, 0, 'with several supervisors the admin decides');
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0); db.close();
  assert.equal(fs.readdirSync(path.join(dir, 'backups')).filter(f => f.startsWith('before-module1')).length, 1);
  assert.doesNotMatch(run(), /database copied/);   // once only
});
