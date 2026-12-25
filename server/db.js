// AK Dialer Pro — database layer (built-in node:sqlite, no external dependencies)
'use strict';
const { envSetting } = require('./config');   // loads .env before anything reads process.env
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const DATA_DIR = process.env.AKD_DATA || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'recordings'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'backups'), { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'akdialer.db');
const fresh = !fs.existsSync(DB_FILE);
const db = new DatabaseSync(DB_FILE);
// Tuned for SATA hard disks (e.g. Dell PowerEdge T40): WAL + large page cache keeps random reads off the disk
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA cache_size=-131072; PRAGMA temp_store=MEMORY; PRAGMA mmap_size=536870912; PRAGMA wal_autocheckpoint=2000; PRAGMA busy_timeout=5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','supervisor','qa','agent')),
  team TEXT, extension TEXT, crm_user_id INTEGER, pass_hash TEXT NOT NULL,
  must_change INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, created_at INTEGER, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS campaigns(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('predictive','progressive','preview','inbound')),
  status TEXT DEFAULT 'paused', ownership TEXT DEFAULT 'prefer', max_ratio REAL DEFAULT 2.5, target_abandon REAL DEFAULT 3,
  ring_timeout INTEGER DEFAULT 28, max_attempts INTEGER DEFAULT 4, retry_minutes INTEGER DEFAULT 120,
  start_time TEXT DEFAULT '10:00', end_time TEXT DEFAULT '19:30', caller_id TEXT DEFAULT '', wrapup_sec INTEGER DEFAULT 90,
  amd INTEGER DEFAULT 1, recording INTEGER DEFAULT 1, script TEXT DEFAULT '', inbound_did TEXT DEFAULT '',
  crm_sync INTEGER DEFAULT 1, created_at INTEGER);
