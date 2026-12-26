// AK Dialer Pro — schema upgrades (safe to run on every start) and crash/restart recovery.
'use strict';
const { db, getSetting, setSetting, audit } = require('./db');
require('./gsm');   // creates gsm_ports
const add = (t, c) => { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch (e) { /* exists */ } };
add('campaigns', 'preview_sec INTEGER DEFAULT 0');      // preview: auto-dial after N seconds (0 = agent clicks Call)
add('campaigns', 'daily_reset INTEGER DEFAULT 0');      // reset attempts every morning (daily dump)
add('users', 'is_tl INTEGER DEFAULT 0');                 // Team Leader: may call international numbers
add('leads', 'is_intl INTEGER DEFAULT 0');               // international number (stored with country code, never auto-dialled)
add('gsm_ports', 'intl INTEGER DEFAULT 0');              // SIM with international calling
add('campaigns', "priority_agents TEXT DEFAULT ''");      // inbound: up to 10 agents who get the calls first, in order
add('campaigns', 'ivr_enabled INTEGER DEFAULT 0');        // inbound: play a menu ("press 1 for …") before queueing
add('campaigns', "ivr_greeting TEXT DEFAULT 'akd-ivr-welcome'");
add('campaigns', "ivr_options TEXT DEFAULT '{}'");         // {"1": campaignId, "2": campaignId, …}
add('campaigns', 'ivr_timeout INTEGER DEFAULT 6');
const defs = { intl_dial_prefix: '00', intl_reserve: '1', intl_daily_cap: '30' };
// recordings are kept 6 months (180 days) and then deleted automatically; move older installs off the old 365-day default once
if (!getSetting('upg_retention_180')) { if (String(getSetting('recording_retention_days') || '365') === '365') setSetting('recording_retention_days', '180'); setSetting('upg_retention_180', '1'); }
for (const [k, v] of Object.entries(defs)) if (getSetting(k) == null) setSetting(k, v);

// ---- recovery after a crash, power cut or restart: nothing may stay "in progress" ----
function recover() {
  const t = Date.now(); const last = +getSetting('heartbeat') || t;
  const open = db.prepare('SELECT id, connect, start FROM calls WHERE end IS NULL').all();
  const upd = db.prepare("UPDATE calls SET end=?, result=CASE WHEN connect IS NOT NULL THEN 'interrupted' ELSE 'dropped' END, talk_sec=CASE WHEN connect IS NOT NULL THEN MAX(0, (? - connect)/1000) ELSE talk_sec END WHERE id=?");
  for (const c of open) upd.run(Math.max(c.start, Math.min(last, t)), Math.min(last, t), c.id);
  const leads = db.prepare("UPDATE leads SET status='retry', next_attempt_at=? WHERE status IN ('dialing','preview')").run(t).changes;
  const ev = db.prepare('UPDATE agent_events SET end=MAX(start, ?) WHERE end IS NULL').run(Math.min(last, t)).changes;
  if (open.length || leads || ev) { audit(null, 'startup-recovery', { calls: open.length, leads, events: ev }); console.log(`  Recovery: closed ${open.length} unfinished calls, released ${leads} leads, closed ${ev} open agent states`); }
}
recover();
setInterval(() => setSetting('heartbeat', Date.now()), 30000).unref();
setSetting('heartbeat', Date.now());

