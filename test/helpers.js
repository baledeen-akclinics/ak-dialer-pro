// Test harness: every test file runs in its own process (node --test), so each gets a fresh, throw-away database.
// Require this file FIRST in a test, before anything from server/.
'use strict';
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'akd-test-'));
process.env.AKD_DATA = dir;
process.env.AKD_ENV_FILE = path.join(dir, 'no.env');          // never read the developer's own .env in tests
process.env.AKD_INITIAL_PASSWORD = 'Test-Initial-123';
for (const k of ['AKD_TELEPHONY_DRIVER', 'AKD_ARI_URL', 'AKD_ARI_USER', 'AKD_ARI_PASS', 'AKD_ARI_APP', 'AKD_CRM_API_BASE', 'AKD_SECRET_KEY']) delete process.env[k];
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* Windows may still hold the DB file */ } });

const dbm = require('../server/db');
require('../server/upgrade');
const { Engine, S } = require('../server/engine');
const { db, setSetting } = dbm;

// a telephony driver that places no calls and remembers what it was asked to do
class StubDriver {
  constructor() { this.name = 'stub'; this.originated = []; this.hungup = []; this.bridged = []; }
  attach(e) { this.e = e; }
  status() { return { driver: 'stub', connected: true }; }
  originate(o) { this.originated.push(o); }
  hangup(id, reason) { this.hungup.push({ id, reason }); }
  bridge(id, agent) { this.bridged.push({ id, agent: agent.id }); }
  hold() {}
}

let seq = 0;
const uniq = () => ++seq;

// an engine with every demo campaign paused, no simulated agents, and calling hours enforced
function makeEngine() {
  db.exec("UPDATE campaigns SET status='paused'");
  setSetting('sim_bots', '0');
  setSetting('ignore_window_in_sim', '0');
  // open all day, every day: a test must give the same result at any hour
  for (const [k, v] of Object.entries({ calling_days: '1,2,3,4,5,6,7', calling_start: '00:00', calling_end: '24:00', followup_min: '00:00', followup_max: '23:59' })) setSetting(k, v);
  const engine = new Engine(); const driver = new StubDriver(); engine.setDriver(driver);
  return { engine, driver };
}

function addAgent(engine, o = {}) {   // isTl: a manager (Team Leader)
  const n = uniq();
  const id = Number(db.prepare("INSERT INTO users(username,name,role,team,extension,auth_source,pass_hash,must_change,active,created_at,is_tl,reports_to) VALUES(?,?,?,?,?,'local','x',0,1,?,?,?)")
    .run('t.agent' + n, 'Test Agent ' + n, o.role || (o.isTl ? 'manager' : 'agent'), o.team || 'Test Team', String(9000 + n), Date.now(), o.isTl ? 1 : 0, o.reportsTo || null).lastInsertRowid);
  require('../server/scope').changed(); engine.loadAgents();
  return engine.agents.get(id);
}

function addCampaign(engine, o = {}) {
  const id = Number(db.prepare(`INSERT INTO campaigns(name,type,status,ownership,start_time,end_time,route,max_attempts,retry_minutes,preview_sec,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('Test campaign ' + uniq(), o.type || 'progressive', o.status || 'active', o.ownership || 'strict',
    o.start || '00:00', o.end || '24:00', o.route || 'trunk', o.maxAttempts || 4, o.retryMinutes || 120, o.previewSec || 0, Date.now()).lastInsertRowid);
  for (const a of o.agents || []) db.prepare('INSERT INTO campaign_agents(campaign_id,user_id) VALUES(?,?)').run(id, a.id);
  engine.loadCampaigns();
  return engine.camp.get(id).c;
}

function addLead(campaign, agent, o = {}) {
  const phone = o.phone || ('98' + String(10000000 + uniq() * 7919).slice(-8));
  const id = Number(db.prepare("INSERT INTO leads(campaign_id,name,phone,assigned_user_id,status,attempts,next_attempt_at,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(campaign ? campaign.id : null, o.name || 'Test Lead', phone, agent ? agent.id : null, o.status || 'new', o.attempts || 0, o.nextAttemptAt || 0, Date.now()).lastInsertRowid);
  return db.prepare('SELECT * FROM leads WHERE id=?').get(id);
}

// sign an agent in to a campaign with the browser open (the engine never dials for a closed browser)
function signIn(engine, agent, campaign) { engine.login(agent.id, { campaignId: campaign ? campaign.id : undefined }); agent.online = 1; return agent; }

// "HH:MM" a number of minutes from now, in the dialer's time zone
function hhmmFromNow(mins) {
  const { tzMinutes } = require('../server/engine');
  const m = ((tzMinutes() + mins) % 1440 + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

module.exports = { dir, db, dbm, Engine, S, StubDriver, makeEngine, addAgent, addCampaign, addLead, signIn, hhmmFromNow };