CREATE TABLE IF NOT EXISTS campaign_agents(campaign_id INTEGER, user_id INTEGER, PRIMARY KEY(campaign_id,user_id));
CREATE TABLE IF NOT EXISTS leads(
  id INTEGER PRIMARY KEY, campaign_id INTEGER, crm_lead_id INTEGER, name TEXT, phone TEXT NOT NULL, city TEXT,
  procedure TEXT, source TEXT, grade INTEGER, assigned_user_id INTEGER, status TEXT DEFAULT 'new',
  attempts INTEGER DEFAULT 0, next_attempt_at INTEGER DEFAULT 0, last_result TEXT, last_comment TEXT,
  followup_at TEXT, priority INTEGER DEFAULT 5, callback_user_id INTEGER, created_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_leads_pick ON leads(campaign_id,status,next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_leads_owner ON leads(assigned_user_id,status);
CREATE TABLE IF NOT EXISTS dnc(phone TEXT PRIMARY KEY, reason TEXT, added_by INTEGER, added_at INTEGER);
CREATE TABLE IF NOT EXISTS calls(
  id TEXT PRIMARY KEY, campaign_id INTEGER, lead_id INTEGER, user_id INTEGER, direction TEXT, phone TEXT,
  start INTEGER, answer INTEGER, connect INTEGER, end INTEGER, wrap_end INTEGER,
  ring_sec INTEGER DEFAULT 0, talk_sec INTEGER DEFAULT 0, hold_sec INTEGER DEFAULT 0, acw_sec INTEGER DEFAULT 0, queue_sec INTEGER DEFAULT 0,
  result TEXT, status_id INTEGER, comment TEXT, followup TEXT, crm_state TEXT, recording TEXT, hangup_by TEXT, extra TEXT);
CREATE INDEX IF NOT EXISTS ix_calls_start ON calls(start);
CREATE INDEX IF NOT EXISTS ix_calls_user ON calls(user_id,start);
CREATE TABLE IF NOT EXISTS agent_events(id INTEGER PRIMARY KEY, user_id INTEGER, state TEXT, start INTEGER, end INTEGER, reason TEXT, call_id TEXT, campaign_id INTEGER);
CREATE INDEX IF NOT EXISTS ix_ev_user ON agent_events(user_id,start);
CREATE TABLE IF NOT EXISTS qa_reviews(id INTEGER PRIMARY KEY, call_id TEXT, agent_id INTEGER, reviewer_id INTEGER, scores TEXT, total REAL, fatal INTEGER DEFAULT 0, comments TEXT, created_at INTEGER, agent_ack INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS crm_log(id INTEGER PRIMARY KEY, call_id TEXT, ts INTEGER, mode TEXT, statements TEXT, status TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT, detail TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS crm_api_log(id INTEGER PRIMARY KEY, ts INTEGER, user_id INTEGER, method TEXT, path TEXT, status INTEGER, ms INTEGER, error TEXT);
CREATE INDEX IF NOT EXISTS ix_crmlog_ts ON crm_api_log(ts);
CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, to_user INTEGER, from_user INTEGER, text TEXT, ts INTEGER, read INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ix_calls_camp ON calls(campaign_id,start);
CREATE INDEX IF NOT EXISTS ix_calls_lead ON calls(lead_id);
CREATE INDEX IF NOT EXISTS ix_qa_agent ON qa_reviews(agent_id,created_at);
`);

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const a = crypto.scryptSync(pw, salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const DEFAULT_SETTINGS = {
  company: 'AK Clinics', timezone: 'Asia/Kolkata',
  telephony_driver: 'simulator',             // simulator | asterisk
  ari_url: 'http://127.0.0.1:8088', ari_user: 'akdialer', ari_pass: '', ari_app: 'akdialer', sip_trunk: 'trunk-provider', agent_endpoint_prefix: 'PJSIP/', dial_prefix: '0', recordings_dir: '/var/spool/asterisk/recording',
  sim_bots: '1',                             // simulated agents drive accounts nobody is logged into (demo / training)
  sim_inbound_per_min: '0.8', sim_answer_rate: '0.38', sim_machine_rate: '0.06',
  ignore_window_in_sim: '1',
  // server capacity profile (Settings → Server). Defaults suit a 4-core / 16 GB / SATA-HDD server such as the Dell PowerEdge T40
  server_profile: 'standard', max_lines_total: '80', report_cache_sec: '20',
  backup_dir: '', backup_keep: '28', recording_compress: '1', recording_retention_days: '180', maintenance_hour: '2',
  // sign-in (server/auth.js)
  auth_mode: 'crm_then_local',               // crm_then_local | local_only
  session_max_hours: '24', session_idle_min: '720', break_glass_users: 'admin', single_session_roles: 'agent,manager', cookie_secure: '0',
  crm_auto_provision: '1',                   // 1 = a CRM user with a mapped role is added on their first sign-in
  crm_role_map: JSON.stringify({ 'Telecaller': 'agent', 'Team Leader': 'manager', 'Floor Supervisor': 'supervisor', 'Quality': 'qa' }),
  crm_mode: 'dry_run',                       // off | dry_run | live
  crm_host: '', crm_port: '3306', crm_user: '', crm_pass: '', crm_db: 'intelli_akcrm_laravel',
  idle_threshold_min: '5', offline_logout_sec: '60',   // live status (server/live.js)
  // calling rules (server/engine.js)
  calling_days: '1,2,3,4,5,6',               // 1 = Monday … 7 = Sunday
  calling_start: '09:30', calling_end: '19:30', followup_min: '10:00', followup_max: '19:00', agent_leg_timeout_sec: '15',
  crm_log_unconnected: '1',                  // also send calls that were not answered to the CRM
  // recordings to Amazon S3 (server/recordings.js); keys only from the environment: AKD_AWS_ACCESS_KEY_ID, AKD_AWS_SECRET_ACCESS_KEY
  recording_upload: '0', s3_bucket: '', s3_region: 'ap-south-1', s3_prefix: 'recordings/', recording_presign_sec: '300',
  idle_alert: '90', acw_alert: '120', gap_alert: '180', break_overrun_grace: '60', safe_harbor_sec: '2',
  mask_numbers: '1', recording_notice: 'This call may be recorded for quality and training purposes.',
  breaks: JSON.stringify({ 'Tea break': 15, 'Lunch break': 30, 'Washroom break': 7, 'Meeting with TL': 20, 'Discussion with peer': 10, 'Assessment report': 20, 'Custom email': 10, 'Away (unapproved)': 0 }),
  qa_form: JSON.stringify([
    { k: 'greeting', n: 'Greeting & self-introduction', w: 10 },
    { k: 'disclosure', n: 'Recording disclosure & consent', w: 10, fatal: true },
    { k: 'need', n: 'Need analysis (problem, duration, history)', w: 15 },
    { k: 'knowledge', n: 'Procedure knowledge & accuracy', w: 15 },
    { k: 'objection', n: 'Objection handling (cost, pain, results)', w: 15 },
    { k: 'closing', n: 'Closing: appointment / photos / token', w: 15 },
    { k: 'crm', n: 'CRM accuracy (grade, comment, follow-up)', w: 10 },
    { k: 'etiquette', n: 'Tone, empathy, no over-promising', w: 10, fatal: true },
  ]),
};
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(k, v);
function getSetting(k) { const e = envSetting(k); if (e !== undefined) return e; const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : DEFAULT_SETTINGS[k]; }
function setSetting(k, v) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v)); }

// ---------- initial password for accounts the dialer creates itself ----------
// No password is written in the code. Accounts created on first start (and by upgrades) share one initial password:
// AKD_INITIAL_PASSWORD from the environment, or a random one written to <data>/initial-password.txt for the admin.
// Every such account must choose its own password at first sign-in.
const INITIAL_PW_FILE = path.join(DATA_DIR, 'initial-password.txt');
let _initial = null;
function initialPasswordHash(usernames) {
  if (!_initial) {
    const fromEnv = process.env.AKD_INITIAL_PASSWORD;
    if (fromEnv && fromEnv.length < 8) throw new Error('AKD_INITIAL_PASSWORD must have at least 8 characters');
    const pw = fromEnv || crypto.randomBytes(8).toString('hex');
    _initial = { hash: hashPassword(pw), fromEnv: !!fromEnv };
    if (!fromEnv) {
      fs.appendFileSync(INITIAL_PW_FILE, `Initial password: ${pw}\nThe accounts below must each set their own password at first sign-in. Delete this file once the admin has signed in.\n`, { mode: 0o600 });
      console.log('  New accounts were created. Their initial password is in ' + INITIAL_PW_FILE);
    }
  }
  if (!_initial.fromEnv && usernames && usernames.length) fs.appendFileSync(INITIAL_PW_FILE, `${new Date().toISOString()}  accounts: ${usernames.join(', ')}\n`);
  return _initial.hash;
}

// ---------- first-run seed ----------
const TEAMS = ['LDH-1 Manya', 'LDH-1 Sapna', 'LDH-2 Parminder', 'LDH-2 Hardeep', 'BLR Fateh', 'DEL Anita', 'DEL Muskan'];
function seed() {
  const now = Date.now();
  const pw = initialPasswordHash(['admin', 'sup1', 'sup2', 'qa1', 'qa2', 'agent01 … agent60']);
  const ins = db.prepare('INSERT INTO users(username,name,role,team,extension,pass_hash,must_change,created_at) VALUES(?,?,?,?,?,?,?,?)');
  ins.run('admin', 'System Administrator', 'admin', 'Management', '1000', pw, 1, now);
  ins.run('sup1', 'Supervisor 1', 'supervisor', 'Floor', '1001', pw, 1, now);
  ins.run('sup2', 'Supervisor 2', 'supervisor', 'Floor', '1002', pw, 1, now);
  ins.run('qa1', 'Quality Analyst 1', 'qa', 'Quality', '1003', pw, 1, now);
  ins.run('qa2', 'Quality Analyst 2', 'qa', 'Quality', '1004', pw, 1, now);
  const agentIds = [];
  for (let i = 1; i <= 60; i++) {   // 60 agent accounts (extensions 2001–2060), plus 7 Team Leaders created at upgrade
    const n = String(i).padStart(2, '0');
    const r = ins.run('agent' + n, 'Agent ' + n, 'agent', TEAMS[(i - 1) % 7], String(2000 + i), pw, 1, now);
    agentIds.push(Number(r.lastInsertRowid));
  }
  const camp = db.prepare(`INSERT INTO campaigns(name,type,status,ownership,max_ratio,target_abandon,ring_timeout,max_attempts,retry_minutes,start_time,end_time,caller_id,wrapup_sec,script,inbound_did,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const script1 = 'Namaste, main {agent} AK Clinics se baat kar rahi/raha hoon. {recording_notice}\n1. Confirm name and concern (hair fall / transplant / skin).\n2. Ask duration, family history, previous treatment.\n3. Request crown + frontal photos on WhatsApp.\n4. Offer consultation slot at the nearest clinic.\n5. Set grade, comment and follow-up before ending.';
  const c1 = Number(camp.run('Follow-ups Today', 'predictive', 'active', 'prefer', 2.5, 3, 28, 4, 120, '10:00', '19:30', '140XXXXXXX', 90, script1, '', now).lastInsertRowid);
  const c2 = Number(camp.run('Fresh Leads – Meta / WATI', 'predictive', 'active', 'prefer', 2.8, 3, 28, 6, 90, '10:00', '19:30', '140XXXXXXX', 90, script1, '', now).lastInsertRowid);
  const c3 = Number(camp.run('Inbound – Clinic Lines', 'inbound', 'active', 'pool', 1, 3, 20, 1, 0, '09:00', '21:00', '', 60, 'Thank the caller, capture concern, book consultation.', '0161XXXXXXX', now).lastInsertRowid);
  const c4 = Number(camp.run('Old Patient Recall', 'progressive', 'paused', 'strict', 1, 3, 28, 3, 1440, '11:00', '19:00', '1600XXXXXX', 90, 'Check on recovery, offer PRP / GFC follow-up sessions.', '', now).lastInsertRowid);
  const ca = db.prepare('INSERT INTO campaign_agents(campaign_id,user_id) VALUES(?,?)');
  agentIds.forEach((id, i) => { if (i < 12) ca.run(c1, id); else if (i < 24) ca.run(c2, id); else ca.run(c3, id); if (i >= 20 && i < 24) ca.run(c3, id); if (i < 6) ca.run(c4, id); });
  // demo leads (fictional names / numbers) assigned round-robin inside each campaign
  const FN = ['Rohit', 'Amit', 'Sandeep', 'Vikas', 'Neha', 'Priya', 'Gurdeep', 'Harpreet', 'Manish', 'Rahul', 'Karan', 'Sunil', 'Anjali', 'Jatin', 'Mohit', 'Ravi', 'Nitin', 'Sukhwinder', 'Arjun', 'Varun', 'Pooja', 'Simran', 'Deepak', 'Kunal'];
  const LN = ['Kumar', 'Singh', 'Sharma', 'Gupta', 'Bansal', 'Garg', 'Sood', 'Ahuja', 'Mittal', 'Grover', 'Bhatia', 'Jain', 'Arora', 'Sethi'];
  const CITY = ['Ludhiana', 'Delhi', 'Bangalore', 'Chandigarh', 'Jalandhar', 'Amritsar', 'Patiala', 'Mohali', 'Noida'];
  const PROC = ['Hair Transplant', 'Hair Transplant', 'Hair Related Procedures', 'Laser Hair Removal', 'Anti-ageing Treatments', 'Acne Treatment'];
  const SRC = ['WATI - Meta', 'WhatsApp-Leads', 'Inbound Call', 'LDH HT F', 'Bglr HT F', 'DLI HT F', '.com Website', 'KD F'];
  const insL = db.prepare('INSERT INTO leads(campaign_id,name,phone,city,procedure,source,grade,assigned_user_id,status,priority,created_at,followup_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  let x = 7;
  const rnd = () => { x = (x * 48271) % 2147483647; return x / 2147483647; };
  const pk = a => a[Math.floor(rnd() * a.length)];
  const owners = c => db.prepare('SELECT user_id FROM campaign_agents WHERE campaign_id=? ORDER BY user_id').all(c).map(r => r.user_id);
  for (const [c, n, grades] of [[c1, 1400, [3, 4, 5, 6, 8, 9]], [c2, 1800, [1, 1, 2, 3]], [c4, 300, [12, 12, 22]]]) {
    const o = owners(c);
    db.exec('BEGIN');
    for (let i = 0; i < n; i++) insL.run(c, pk(FN) + ' ' + pk(LN), '9' + String(Math.floor(100000000 + rnd() * 899999999)), pk(CITY), pk(PROC), pk(SRC), pk(grades), o[i % o.length], 'new', c === c1 ? 3 : 5, now, null);
    db.exec('COMMIT');
  }
}
const seeded = fresh || !db.prepare('SELECT COUNT(*) n FROM users').get().n;
if (seeded) seed();

function audit(userId, action, detail) { db.prepare('INSERT INTO audit(user_id,action,detail,ts) VALUES(?,?,?,?)').run(userId || null, action, typeof detail === 'string' ? detail : JSON.stringify(detail || {}), Date.now()); }

module.exports = { db, seeded, DATA_DIR, DB_FILE, hashPassword, checkPassword, initialPasswordHash, getSetting, setSetting, audit, TEAMS };