// ---- defaults for new and upgraded installs (only add what is missing) ----
const hasCamp = n => db.prepare('SELECT id FROM campaigns WHERE name=?').get(n);
if (!hasCamp('Daily Dump – My Own Leads') && db.prepare("SELECT COUNT(*) n FROM users WHERE role='agent'").get().n) {
  const id = Number(db.prepare(`INSERT INTO campaigns(name,type,status,ownership,max_ratio,target_abandon,ring_timeout,max_attempts,retry_minutes,start_time,end_time,caller_id,wrapup_sec,script,route,preview_sec,daily_reset,created_at)
    VALUES('Daily Dump – My Own Leads','predictive','active','strict',2.5,3,28,5,120,'10:00','19:30','',90,?, 'trunk', 10, 1, ?)`).run('Your own daily data, dialled for you: the dialer rings 2–3 of YOUR leads at once and gives you the first patient who answers. Not connected? It comes back after 2 hours (up to 5 times a day).', Date.now()).lastInsertRowid);
  const ins = db.prepare('INSERT OR IGNORE INTO campaign_agents(campaign_id,user_id) VALUES(?,?)');
  db.prepare("SELECT id FROM users WHERE role='agent'").all().forEach(u => ins.run(id, u.id));
  if (getSetting('telephony_driver') !== 'asterisk') {   // demo data only on simulator installs: 8 own leads per agent
    const FN = ['Aman', 'Rajat', 'Sonia', 'Karan', 'Meena', 'Tarun', 'Isha', 'Gaurav', 'Ritu', 'Yash'], LN = ['Malhotra', 'Kapoor', 'Chawla', 'Saini', 'Dhillon', 'Khanna'];
    const il = db.prepare("INSERT INTO leads(campaign_id,name,phone,city,procedure,source,grade,assigned_user_id,status,priority,created_at,followup_at) VALUES(?,?,?,?,?,?,?,?,'new',5,?,?)");
    let k = 0; db.prepare("SELECT id FROM users WHERE role='agent'").all().forEach(u => { for (let j = 0; j < 8; j++, k++) il.run(id, FN[k % 10] + ' ' + LN[k % 6], '9' + String(800000000 + k * 7919).slice(-9), 'Ludhiana', 'Hair Transplant', 'Daily dump', [4, 5, 6, 8][k % 4], u.id, Date.now(), null); });
  }
}
// fresh leads are worked in preview mode
if (!getSetting('upg_fresh_preview')) { db.prepare("UPDATE campaigns SET type='preview', preview_sec=15 WHERE name LIKE 'Fresh Leads%' AND type='predictive'").run(); setSetting('upg_fresh_preview', '1'); }
// Team Leader accounts (one per team) if none exist yet
if (!getSetting('upg_users_v2') && !db.prepare('SELECT COUNT(*) n FROM users WHERE is_tl=1').get().n) {
  const { initialPasswordHash, TEAMS } = require('./db');
  const ins = db.prepare("INSERT OR IGNORE INTO users(username,name,role,team,extension,pass_hash,must_change,active,created_at,is_tl) VALUES(?,?,?,?,?,?,1,1,?,1)");
  const tls = (TEAMS || []).map((team, i) => { const tl = String(team).split(' ').slice(1).join(' ') || 'TL ' + (i + 1); return { team, tl, i, username: 'tl.' + tl.toLowerCase().replace(/[^a-z0-9]/g, '') }; });
  const pw = initialPasswordHash(tls.map(x => x.username));
  tls.forEach(({ team, tl, i, username }) => ins.run(username, tl + ' (TL)', 'agent', team, String(2101 + i), pw, Date.now()));
  const camps = db.prepare("SELECT id FROM campaigns WHERE type<>'inbound'").all(); const ca = db.prepare('INSERT OR IGNORE INTO campaign_agents(campaign_id,user_id) VALUES(?,?)');
  db.prepare('SELECT id FROM users WHERE is_tl=1').all().forEach(u => camps.forEach(c => ca.run(c.id, u.id)));
}
// ---- daily dump: import each agent's follow-ups for today from New-CRM every morning (needs CRM read access) ----
if (getSetting('crm_auto_import_time') == null) setSetting('crm_auto_import_time', '09:45');
function autoImport(crm) {
  setInterval(async () => {
    const at = getSetting('crm_auto_import_time'); if (!at || getSetting('crm_mode') === 'off' || !getSetting('crm_host')) return;
    const d = new Date(Date.now() + 19800000); const hm = d.toISOString().slice(11, 16), day = d.toISOString().slice(0, 10);
    if (hm < at || getSetting('crm_auto_import_day') === day) return;
    setSetting('crm_auto_import_day', day);
    const camp = db.prepare("SELECT id FROM campaigns WHERE name LIKE 'Daily Dump%' ORDER BY id LIMIT 1").get(); if (!camp) return;
    try { const r = await crm.importFollowups({ campaignId: camp.id, date: day }); audit(null, 'crm-auto-import', r); }
    catch (e) { audit(null, 'crm-auto-import-failed', e.message); console.error('[crm auto-import]', e.message); }
  }, 60000).unref();
}

// the daily dump is dialled predictively on each agent's own leads (owner only); switch older installs once
if (!getSetting('upg_dump_predictive')) { db.prepare("UPDATE campaigns SET type='predictive', max_ratio=MAX(max_ratio,2.5) WHERE name LIKE 'Daily Dump%' AND type='preview' AND ownership='strict'").run(); setSetting('upg_dump_predictive', '1'); }

// a third supervisor (3 supervisors in all); must set their own password at first sign-in
if (!getSetting('upg_users_v2') && !db.prepare("SELECT id FROM users WHERE username='sup3'").get()) { try { db.prepare("INSERT INTO users(username,name,role,team,extension,pass_hash,must_change,active,created_at) VALUES('sup3','Supervisor 3','supervisor','Floor',?,?,1,1,?)").run(db.prepare("SELECT id FROM users WHERE extension='1005'").get() ? null : '1005', require('./db').initialPasswordHash(['sup3']), Date.now()); } catch (e) { console.error('[upgrade] sup3:', e.message); } }

// ---- versions up to 1.8.6 created accounts with well-known default passwords (printed in the README);
// any account still using one must choose its own password at its next sign-in. Runs once.
if (!getSetting('upg_default_pw_check')) {
  const { checkPassword } = require('./db');
  const OLD = { admin: 'Admin@2026', supervisor: 'Super@2026', qa: 'Quality@2026', agent: 'Agent@2026' };
  const flag = db.prepare('UPDATE users SET must_change=1 WHERE id=?'); let n = 0;
  for (const u of db.prepare('SELECT id, role, is_tl, pass_hash FROM users WHERE must_change=0').all()) {
    const old = u.is_tl ? 'Leader@2026' : OLD[u.role];
    if (old && checkPassword(old, u.pass_hash)) { flag.run(u.id); n++; }
  }
  setSetting('upg_default_pw_check', '1');
  if (n) { audit(null, 'default-passwords-flagged', { accounts: n }); console.log(`  Security: ${n} accounts still used a default password and must set their own at next sign-in`); }
}

// ---- Module 1: manager role, reports_to tree, CRM sign-in ----
add('sessions', 'expires_at INTEGER'); add('sessions', 'ip TEXT'); add('sessions', 'user_agent TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS crm_tokens(user_id INTEGER PRIMARY KEY, access_enc TEXT, refresh_enc TEXT, expires_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS login_attempts(key TEXT PRIMARY KEY, n INTEGER, first_at INTEGER, locked_until INTEGER);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit(ts);
CREATE INDEX IF NOT EXISTS ix_audit_user ON audit(user_id, ts);`);

// SQLite cannot change a CHECK constraint, so the users table is rebuilt once. Team Leaders become managers, each agent
// reports to the manager of their team, and managers report to a supervisor only when that is certain (exactly one).
function usersV2() {
  const { DATA_DIR, seeded } = require('./db');
  if (!seeded) {   // a copy of the database as it was, outside the normal rotation; without it the upgrade stops
    const f = require('node:path').join(DATA_DIR, 'backups', `before-module1-${Date.now()}.db`);
    db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`); console.log('  Upgrade: database copied to ' + f);
  }
  const NEW = ['id', 'username', 'email', 'name', 'role', 'reports_to', 'team', 'is_tl', 'extension', 'crm_user_id', 'auth_source', 'pass_hash', 'must_change', 'active', 'wa_number', 'last_login_at', 'created_at', 'updated_at'];
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE users_new(
      id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','supervisor','manager','agent','qa')),
      reports_to INTEGER REFERENCES users(id), team TEXT, is_tl INTEGER DEFAULT 0, extension TEXT, crm_user_id INTEGER UNIQUE,
      auth_source TEXT NOT NULL DEFAULT 'crm' CHECK(auth_source IN ('crm','local')), pass_hash TEXT, must_change INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1, wa_number TEXT, last_login_at INTEGER, created_at INTEGER, updated_at INTEGER)`);
    const old = db.prepare('PRAGMA table_info(users)').all();
    for (const c of old) if (!NEW.includes(c.name)) db.exec(`ALTER TABLE users_new ADD COLUMN "${c.name}" ${c.type}`);   // columns this version does not know are kept
    const keep = old.map(c => c.name).filter(c => !['role', 'is_tl', 'crm_user_id', 'auth_source'].includes(c)).map(c => `"${c}"`).join(',');
    // two accounts with the same CRM user: the first keeps the link
    const dup = db.prepare('SELECT id, crm_user_id FROM users WHERE crm_user_id IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM users WHERE crm_user_id IS NOT NULL GROUP BY crm_user_id)').all();
    // everyone keeps signing in with the password they have until the admin links them to the CRM
    db.exec(`INSERT INTO users_new(${keep},role,is_tl,crm_user_id,auth_source)
      SELECT ${keep}, CASE WHEN role='agent' AND is_tl=1 THEN 'manager' ELSE role END, CASE WHEN role='agent' AND is_tl=1 THEN 1 ELSE 0 END,
        CASE WHEN id IN (SELECT MIN(id) FROM users WHERE crm_user_id IS NOT NULL GROUP BY crm_user_id) THEN crm_user_id END, 'local' FROM users`);
    db.exec('DROP TABLE users; ALTER TABLE users_new RENAME TO users; CREATE INDEX ix_users_reports ON users(reports_to); CREATE INDEX ix_users_role ON users(role, active)');
    db.exec("UPDATE users SET reports_to=(SELECT MIN(m.id) FROM users m WHERE m.role='manager' AND m.active=1 AND m.team=users.team) WHERE role='agent' AND team IS NOT NULL");
    const ids = role => db.prepare('SELECT id FROM users WHERE role=? AND active=1 ORDER BY id').all(role).map(r => r.id);
    const admins = ids('admin'), sups = ids('supervisor'), set = db.prepare('UPDATE users SET reports_to=? WHERE id=?');
    if (admins.length === 1) for (const id of [...sups, ...ids('qa')]) set.run(admins[0], id);
    if (sups.length === 1 || (seeded && sups.length)) ids('manager').forEach((id, i) => set.run(sups[i % sups.length], id));   // demo accounts are spread evenly
    const open = db.prepare("SELECT COUNT(*) n FROM users WHERE active=1 AND role<>'admin' AND reports_to IS NULL").get().n;
    setSetting('upg_users_v2', '1');
    audit(null, 'users-upgraded', { crmLinksDropped: dup, withoutManager: open });
    db.exec('COMMIT');
    if (open) console.log(`  Upgrade: ${open} users do not report to anyone yet. Until the admin sets "Reports to" on the Users page, no supervisor or manager sees them.`);
  } catch (e) { try { db.exec('ROLLBACK'); } catch (x) { /* not in a transaction */ } throw e; }
  finally { db.exec('PRAGMA foreign_keys=ON'); }
}
if (!getSetting('upg_users_v2')) usersV2();

// ---- Module 2: call trace, missed-call callbacks, calling sessions, CRM outbox, recording uploads ----
for (const c of ['result_detail TEXT', 'hangup_cause INTEGER', 'originate_mode TEXT', 'agent_ring_sec INTEGER', 'attempt_no INTEGER', 'callback_id INTEGER', 'session_id INTEGER', 'recording_s3_key TEXT', 'recording_state TEXT', 'crm_call_log_id INTEGER']) add('calls', c);
add('campaigns', "lead_order TEXT DEFAULT 'followup_due_first'"); add('campaigns', 'ring_next_sec INTEGER DEFAULT 20'); add('campaigns', 'max_queue_wait_sec INTEGER DEFAULT 120'); add('campaigns', 'inbound_owner_first INTEGER DEFAULT 1'); add('campaigns', 'callback_reassign_hours INTEGER DEFAULT 4');
db.exec(`
CREATE INDEX IF NOT EXISTS ix_calls_result ON calls(result, start);
CREATE INDEX IF NOT EXISTS ix_calls_dir ON calls(direction, start);
CREATE TABLE IF NOT EXISTS call_events(id INTEGER PRIMARY KEY, call_id TEXT NOT NULL, ts INTEGER NOT NULL, type TEXT NOT NULL, user_id INTEGER, port TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS ix_cev_call ON call_events(call_id, ts);
CREATE INDEX IF NOT EXISTS ix_cev_ts ON call_events(ts);
CREATE TABLE IF NOT EXISTS callbacks(id INTEGER PRIMARY KEY, phone TEXT NOT NULL, lead_id INTEGER, campaign_id INTEGER, owner_user_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','attempted','connected','closed')), first_missed_at INTEGER, last_missed_at INTEGER, missed_count INTEGER DEFAULT 1,
  attempts INTEGER DEFAULT 0, last_attempt_at INTEGER, due_at INTEGER, close_reason TEXT, closed_by INTEGER, closed_at INTEGER, source_call_id TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS ux_cb_open ON callbacks(phone) WHERE status IN ('pending','attempted');
CREATE INDEX IF NOT EXISTS ix_cb_owner ON callbacks(owner_user_id, status, due_at);
CREATE TABLE IF NOT EXISTS call_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, campaign_id INTEGER, filter TEXT, started_at INTEGER, ended_at INTEGER, end_reason TEXT,
  offered INTEGER DEFAULT 0, dialled INTEGER DEFAULT 0, skipped INTEGER DEFAULT 0, connected INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS crm_outbox(id INTEGER PRIMARY KEY, call_id TEXT UNIQUE, crm_lead_id INTEGER, author_user_id INTEGER, body TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','synced','failed','dry_run','blocked')),
  attempts INTEGER DEFAULT 0, next_try_at INTEGER DEFAULT 0, last_error TEXT, crm_call_log_id INTEGER, created_at INTEGER, synced_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_outbox_due ON crm_outbox(state, next_try_at);
CREATE TABLE IF NOT EXISTS recording_uploads(call_id TEXT PRIMARY KEY, state TEXT DEFAULT 'pending' CHECK(state IN ('pending','converting','uploading','verifying','done','failed')),
  attempts INTEGER DEFAULT 0, next_try_at INTEGER DEFAULT 0, bytes INTEGER, sha256 TEXT, s3_key TEXT, last_error TEXT, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_upl_due ON recording_uploads(state, next_try_at);
UPDATE call_sessions SET ended_at=started_at, end_reason='restart' WHERE ended_at IS NULL;`);
if (!getSetting('upg_calling')) {
  db.exec("UPDATE calls SET result='invalid_number' WHERE result='invalid'; UPDATE calls SET result='network_failure' WHERE result='congestion'; UPDATE calls SET hangup_by='patient' WHERE hangup_by='customer'");
  // Calls go out through the GSM gateway. Installs that never named a real operator trunk move to it, and dialling several
  // patients per agent stays off until the SIM operator has approved it (GSM page).
  if ((getSetting('sip_trunk') || 'trunk-provider') === 'trunk-provider') {
    const off = getSetting('gsm_predictive_ack') ? 0 : db.prepare("UPDATE campaigns SET type='progressive' WHERE type='predictive'").run().changes;
    const moved = db.prepare("UPDATE campaigns SET route='gsm' WHERE COALESCE(route,'trunk')='trunk'").run().changes;
    if (off || moved) audit(null, 'campaigns-upgraded', { predictiveOff: off, toGsm: moved });
  }
  db.exec("UPDATE campaigns SET preview_sec=15 WHERE type='progressive' AND COALESCE(preview_sec,0)=0");
  // the CRM is written through its API now, not its database: check the entries in "CRM Sync" first, then switch to Live
  if (getSetting('crm_mode') === 'live') { setSetting('crm_mode', 'dry_run'); audit(null, 'crm-mode-reset', 'live → dry_run'); console.log('  Upgrade: CRM writing is now in "Dry run". Check the CRM Sync page, then switch it to Live in Settings.'); }
  setSetting('upg_calling', '1');
}

// ---- Module 3: live status ----
// ---- Leads: notes and the history of changes (server/leads.js) ----
add('leads', 'notes TEXT'); add('leads', 'updated_at INTEGER');
add('leads', 'phone_masked TEXT');   // what the CRM shows (98781*****) for a lead called by its CRM id (server/crm-dial.js)
db.exec(`CREATE TABLE IF NOT EXISTS lead_history(id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, ts INTEGER NOT NULL, user_id INTEGER, field TEXT NOT NULL, old_value TEXT, new_value TEXT);
CREATE INDEX IF NOT EXISTS ix_lh_lead ON lead_history(lead_id, id);
CREATE INDEX IF NOT EXISTS ix_leads_crm ON leads(crm_lead_id);`);
add('agent_events', 'by_user_id INTEGER');   // who changed the state, when it was not the agent
db.exec(`CREATE INDEX IF NOT EXISTS ix_ev_start ON agent_events(start);
CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY, key TEXT, user_id INTEGER, name TEXT, severity TEXT, kind TEXT, message TEXT, ts INTEGER, ack_by INTEGER, ack_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_alerts_ts ON alerts(ts);`);
module.exports = { recover, autoImport };
