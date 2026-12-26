// AK Dialer Pro — dialer engine: agent state machine, predictive pacer, ACD, call lifecycle
'use strict';
const EventEmitter = require('node:events');
const crypto = require('node:crypto');
const { db, getSetting, setSetting, audit } = require('./db');
const gsm = require('./gsm');
const { isCaller, can } = require('./scope');
const { trace } = require('./trace');
const callbacks = require('./callbacks');
const crmDial = require('./crm-dial');
const live = require('./live');
const causes = require('./telephony/causes');

const now = () => Date.now();
const S = { OFF: 'OFF', IDLE: 'IDLE', RING: 'RING', TALK: 'TALK', HOLD: 'HOLD', ACW: 'ACW', BREAK: 'BREAK' };
const LOST = [13, 14, 15, 16, 17, 20];   // built-in list, used until the CRM's lead statuses have been fetched
const crmApi = require('./crm-api');
const isLost = st => (crmApi.lostIds() || LOST).includes(st);
const q = {
  evClose: db.prepare('UPDATE agent_events SET end=? WHERE id=?'),
  evOpen: db.prepare('INSERT INTO agent_events(user_id,state,start,reason,call_id,campaign_id,by_user_id) VALUES(?,?,?,?,?,?,?)'),
  callIns: db.prepare('INSERT INTO calls(id,campaign_id,lead_id,user_id,direction,phone,start,result,extra) VALUES(?,?,?,?,?,?,?,?,?)'),
  leadById: db.prepare('SELECT * FROM leads WHERE id=?'),
  leadByPhone: db.prepare("SELECT * FROM leads WHERE substr(phone,-10)=substr(?,-10) ORDER BY id DESC LIMIT 1"),
  dncHas: db.prepare('SELECT 1 FROM dnc WHERE phone=substr(?,-10)'),
  campAgents: db.prepare('SELECT user_id FROM campaign_agents WHERE campaign_id=?'),
  agentCamps: db.prepare("SELECT c.* FROM campaigns c JOIN campaign_agents ca ON ca.campaign_id=c.id WHERE ca.user_id=? ORDER BY CASE c.type WHEN 'inbound' THEN 9 ELSE 0 END, c.id"),
};

let _min = { s: 0, v: 0 }, _day = { s: 0, v: 0 };   // read for every agent and campaign each second: worked out once a second
function tzMinutes() { // minutes since midnight in configured timezone
  const s = Math.floor(Date.now() / 1000); if (_min.s === s) return _min.v;
  const tz = getSetting('timezone') || 'Asia/Kolkata';
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  _min = { s, v: (+p.find(x => x.type === 'hour').value % 24) * 60 + (+p.find(x => x.type === 'minute').value) }; return _min.v;
}
const hm2min = s => { const [h, m] = String(s || '0:0').split(':').map(Number); return h * 60 + (m || 0); };
// calling days and hours: the global window, and inside it the campaign's own. The simulator may ignore them (training at night).
const ignoreWindow = () => getSetting('telephony_driver') === 'simulator' && getSetting('ignore_window_in_sim') === '1';
const weekday = () => { const s = Math.floor(Date.now() / 1000); if (_day.s !== s) _day = { s, v: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone: getSetting('timezone') || 'Asia/Kolkata', weekday: 'short' }).format(new Date())) + 1 }; return _day.v; };
function openNow(c) {
  if (ignoreWindow()) return true;
  if (!String(getSetting('calling_days') || '1,2,3,4,5,6').split(',').map(Number).includes(weekday())) return false;
  const m = tzMinutes(); if (m < hm2min(getSetting('calling_start') || '09:30') || m >= hm2min(getSetting('calling_end') || '19:30')) return false;
  return !c || (m >= hm2min(c.start_time) && m < hm2min(c.end_time));
}
const HOURS_MSG = () => `Calls can be placed between ${getSetting('calling_start')} and ${getSetting('calling_end')} on calling days`;
const noSim = () => Object.assign(new Error('All SIMs are busy or at their limits. Try again in a moment'), { code: 'NO_SIM' });
const portNo = ep => ep ? 'SIM ' + +String(ep).slice(-2) : '';
const ORDER = { followup_due_first: "(status='callback') DESC, followup_at IS NULL, followup_at, priority, attempts, id", priority: 'priority, followup_at IS NULL, followup_at, attempts, id', oldest_first: 'created_at, id' };
function localDateTime(ms) { // 'YYYY-MM-DD HH:MM:SS' in configured TZ (CRM datetime format)
  const tz = getSetting('timezone') || 'Asia/Kolkata';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
}

class Engine extends EventEmitter {
  constructor() {
    super();
    this.agents = new Map(); this.calls = new Map(); this.queue = []; this.camp = new Map(); this.alerts = live.recent(); this.driver = null; this.monitors = new Map();
    this.loadAgents(); this.loadCampaigns();
    // close any segments left open by a crash / restart
    db.prepare('UPDATE agent_events SET end=start WHERE end IS NULL').run();
    db.prepare("UPDATE leads SET status='retry' WHERE status='dialing'").run();
  }
  setDriver(d) { this.driver = d; d.attach(this); }
  drv(c) { return c && c.virtual ? NOOP : this.driver; }
  // record this call? follows the campaign's "Record calls" box (manual / international calls without a campaign are recorded)
  recOpts(c) { const k = c && c.campaignId && this.camp.get(+c.campaignId); return { record: !(k && k.c && +k.c.recording === 0) }; }
  // ---- preview mode: the next lead is shown to the agent before dialling ----
  releasePreview(a, toIdle) {
    if (!a || !a.preview) return; const p = a.preview; a.preview = null;
    db.prepare("UPDATE leads SET status=? WHERE id=? AND status='preview'").run(p.prev || 'retry', p.leadId);
    if (toIdle && a.state === S.RING && !a.callId) this.setState(a, S.IDLE);
  }
  offerPreview(a, c) {   // simulated agents; people get their leads through a calling session
    const l = this.pickLeads(c, 1, [a.id], c.ownership !== 'pool')[0] || (c.ownership === 'prefer' ? this.pickLeads(c, 1, [], false)[0] : null); if (!l) return false;
    return this.offer(a, l, c);
  }
  offer(a, l, c) {
    if (!db.prepare("UPDATE leads SET status='preview' WHERE id=? AND status=? AND status NOT IN ('preview','dialing','dnc')").run(l.id, l.status).changes) return false;   // taken by somebody else meanwhile
    a.preview = { leadId: l.id, campaignId: c.id, at: now(), prev: l.status, autoSec: +c.preview_sec || 0 }; this.count(a, 'offered');
    this.setState(a, S.RING, 'preview'); this.emit('change'); return true;
  }
  // countdown runs only while the agent is idle on the preview screen; it pauses while they read history,
  // type, or are away from the PC (so nobody is ever connected to an empty seat)
  previewAge(a, t = now()) { const p = a.preview; return (t - p.at - (p.heldMs || 0) - (p.holdStart ? t - p.holdStart : 0)) / 1000; }
  previewHold(userId, hold, why) {
    const a = this.agents.get(userId); if (!a || !a.preview) return; const p = a.preview, t = now();
    if (p.holdWhy === 'manual' && why !== 'manual') return;   // paused with the button: only the button resumes it
    if (hold && !p.holdStart) { p.holdStart = t; p.holdWhy = why || 'busy'; }
    else if (hold) p.holdWhy = why || p.holdWhy;
    else if (!hold && p.holdStart) { p.heldMs = (p.heldMs || 0) + (t - p.holdStart); p.holdStart = null; p.holdWhy = null; }
  }
  previewCall(userId) {
    const a = this.agents.get(userId); if (!a || !a.preview) throw new Error('No lead in preview');
    const p = a.preview, cs = this.camp.get(p.campaignId);
    if (gsm.routeOf(cs && cs.c) === 'gsm' && !gsm.pickPort({ userId: a.id })) throw noSim();   // the lead stays on the screen
    a.preview = null; db.prepare("UPDATE leads SET status=? WHERE id=? AND status='preview'").run(p.prev || 'retry', p.leadId);
    const lead = q.leadById.get(p.leadId); if (!lead) { this.setState(a, S.IDLE); throw new Error('Lead not found'); }
    let c = null; try { c = this.dialLead(lead, p.campaignId, a.id, 'preview'); } catch (e) { this.setState(a, S.IDLE); throw e; }
    if (!c) { this.setState(a, S.IDLE); throw new Error('Number is on the Do-Not-Call list'); }
    return c;
  }
  // ---- calling session: the agent's own list, one patient at a time. The next one comes only after the call and its wrap-up. ----
  startSession(userId, filter) {
    const a = this.agents.get(userId); if (!a || a.state !== S.IDLE || a.callId) throw new Error('Go Ready before starting a calling session');
    if (!a.extension) throw new Error('Your account has no softphone extension. Ask your admin');
    if (!openNow()) throw new Error(HOURS_MSG());
    if (a.session) this.endSession(a, 'restarted');
    const f = ['all', 'missed', 'due', 'fresh'].includes(filter) ? filter : 'all';
    const id = Number(db.prepare('INSERT INTO call_sessions(user_id,campaign_id,filter,started_at) VALUES(?,?,?,?)').run(a.id, a.campaignId, f, now()).lastInsertRowid);
    a.session = { id, filter: f, offered: 0, dialled: 0, skipped: 0, connected: 0 }; a.sessionEnd = null; a.failed = null; this.emit('change'); return a.session;
  }
  endSession(a, reason) {
    const s = a && a.session; if (!s) return; a.session = null; a.sessionEnd = { reason, at: now() };
    db.prepare('UPDATE call_sessions SET ended_at=?, end_reason=? WHERE id=?').run(now(), reason, s.id);
    if (a.preview) this.releasePreview(a, true); this.emit('change');
  }
  count(a, k) { if (!a || !a.session) return; a.session[k]++; db.prepare(`UPDATE call_sessions SET ${k}=${k}+1 WHERE id=?`).run(a.session.id); }   // k comes only from this file
  // Up next: missed calls to return, then follow-ups that are due, then new leads. The list on the agent's screen and the
  // session use this same query, so the session dials what the agent sees.
  upNext(a, filter = 'all', n = 60) {
    const active = [...this.camp.values()].filter(x => x.c.status === 'active' && openNow(x.c)).map(x => x.c.id).join(',') || '0', t = now(), out = [];
    const own = `FROM leads l WHERE (l.assigned_user_id=${+a.id} OR l.callback_user_id=${+a.id}) AND (l.callback_user_id IS NULL OR l.callback_user_id=${+a.id}) AND l.campaign_id IN (${active})`;
    const free = "AND l.status IN ('new','retry','callback') AND COALESCE(l.is_intl,0)=0 AND substr(l.phone,-10) NOT IN (SELECT phone FROM dnc)" + (this.canDialById() ? '' : " AND l.phone NOT LIKE '#%'");
    if (filter === 'all' || filter === 'missed') out.push(...db.prepare(`SELECT l.*, b.id callback_id, b.last_missed_at missed_at, b.missed_count FROM callbacks b JOIN leads l ON l.id=b.lead_id WHERE b.owner_user_id=? AND b.status IN ('pending','attempted') AND COALESCE(b.last_attempt_at,0)<? ${free.replace("'callback')", "'callback','inbound','closed','max_attempts')")} ORDER BY b.last_missed_at LIMIT ?`).all(a.id, t - 20 * 60000, n));
    const cs = this.camp.get(a.campaignId), order = ORDER[cs && cs.c.lead_order] || ORDER.followup_due_first, tomorrow = localDateTime(t + 86400000).slice(0, 10);
    const notMissed = ` AND NOT EXISTS (SELECT 1 FROM callbacks b WHERE b.lead_id=l.id AND b.owner_user_id=${+a.id} AND b.status IN ('pending','attempted'))`;   // those are in the missed-calls list
    const w = { due: ' AND l.followup_at IS NOT NULL' + notMissed, fresh: ' AND l.followup_at IS NULL' + notMissed, all: '' }[filter];
    if (w !== undefined) { const seen = new Set(out.map(l => l.id)); out.push(...db.prepare(`SELECT l.* ${own} ${free}${w} AND l.next_attempt_at<=? AND (l.followup_at IS NULL OR l.followup_at<?) ORDER BY ${order} LIMIT ?`).all(t, tomorrow, n).filter(l => !seen.has(l.id))); }
    return out.slice(0, n);
  }
  nextLead(a) {
    const f = a.session.filter, l = this.upNext(a, f, 1)[0]; if (l) return l;
    const cs = this.camp.get(a.campaignId); if (!cs || !['all', 'fresh'].includes(f) || cs.c.ownership === 'strict' || cs.c.status !== 'active' || cs.c.type === 'inbound' || !openNow(cs.c)) return null;
    return this.pickLeads(cs.c, 1, [], false)[0] || null;   // own list finished: leads shared by the campaign
  }
  sessionTick(a, t) {
    if (a.preview) {
      if (!openNow()) return this.endSession(a, 'hours');
      const p = a.preview; if (!(p.autoSec > 0) || p.holdStart || this.previewAge(a, t) < p.autoSec) return;
      try { this.previewCall(a.id); } catch (e) { if (e.code === 'NO_SIM') p.at += 5000; }   // no free SIM: the countdown gets 5 more seconds
      return;
    }
    if (a.state !== S.IDLE || a.callId || !(a.online > 0) || (a.failed && t - a.failed.at < 10000)) return;   // 10 s to read why the last call failed
    a.failed = null; if (!openNow()) return this.endSession(a, 'hours');
    const l = this.nextLead(a); if (!l) return this.endSession(a, 'empty');
    const cs = this.camp.get(l.campaign_id) || this.camp.get(a.campaignId); if (!cs) return this.endSession(a, 'empty');
    if (cs.c.type === 'progressive' && !(+cs.c.preview_sec > 0)) { this.dialLead(l, cs.c.id, a.id, 'progressive'); return; }
    if (this.offer(a, l, cs.c)) { this.setState(a, S.RING, 'preview'); this.emit('change'); }
  }
  // "Next patient" / "Back to list" after a call that did not connect
  next(userId) { const a = this.agents.get(userId); if (a) { a.failed = null; this.emit('change'); } }
  // agent's browser closed: close an unfinished wrap-up (marked CRM missing) and log out
  autoLogout(a) {
    if (a.preview) this.releasePreview(a, true);
    const c = a.callId ? this.calls.get(a.callId) : null;
    if (c && c.state === 'acw') {
      db.prepare('UPDATE calls SET wrap_end=?, acw_sec=?, result=? WHERE id=?').run(now(), Math.round((now() - c.end) / 1000), 'connected', c.id);
      this.emit('disposed', { call: c, res: null, agent: a }); a.callId = null; this.calls.delete(c.id);
    }
    this.endSession(a, 'offline');
    if (!a.callId && a.state !== S.OFF) this.setState(a, S.OFF);
  }
  previewSkip(userId, reason) {
    const a = this.agents.get(userId); if (!a || !a.preview) throw new Error('No lead in preview');
    const p = a.preview; a.preview = null; const t = now(); this.count(a, 'skipped');
    const map = { later: ["retry", t + 60 * 60000], wrong: ['invalid', 0], dnc: ['dnc', 0], handled: ['closed', 0] };
    const [st, next] = map[reason] || ['retry', t + 30 * 60000];
    db.prepare('UPDATE leads SET status=?, next_attempt_at=?, last_result=? WHERE id=?').run(st, next, 'skipped: ' + (reason || 'skip'), p.leadId);
    if (reason === 'dnc') { const l = q.leadById.get(p.leadId); if (l) db.prepare('INSERT OR IGNORE INTO dnc(phone,reason,added_by,added_at) VALUES(?,?,?,?)').run(String(l.phone).slice(-10), 'Skipped in preview – patient asked', userId, t); }
    audit(userId, 'preview-skip', { lead: p.leadId, reason });
    this.setState(a, S.IDLE);
  }
  // WhatsApp call from the agent's own WhatsApp (Desktop app on the PC): timed in the dialer like any call,
  // with screen pop, CRM form and write-back. The audio runs on WhatsApp, so there is no recording.
  whatsappCall(userId, leadId) {
    const a = this.agents.get(userId); if (a && a.preview) this.releasePreview(a, true);
    if (!a || ![S.IDLE, S.BREAK].includes(a.state)) throw new Error('Go Ready (or be on break) before starting a WhatsApp call');
    const lead = q.leadById.get(+leadId); if (!lead) throw new Error('Lead not found');
    if (crmDial.idOf(lead.phone)) throw new Error('The CRM hides this number, so WhatsApp cannot be used');
    if (crmDial.onDnc(lead)) throw new Error('Number is on the Do-Not-Call list');
    const c = this.newCall({ dir: 'out', campaignId: lead.campaign_id || a.campaignId, lead, phone: lead.phone, reservedFor: a.id, mode: 'whatsapp', virtual: true });
    db.prepare("UPDATE leads SET attempts=attempts+1 WHERE id=?").run(lead.id);
    a.callId = c.id; c.userId = a.id; c.state = 'ringing'; this.setState(a, S.RING, 'whatsapp', c.id);
    db.prepare('UPDATE calls SET user_id=?, result=? WHERE id=?').run(a.id, 'ringing', c.id);
    this.emit('change'); return c;
  }
  whatsappAnswered(userId) {
    const a = this.agents.get(userId); const c = a && this.calls.get(a.callId); if (!c || !c.virtual || c.state !== 'ringing') throw new Error('No WhatsApp call ringing');
    c.answer = now(); c.ringSec = Math.round((c.answer - c.start) / 1000); this.connect(c, a);
  }
  whatsappNoAnswer(userId, result) {
    const a = this.agents.get(userId); const c = a && this.calls.get(a.callId); if (!c || !c.virtual || !['ringing', 'dialing'].includes(c.state)) throw new Error('No WhatsApp call ringing');
    this.finishUnconnected(c, ['no_answer', 'busy', 'not_on_whatsapp'].includes(result) ? result : 'no_answer');
  }
  loadAgents() {
    const active = db.prepare('SELECT * FROM users WHERE active=1').all(); const ids = new Set(active.map(u => u.id));
    for (const a of [...this.agents.values()]) if (!ids.has(a.id) && !a.callId) { if (a.state !== S.OFF) this.setState(a, S.OFF); this.agents.delete(a.id); }   // disabled accounts leave the floor
    for (const u of active) {
      const prev = this.agents.get(u.id);
      this.agents.set(u.id, Object.assign(prev || { state: S.OFF, since: now(), evId: null, callId: null, online: 0, bot: false, campaignId: null, lastCallEnd: null, pauseAfterCall: null, profile: botProfile(u.id) },
        { id: u.id, name: u.name, username: u.username, role: u.role, team: u.team, extension: u.extension, crmUserId: u.crm_user_id }));
    }
  }
  loadCampaigns() {
    for (const c of db.prepare('SELECT * FROM campaigns').all()) {
      const prev = this.camp.get(c.id) || { k: 0.8, attempts: [], answered: [], ahtSamples: [], dialedToday: 0 };
      prev.c = c; prev.agentIds = new Set(q.campAgents.all(c.id).map(r => r.user_id)); this.camp.set(c.id, prev);
    }
    for (const id of [...this.camp.keys()]) if (!db.prepare('SELECT 1 FROM campaigns WHERE id=?').get(id)) this.camp.delete(id);
  }
  // ---------------- agent state ----------------
  setState(a, st, reason, callId) {
    const t = now();
    if (st === S.IDLE) a.screen = (a.bot && Math.random() < (a.profile.nonwork || 0)) ? 'non-work' : (a.screenReport || 'crm');
    if (a.evId) q.evClose.run(t, a.evId);
    a.evId = st === S.OFF ? null : Number(q.evOpen.run(a.id, st, t, st === S.IDLE && a.screen === 'non-work' ? 'non-work' : (reason || null), callId || null, a.campaignId || null, this.by || null).lastInsertRowid);
    const was = a.state, wasReason = a.reason;
    a.state = st; if (reason !== 'idle') a.lastActivity = t; a.since = t; a.reason = reason || null;
    if (st !== S.BREAK) a.crmBreak = null;
    this.emit('change');
    const newBreak = st === S.BREAK && (was !== S.BREAK || wasReason !== a.reason);
    if (was === S.BREAK && (st !== S.BREAK || newBreak)) this.emit('breakEnd', a);   // the CRM is told (crm-breaks.js), end before the next start
    if (was === S.OFF && st !== S.OFF) this.emit('seatOn', a);
    if (was !== st) this.emit('agentState', a);   // the CRM's live agents board (crm-status.js)   // signed in: is a CRM break still open? (crm-breaks.js)
    if (newBreak) this.emit('breakStart', a);
  }
  // a manager changed an agent's state: the time line keeps who
  forced(byUser, fn) { this.by = byUser; try { return fn(); } finally { this.by = null; } }
  // anything the agent does in the dialer; ends "Idle"
  activity(userId) { const a = this.agents.get(userId); if (!a) return; a.lastActivity = now(); if (a.state === S.IDLE && a.reason === 'idle') this.setState(a, S.IDLE, null); }
  agentCampaigns(a) { return q.agentCamps.all(a.id); }
  login(userId, opts = {}) {
    const a = this.agents.get(userId); if (!a) throw new Error('unknown user');
    if (a.state !== S.OFF) return a;
    const camps = this.agentCampaigns(a).filter(c => c.status === 'active');
    a.campaignId = opts.campaignId || (camps.find(c => c.type !== 'inbound') || camps[0] || {}).id || null;
    this.setState(a, S.IDLE, null);
    audit(userId, 'login', { campaign: a.campaignId, bot: !!a.bot });
    return a;
  }
  logout(userId, by) {
    const a = this.agents.get(userId); if (!a || a.state === S.OFF) return;
    if (a.preview) this.releasePreview(a, true);
    if (a.callId) throw new Error('Finish the current call first');
    this.endSession(a, 'logout'); a.failed = null;
    this.setState(a, S.OFF); audit(by || userId, 'logout', { user: userId });
  }
  ready(userId) {
    const a = this.agents.get(userId); if (!a) return;
    if ([S.BREAK].includes(a.state) || (a.state === S.ACW && !a.callId)) this.setState(a, S.IDLE);
    a.pauseAfterCall = null;
  }
  pause(userId, reason) {
    const a = this.agents.get(userId); if (!a || a.state === S.OFF) return;
    if (a.preview) this.releasePreview(a, true);
    if (a.state === S.IDLE) { this.endSession(a, 'break'); a.failed = null; this.setState(a, S.BREAK, reason || 'Break'); }
    else a.pauseAfterCall = reason || 'Break';
  }
  switchCampaign(userId, campaignId) {
    const a = this.agents.get(userId); if (!a) return;
    if (!this.camp.get(+campaignId) || !this.camp.get(+campaignId).agentIds.has(userId)) throw new Error('Not assigned to this campaign');
    if (a.preview) this.releasePreview(a, true);
    a.campaignId = +campaignId; if (a.evId && a.state === S.IDLE) this.setState(a, S.IDLE);
  }
  // ---------------- calls ----------------
  newCall(o) {
    const id = 'C' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    const c = Object.assign({ id, state: 'dialing', start: now(), answer: null, connect: null, end: null, holdSec: 0, holdStart: null, ringSec: 0, userId: null, reservedFor: null, lead: null }, o);
    this.calls.set(id, c);
    q.callIns.run(id, c.campaignId || null, c.lead ? c.lead.id : null, c.reservedFor || null, c.dir, c.phone, c.start, 'dialing', JSON.stringify({ mode: c.mode }));
    const a = c.reservedFor ? this.agents.get(c.reservedFor) : null;
    trace(id, 'created', c.dir === 'in' ? 'Incoming call' : { manual: 'Agent clicked Call', intl: 'International call', preview: a && a.session ? 'Calling session' : 'Agent clicked Call', progressive: 'Calling session', predictive: 'Dialled for the next free agent', whatsapp: 'WhatsApp call' }[c.mode], { userId: c.reservedFor });
    if (c.dir === 'out') {
      if (!c.virtual) c.callbackId = callbacks.attempt(c.phone);
      if (a && !c.virtual) this.count(a, 'dialled'); if (a) a.failed = null;
      db.prepare('UPDATE calls SET attempt_no=?, callback_id=?, session_id=? WHERE id=?').run(c.lead ? (c.lead.attempts || 0) + 1 : 1, c.callbackId || null, a && a.session ? a.session.id : null, id);
    }
    return c;
  }
  originate(c) {
    const cmp = c.campaignId ? this.camp.get(c.campaignId).c : null;
    const a = c.reservedFor && c.mode !== 'predictive' ? this.agents.get(c.reservedFor) : null, agentFirst = !!(a && this.driver.originateAgentFirst);
    c.leg = agentFirst ? 'agent' : 'patient'; db.prepare('UPDATE calls SET originate_mode=? WHERE id=?').run(agentFirst ? 'agent_first' : 'customer_first', c.id);
    if (c.port) trace(c.id, 'port_selected', portNo(c.port), { port: c.port });
    trace(c.id, agentFirst ? 'agent_leg_ringing' : 'customer_dialing', agentFirst ? a.name : portNo(c.port), { userId: a && a.id });
    const o = { intl: !!c.intl, callId: c.id, phone: c.phone, callerId: c.port ? '' : (cmp ? cmp.caller_id : ''), timeout: cmp ? cmp.ring_timeout : 30, amd: cmp ? !!cmp.amd : false, campaignId: c.campaignId, endpoint: c.port || null, crmLeadId: crmDial.idOf(c.phone), userId: c.reservedFor };
    if (agentFirst) this.driver.originateAgentFirst(o, a); else this.driver.originate(o);
    if (cmp) this.camp.get(c.campaignId).dialedToday++;
  }
  // a CRM patient without a number: the simulator needs none, a real line gets it from the CRM (crm-dial.js)
  canDialById() { return this.driver.name !== 'asterisk' || crmDial.ready(); }
  // may this patient be dialled at all? One call per patient at a time, and only with a real number or a CRM id.
  assertFree(lead) {
    if (crmDial.idOf(lead.phone)) { if (!this.canDialById()) throw new Error(crmDial.NOT_READY); }
    else if (!/^\+?\d{8,15}$/.test(String(lead.phone || '').replace(/[\s-]/g, ''))) throw new Error('The CRM hides this number, so it cannot be dialled');
    const p = String(lead.phone).slice(-10);
    if (lead.status === 'dialing' || [...this.calls.values()].some(c => !['acw', 'done'].includes(c.state) && ((c.lead && (c.lead.id === lead.id || (lead.crm_lead_id && c.lead.crm_lead_id === lead.crm_lead_id))) || String(c.phone).slice(-10) === p))) throw new Error('A call with this patient is already in progress');
    if (lead.status === 'preview') throw new Error('Another agent has this patient open right now');
  }
  dialLead(lead, campaignId, reservedFor, mode, ownerFor) {
    try { this.assertFree(lead); } catch (e) { if (['manual', 'preview'].includes(mode)) throw e; return null; }
    if (crmDial.idOf(lead.phone) && !reservedFor) return null;   // by id only for the person who called, never dialled ahead
    if (crmDial.onDnc(lead)) { db.prepare("UPDATE leads SET status='dnc' WHERE id=?").run(lead.id); return null; }
    // route: operator trunk, GSM gateway ports, or GSM first with the trunk as overflow
    const cmp = campaignId && this.camp.get(campaignId) ? this.camp.get(campaignId).c : null; const route = gsm.routeOf(cmp);
    let port = null;
    if (route === 'gsm' || route === 'gsm_then_trunk') { const last = db.prepare("SELECT port, result FROM calls WHERE lead_id=? AND direction='out' ORDER BY start DESC LIMIT 1").get(lead.id); port = gsm.pickPort({ avoid: last && last.result === 'network_failure' ? last.port : null, userId: reservedFor || ownerFor || lead.callback_user_id || lead.assigned_user_id || null }); if (!port && route === 'gsm') { if (['manual', 'preview'].includes(mode)) throw noSim(); return null; } }
    db.prepare("UPDATE leads SET status='dialing', attempts=attempts+1 WHERE id=?").run(lead.id);
    const c = this.newCall({ dir: 'out', campaignId, lead, phone: lead.phone, reservedFor: reservedFor || null, mode, port: port ? port.endpoint : null, ownerFor: ownerFor || null });
    if (port) { gsm.take(port.endpoint, c.id); db.prepare('UPDATE calls SET port=? WHERE id=?').run(port.endpoint, c.id); }
    if (reservedFor) { const a = this.agents.get(reservedFor); a.callId = c.id; c.userId = a.id; this.setState(a, S.RING, mode, c.id); }
    this.originate(c);
    return c;
  }
  manualDial(userId, { leadId, phone }) {
    const a = this.agents.get(userId); if (a && a.preview) this.releasePreview(a, true);
    if (!a || a.state !== S.IDLE) throw new Error('You must be Ready (idle) to dial');
    if (!a.extension) throw new Error('Your account has no softphone extension. Ask your admin');
    if (!openNow()) throw new Error(HOURS_MSG());
    let lead = leadId ? q.leadById.get(+leadId) : null;
    if (!lead && phone) {
      const p = String(phone).replace(/\D/g, '').slice(-10); if (p.length !== 10) throw new Error('Enter a 10-digit number');
      if (q.dncHas.get(p)) throw new Error('Number is on the Do-Not-Call list');
      lead = q.leadByPhone.get(p);
      if (!lead) { const r = db.prepare("INSERT INTO leads(campaign_id,name,phone,source,grade,assigned_user_id,status,created_at) VALUES(?,?,?,?,?,?,?,?)").run(a.campaignId, 'New contact', p, 'Manual dial', 1, a.id, 'new', now()); lead = q.leadById.get(Number(r.lastInsertRowid)); }
    }
    if (!lead) throw new Error('Lead not found'); if (lead.is_intl) throw new Error('This is an international number. Use the international call box');
    if (crmDial.onDnc(lead)) throw new Error('Number is on the Do-Not-Call list');
    return this.dialLead(lead, lead.campaign_id || a.campaignId, a.id, 'manual');
  }
  // ---- international call: Team Leaders only, only through SIMs marked "international" ----
  intlDial(userId, { number, leadId }) {
    const a = this.agents.get(userId); if (a && a.preview) this.releasePreview(a, true);
    const u = db.prepare('SELECT role, extension FROM users WHERE id=?').get(userId);
    if (!can(u, 'call.intl') || !u.extension) throw new Error('International calling is only for Team Leaders');
    if (!a || a.state !== S.IDLE) throw new Error('Be Ready (idle) to dial');
    let lead = leadId ? q.leadById.get(+leadId) : null; let num = lead ? String(lead.phone) : String(number || ''); if (crmDial.idOf(num)) throw new Error('International calls need the full number');
    num = num.replace(/[^\d+]/g, '').replace(/^\+/, '').replace(/^00/, '');
    if (!/^\d{8,15}$/.test(num)) throw new Error('Enter the full number with country code, e.g. +971 50 123 4567');
    if (num.startsWith('91') && num.length === 12) throw new Error('This is an Indian number — use the normal Dial box');
    const tooLong = crmApi.intlProblem(num); if (tooLong) throw new Error(tooLong);   // the CRM's phone length for that country
    if (q.dncHas.get(num.slice(-10))) throw new Error('Number is on the Do-Not-Call list');
    const cap = +getSetting('intl_daily_cap') || 30; const t0 = (() => { const tz = 5.5 * 3600000; const d = new Date(now() + tz); d.setUTCHours(0, 0, 0, 0); return d.getTime() - tz; })();
    const used = db.prepare("SELECT COUNT(*) n FROM calls WHERE user_id=? AND start>=? AND extra LIKE '%\"mode\":\"intl\"%'").get(userId, t0).n;
    if (used >= cap) throw new Error(`Daily international limit reached (${cap}) — ask the admin`);
    if ([...this.calls.values()].some(c => c.phone === num && !['acw', 'done'].includes(c.state))) throw new Error('A call with this patient is already in progress');
    const port = gsm.pickPort({ intl: true }); if (!port) throw new Error('No international SIM free right now (both busy, at their limit, or not set up on the GSM page)');
    if (!lead) { lead = db.prepare('SELECT * FROM leads WHERE phone=? AND is_intl=1 ORDER BY id DESC LIMIT 1').get(num); }
    if (!lead) { const r = db.prepare("INSERT INTO leads(campaign_id,name,phone,source,grade,assigned_user_id,status,created_at,is_intl) VALUES(?,?,?,?,?,?,?,?,1)").run(a.campaignId, 'International contact', num, 'International (TL dial)', 1, a.id, 'new', now()); lead = q.leadById.get(Number(r.lastInsertRowid)); }
    db.prepare("UPDATE leads SET status='dialing', attempts=attempts+1 WHERE id=?").run(lead.id);
    const c = this.newCall({ dir: 'out', campaignId: lead.campaign_id || a.campaignId, lead, phone: num, reservedFor: a.id, mode: 'intl', port: port.endpoint, intl: true });
    gsm.take(port.endpoint, c.id); db.prepare('UPDATE calls SET port=? WHERE id=?').run(port.endpoint, c.id);
    a.callId = c.id; c.userId = a.id; this.setState(a, S.RING, 'international', c.id);
    audit(userId, 'intl-dial', { lead: lead.id, port: port.endpoint });
    this.originate(c); return c;
  }
  // ---- driver callbacks ----
  // agent-first: the agent's softphone answered (now the patient is dialled) or did not
  onAgentLeg(id, ok) {
    const c = this.calls.get(id); if (!c || c.end || c.leg !== 'agent') return; const a = this.agents.get(c.reservedFor);
    if (ok) {
      c.leg = 'patient'; c.patientAt = now(); db.prepare('UPDATE calls SET agent_ring_sec=? WHERE id=?').run(Math.round((c.patientAt - c.start) / 1000), id);
      trace(id, 'agent_leg_answered', a && a.name, { userId: c.reservedFor }); trace(id, 'customer_dialing', portNo(c.port), { port: c.port }); this.emit('change'); return;
    }
    // the patient's phone never rang: not an attempt, and the lead is free again at once
    trace(id, 'agent_leg_failed', 'MicroSIP is closed or not registered', { userId: c.reservedFor });
    if (c.callbackId) callbacks.unattempt(c.callbackId);
    this.finishUnconnected(c, 'cancelled', { detail: 'agent_no_answer', by: 'system', uncounted: true });
    if (a) { a.failed = Object.assign(a.failed || {}, { callId: id, leadId: c.lead && c.lead.id, result: 'agent_no_answer', at: now() }); this.endSession(a, 'softphone'); }
  }
  // called by CRM id, but there is no number to dial (why: crm_no_number or crm_dnc): the patient's phone never rang
  onNoNumber(id, why) {
    const c = this.calls.get(id); if (!c || c.end) return; const a = this.agents.get(c.reservedFor);
    this.finishUnconnected(c, 'cancelled', { detail: why, by: 'system', uncounted: true });
    if (why === 'crm_dnc' && c.lead) db.prepare("UPDATE leads SET status='dnc' WHERE id=?").run(c.lead.id);
    if (a) { a.failed = { callId: id, leadId: c.lead && c.lead.id, result: why, at: now() }; this.endSession(a, 'crm'); }
  }
  onRinging(id) { const c = this.calls.get(id); if (c && c.state === 'dialing') { c.state = 'ringing'; c.leg = 'patient'; trace(id, 'customer_ringing'); this.emit('change'); } }
  onAnswered(id, info = {}) {
    const c = this.calls.get(id); if (!c || c.end) return;
    const t = now(); c.answer = t; c.ringSec = Math.round((t - (c.patientAt || c.start)) / 1000);
    trace(id, info.machine ? 'amd_result' : 'customer_answered', info.machine ? 'Answering machine' : '');
    const cs = c.campaignId ? this.camp.get(c.campaignId) : null;
    if (cs && c.dir === 'out') { cs.attempts.push(info.machine ? 0 : 1); if (cs.attempts.length > 300) cs.attempts.shift(); }
    if (info.machine) { this.finishUnconnected(c, 'machine'); this.driver.hangup(id, 'machine'); return; }
    if (c.reservedFor) { this.connect(c, this.agents.get(c.reservedFor)); return; }
    const a = this.pickAgentFor(c);
    if (a) this.connect(c, a); else { c.state = 'queued'; c.queuedAt = t; this.queue.push(c.id); trace(id, 'queued'); this.emit('change'); }
  }
  onFailed(id, reason, info = {}) {   // info: { detail, cause, by } from the network
    const c = this.calls.get(id); if (!c || c.end) return;
    if (c.dir === 'out' && c.campaignId) { const cs = this.camp.get(c.campaignId); cs.attempts.push(0); if (cs.attempts.length > 300) cs.attempts.shift(); }
    this.finishUnconnected(c, reason || 'no_answer', info);
  }
  onRemoteHangup(id, info = {}) {
    const c = this.calls.get(id); if (!c || c.end) return;
    if (c.state === 'queued' || c.state === 'ivr') { this.abandon(c, 'abandoned'); return; }
    if (c.state === 'agent_ring') { this.queueRemove(c); const a = this.agents.get(c.userId); if (a) { a.callId = null; this.setState(a, S.IDLE); } this.abandon(c, 'abandoned'); return; }
    if (['talk', 'hold'].includes(c.state)) { c.hangupBy = causes.networkCut(info.cause) ? 'system' : 'patient'; c.cause = info.cause || null; this.endTalk(c); return; }
    if (['dialing', 'ringing'].includes(c.state)) this.finishUnconnected(c, 'no_answer', info);
  }
  // which inbound campaign (source) a call belongs to: 1) the SIM it arrived on (GSM page → "Inbound source"),
  // 2) the number dialled (campaign "Inbound numbers", several allowed, comma-separated), 3) any GSM inbound campaign, 4) the first one
  inboundCampaign(did) {
    const camps = [...this.camp.values()].filter(x => x.c.type === 'inbound' && x.c.status === 'active');
    if (did && /^gsm\d+-p\d+$/.test(did)) { const p = db.prepare('SELECT inbound_campaign_id cid FROM gsm_ports WHERE endpoint=?').get(did); const m = p && p.cid ? camps.find(x => x.c.id === p.cid) : null; if (m) return m; }
    const norm = v => String(v || '').replace(/[^\dA-Za-z-]/g, ''); const same = (a, b) => a === b || (/^\d{10,}$/.test(a) && /^\d{10,}$/.test(b) && a.slice(-10) === b.slice(-10));   // +91 / 0 prefixes ignored
    if (did) { const d = norm(did); const m = camps.find(x => String(x.c.inbound_did || '').split(/[,\s]+/).map(norm).filter(Boolean).some(n => same(n, d))); if (m) return m; }
    return (did && /^gsm/.test(did) ? camps.find(x => gsm.routeOf(x.c) !== 'trunk') : null) || camps[0];
  }
  onInbound({ callId, phone, did }) {
    const cs = this.inboundCampaign(did);
    let lead = q.leadByPhone.get(phone);
    if (!lead) { const r = db.prepare("INSERT INTO leads(campaign_id,name,phone,source,grade,status,created_at) VALUES(?,?,?,?,?,?,?)").run(cs ? cs.c.id : null, 'Inbound caller', String(phone).slice(-10), cs ? cs.c.name : 'Inbound Call', 1, 'inbound', now()); lead = q.leadById.get(Number(r.lastInsertRowid)); }
    const viaPort = did && /^gsm\d+-p\d+$/.test(did) ? did : null;
    const c = this.newCall({ dir: 'in', campaignId: cs ? cs.c.id : null, lead, phone, state: 'queued', mode: 'inbound', port: viaPort });
    if (viaPort) { gsm.take(viaPort, c.id); db.prepare('UPDATE calls SET port=? WHERE id=?').run(viaPort, c.id); }
    if (viaPort) trace(c.id, 'port_selected', portNo(viaPort), { port: viaPort });
    c.answer = now(); if (this.driver.mapInbound) this.driver.mapInbound(callId, c.id);
    // IVR: the caller hears the menu first ("Press 1 for hair transplant…") and is queued in the campaign of the key pressed
    const ivr = cs && cs.c.ivr_enabled ? ivrOptions(cs.c) : null;
    if (ivr && Object.keys(ivr).length && this.driver.ivr) {
      c.state = 'ivr'; c.ivrAt = now(); trace(c.id, 'ivr_started');
      this.driver.ivr(c.id, { greeting: cs.c.ivr_greeting || 'akd-ivr-welcome', digits: Object.keys(ivr), timeout: +cs.c.ivr_timeout || 6 });
      this.emit('change'); return c.id;
    }
    c.queuedAt = now(); this.queue.push(c.id); trace(c.id, 'queued', cs ? cs.c.name : '');
    this.emit('change'); return c.id;
  }
  // a key pressed in the IVR menu (digit null = no key before the timeout → the menu's own campaign)
  onIvr(id, digit) {
    const c = this.calls.get(id); if (!c || c.state !== 'ivr') return;
    const cs = this.camp.get(c.campaignId); const opts = cs ? ivrOptions(cs.c) : {};
    const to = digit != null && opts[String(digit)] ? this.camp.get(+opts[String(digit)]) : null;
    if (to && to.c.status === 'active') { c.campaignId = to.c.id; db.prepare('UPDATE calls SET campaign_id=? WHERE id=?').run(to.c.id, c.id); }
    c.ivrDigit = digit == null ? '' : String(digit); c.ivrSec = Math.round((now() - c.ivrAt) / 1000);
    try { const x = JSON.parse(db.prepare('SELECT extra FROM calls WHERE id=?').get(c.id).extra || '{}'); x.ivr = c.ivrDigit || 'none'; db.prepare('UPDATE calls SET extra=? WHERE id=?').run(JSON.stringify(x), c.id); } catch (e) { /* extra column optional */ }
    trace(c.id, 'ivr_digit', c.ivrDigit ? 'Pressed ' + c.ivrDigit : 'No key pressed'); trace(c.id, 'queued', this.camp.get(c.campaignId) ? this.camp.get(c.campaignId).c.name : '');
    c.state = 'queued'; c.queuedAt = now(); this.queue.push(c.id); this.emit('change');
  }
  pickAgentFor(c) {
    const cs = c.campaignId ? this.camp.get(c.campaignId) : null; if (!cs) return null;
    const prio = c.dir === 'in' ? String(cs.c.priority_agents || '').split(',').map(Number).filter(Boolean) : [];
    const ownerId = c.ownerFor || (c.lead && (c.lead.callback_user_id || c.lead.assigned_user_id));
    // an agent who already missed or declined this call is not rung again for it
    const free = [...this.agents.values()].filter(a => a.state === S.IDLE && !a.callId && (a.bot || a.online > 0) && !(c.tried && c.tried.has(a.id)));
    if (c.dir === 'in' && +cs.c.inbound_owner_first && ownerId) { const o = free.find(a => a.id === ownerId); if (o) return o; }   // a known patient: their own agent first
    const idle = free.filter(a => (cs.agentIds.has(a.id) || prio.includes(a.id)) && (c.dir === 'in' || a.campaignId === c.campaignId));
    if (!idle.length) return null;
    // inbound (advertising) calls: the campaign's priority list first, in the admin's order; then whoever has waited longest
    for (const id of prio) { const a = idle.find(x => x.id === id); if (a) return a; }
    const owner = ownerId && c.dir === 'out' ? idle.find(a => a.id === ownerId) : null;
    if (owner) return owner;
    if (cs.c.ownership === 'strict' && c.dir === 'out') return null;
    return idle.sort((x, y) => x.since - y.since)[0];
  }
  connect(c, a) {
    this.queueRemove(c);
    if (c.ownerFor) for (const x of [...this.calls.values()]) if (x !== c && x.ownerFor === c.ownerFor && ['dialing', 'ringing'].includes(x.state)) this.cancelDial(x);
    const t = now(); c.userId = a.id; a.callId = c.id;
    if (c.dir === 'in' && !c.reservedFor) { // inbound rings the agent first
      c.state = 'agent_ring'; c.agentRingAt = t; a.failed = null; this.setState(a, S.RING, 'inbound', c.id); trace(c.id, 'offered', a.name, { userId: a.id });
      if (a.bot) setTimeout(() => this.answerInbound(a.id, c.id), 1500 + Math.random() * 4000);   // people always choose Answer or Decline themselves
      this.emit('change'); return;
    }
    c.state = 'talk'; c.connect = t; c.queueSec = c.queuedAt ? Math.round((t - c.queuedAt) / 1000) : 0;
    this.setState(a, S.TALK, c.dir === 'in' ? 'inbound' : (c.mode || 'predictive'), c.id);
    this.drv(c).bridge(c.id, a, this.recOpts(c));
    db.prepare('UPDATE calls SET user_id=?, answer=?, connect=?, ring_sec=?, queue_sec=?, result=? WHERE id=?').run(a.id, c.answer, t, c.ringSec, c.queueSec || 0, 'connected', c.id);
    trace(c.id, 'bridged', a.name, { userId: a.id }); callbacks.reached(c.phone, a.id); this.count(a, 'connected');
    if (a.bot) this.botTalk(a, c);
    this.emit('screenpop', { userId: a.id, callId: c.id });
  }
  answerInbound(userId, callId) {
    const a = this.agents.get(userId); const c = this.calls.get(callId || a.callId);
    if (!a || !c || c.state !== 'agent_ring' || c.userId !== userId) return;
    c.state = 'talk'; c.connect = now(); c.queueSec = Math.round((c.agentRingAt - c.queuedAt) / 1000);
    this.setState(a, S.TALK, 'inbound', c.id); this.driver.bridge(c.id, a, this.recOpts(c));
    db.prepare('UPDATE calls SET user_id=?, answer=?, connect=?, queue_sec=?, result=? WHERE id=?').run(a.id, c.answer, c.connect, c.queueSec, 'connected', c.id);
    trace(c.id, 'answered_by_agent', a.name, { userId: a.id }); trace(c.id, 'bridged', '', { userId: a.id }); callbacks.reached(c.phone, a.id);
    if (a.bot) this.botTalk(a, c);
    this.emit('change');
  }
  rejectOrMissInbound(c, declined) {
    (c.tried = c.tried || new Set()).add(c.userId);
    const a = this.agents.get(c.userId); if (a) { a.callId = null; a.missed = (a.missed || 0) + 1; this.setState(a, S.IDLE); }
    db.prepare("INSERT INTO calls(id,campaign_id,lead_id,user_id,direction,phone,start,end,result) VALUES(?,?,?,?,?,?,?,?,?)").run(c.id + '-M' + (a ? a.missed : 0) + Math.floor(Math.random() * 99), c.campaignId, c.lead ? c.lead.id : null, a ? a.id : null, 'in', c.phone, c.agentRingAt, now(), 'missed');
    trace(c.id, declined ? 'agent_declined' : 'agent_missed', a ? a.name : '', { userId: a && a.id });
    c.userId = null; c.state = 'queued'; c.tries = (c.tries || 0) + 1; this.queue.unshift(c.id); this.emit('change');
  }
  queueRemove(c) { const i = this.queue.indexOf(c.id); if (i >= 0) this.queue.splice(i, 1); }
  abandon(c, result, detail) {
    this.queueRemove(c); c.end = now(); const by = detail === 'queue_timeout' || c.dir === 'out' ? 'system' : 'patient'; c.state = 'done'; if (c.port) gsm.release(c.port, 'abandoned', this);
    const cs = c.campaignId ? this.camp.get(c.campaignId) : null;
    if (cs && c.dir === 'out') { cs.answered.push(1); if (cs.answered.length > 300) cs.answered.shift(); }
    db.prepare('UPDATE calls SET end=?, result=?, ring_sec=?, queue_sec=?, hangup_by=?, result_detail=? WHERE id=?').run(c.end, result, c.ringSec || 0, c.queuedAt ? Math.round((c.end - c.queuedAt) / 1000) : 0, by, detail || null, c.id);
    trace(c.id, 'abandoned', detail === 'queue_timeout' ? 'Nobody was free in time, so we said we would call back' : by === 'patient' ? 'Patient hung up while waiting' : 'No free agent');
    if (c.dir === 'in' && callbacks.missed(c)) trace(c.id, 'callback_created');
    if (c.lead && c.dir === 'out') db.prepare("UPDATE leads SET status='retry', next_attempt_at=?, priority=1, last_result=? WHERE id=?").run(now() + 15 * 60000, 'abandoned', c.lead.id);
    this.calls.delete(c.id); this.emit('change');
  }
  // own-dump predictive: a line still ringing when the agent's other line was answered is stopped before anyone picks up
  // (no silent call for the patient); the lead goes straight back to the queue and the try is not counted
  cancelDial(x) {
    try { this.driver.hangup(x.id, 'cancel'); } catch (e) {}
    x.end = now(); x.state = 'done'; x.result = 'cancelled'; if (x.port) gsm.release(x.port, 'cancelled', this);
    db.prepare("UPDATE calls SET end=?, result=?, ring_sec=?, hangup_by='system' WHERE id=?").run(x.end, 'cancelled', Math.round((x.end - x.start) / 1000), x.id); trace(x.id, 'hangup', 'Another patient answered first');
    if (x.lead) db.prepare("UPDATE leads SET status='retry', attempts=MAX(0,attempts-1), next_attempt_at=? WHERE id=? AND status='dialing'").run(now() + 5 * 60000, x.lead.id);
    this.calls.delete(x.id);
  }
  finishUnconnected(c, result, info = {}) {
    c.end = now(); c.state = 'done'; c.result = result; if (c.port) gsm.release(c.port, result, this);
    db.prepare('UPDATE calls SET end=?, result=?, ring_sec=?, hangup_by=?, result_detail=?, hangup_cause=? WHERE id=?').run(c.end, result, c.leg === 'agent' ? 0 : Math.round((c.end - (c.patientAt || c.start)) / 1000), info.by || causes.hangupBy(result), info.detail || null, info.cause || null, c.id);
    trace(c.id, 'hangup', { agent_no_answer: '', crm_no_number: 'The CRM did not give the number', crm_dnc: 'Number is on the Do-Not-Call list' }[info.detail] ?? (info.detail || { cancelled: 'Agent cancelled the call', machine: 'Answering machine' }[result] || ''));
    if (c.lead && info.uncounted) db.prepare("UPDATE leads SET status='retry', attempts=MAX(0,attempts-1), next_attempt_at=? WHERE id=?").run(now(), c.lead.id);
    else if (c.lead) this.scheduleRetry(c.lead, c.campaignId, result);
    const a = c.reservedFor ? this.agents.get(c.reservedFor) : null;
    if (a && a.callId === c.id) { // progressive / manual: agent waited on ringing — short auto wrap
      a.callId = null; a.lastCallEnd = c.end; if (!a.bot && result !== 'cancelled') a.failed = { callId: c.id, leadId: c.lead && c.lead.id, result, at: c.end };
      if (!info.uncounted) this.emit('autolog', { call: c, result });
      this.afterCall(a);
    } else this.emit('autolog', { call: c, result });
    this.calls.delete(c.id); this.emit('change');
  }
  scheduleRetry(lead, campaignId, result) {
    const cs = campaignId ? this.camp.get(campaignId) : null; const cmp = cs ? cs.c : { max_attempts: 3, retry_minutes: 120 };
    const l = q.leadById.get(lead.id); if (!l) return;
    if (result === 'invalid_number') { db.prepare("UPDATE leads SET status='invalid', last_result=? WHERE id=?").run(result, l.id); return; }
    if (l.attempts >= cmp.max_attempts) { db.prepare("UPDATE leads SET status='max_attempts', last_result=? WHERE id=?").run(result, l.id); return; }
    const mins = result === 'busy' ? 20 : result === 'network_failure' ? 10 : result === 'machine' ? 90 : cmp.retry_minutes;
    db.prepare("UPDATE leads SET status='retry', next_attempt_at=?, last_result=? WHERE id=?").run(now() + mins * 60000, result, l.id);
  }
  hold(userId) {
    const a = this.agents.get(userId); const c = a && this.calls.get(a.callId); if (!c) return;
    if (c.state === 'talk') { c.state = 'hold'; c.holdStart = now(); trace(c.id, 'hold', '', { userId }); this.drv(c).hold(c.id, true); this.setState(a, S.HOLD, null, c.id); }
    else if (c.state === 'hold') { c.holdSec += Math.round((now() - c.holdStart) / 1000); c.state = 'talk'; trace(c.id, 'unhold', '', { userId }); this.drv(c).hold(c.id, false); this.setState(a, S.TALK, null, c.id); }
  }
  hangup(userId) {
    const a = this.agents.get(userId); const c = a && this.calls.get(a.callId); if (!c) return;
    if (c.state === 'agent_ring') { this.rejectOrMissInbound(c, true); return; }
    if (['dialing', 'ringing'].includes(c.state)) { this.drv(c).hangup(c.id, 'cancel'); this.finishUnconnected(c, c.virtual ? 'no_answer' : 'cancelled'); return; }
    c.hangupBy = 'agent'; this.drv(c).hangup(c.id, 'normal'); this.endTalk(c);
  }
  transfer(userId, toUserId) {
    const a = this.agents.get(userId); const b = this.agents.get(+toUserId); const c = a && this.calls.get(a.callId);
    if (!c || !b) throw new Error('Nothing to transfer'); if (c.virtual) throw new Error('A WhatsApp call cannot be transferred'); if (b.state !== S.IDLE) throw new Error(b.name + ' is not ready');
    if (c.state === 'hold') this.hold(userId);
    const talk = Math.round((now() - c.connect) / 1000);
    db.prepare("INSERT INTO calls(id,campaign_id,lead_id,user_id,direction,phone,start,answer,connect,end,talk_sec,result) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(c.id + '-T', c.campaignId, c.lead ? c.lead.id : null, a.id, c.dir, c.phone, c.start, c.answer, c.connect, now(), talk, 'transferred');
    a.callId = null; a.lastCallEnd = now(); this.afterCall(a);
    c.userId = b.id; c.connect = now(); c.holdSec = 0; b.callId = c.id; c.transferredFrom = a.id;
    this.setState(b, S.TALK, 'transfer', c.id); this.driver.bridge(c.id, b, Object.assign({ transfer: true }, this.recOpts(c))); trace(c.id, 'transfer', a.name + ' → ' + b.name, { userId: a.id });
    audit(userId, 'transfer', { call: c.id, to: b.id }); this.emit('screenpop', { userId: b.id, callId: c.id });
  }
  // ---- a manager listens to, whispers into or joins a call; choosing another mode switches without ringing them again ----
  async monitor(callId, sup, mode) {
    const c = this.calls.get(callId); if (!c || !['talk', 'hold'].includes(c.state)) throw new Error('That call has ended');
    for (const [id, m] of this.monitors) if (id !== callId && m.has(sup.id)) await this.unmonitor(id, sup);
    const m = this.monitors.get(callId) || new Map(), old = m.get(sup.id);
    const r = await this.driver.monitor(callId, sup, mode); m.set(sup.id, { mode, since: old ? old.since : now() }); this.monitors.set(callId, m);
    trace(callId, 'monitor_join', `${sup.name}: ${{ listen: 'listening', whisper: 'whispering to the agent', barge: 'joined the call' }[mode]}`, { userId: sup.id }); return r;
  }
  async unmonitor(callId, sup) {
    const m = this.monitors.get(callId); if (!m || !m.delete(sup.id)) return false; if (!m.size) this.monitors.delete(callId);
    trace(callId, 'monitor_leave', sup.name, { userId: sup.id }); if (this.driver.unmonitor) await this.driver.unmonitor(callId, sup); return true;
  }
  endTalk(c) {
    const t = now(); if (c.state === 'hold') c.holdSec += Math.round((t - c.holdStart) / 1000);
    if (c.port) { gsm.release(c.port, 'connected', this); }
    c.end = t; c.state = 'acw'; this.monitors.delete(c.id);
    const talk = Math.max(0, Math.round((t - c.connect) / 1000) - c.holdSec);
    db.prepare('UPDATE calls SET end=?, talk_sec=?, hold_sec=?, hangup_by=?, hangup_cause=?, result_detail=? WHERE id=?').run(t, talk, c.holdSec, c.hangupBy || null, c.cause || null, c.hangupBy === 'system' && c.cause ? causes.describe(c.cause) : null, c.id);
    trace(c.id, 'hangup', { agent: 'Agent ended the call', patient: 'Patient ended the call', system: 'The network dropped the call' }[c.hangupBy] || '', { userId: c.userId });
    if (!c.virtual) this.emit('callend', c);
    const cs = c.campaignId ? this.camp.get(c.campaignId) : null;
    if (cs) { if (c.dir === 'out') { cs.answered.push(0); if (cs.answered.length > 300) cs.answered.shift(); } cs.ahtSamples.push(talk + c.holdSec); if (cs.ahtSamples.length > 100) cs.ahtSamples.shift(); }
    const a = this.agents.get(c.userId);
    if (a) { a.lastCallEnd = t; this.setState(a, S.ACW, null, c.id); if (a.bot) this.botWrap(a, c); }
  }
  // disposition from the agent (CRM fields). res = {statusId, comment, followup, callbackPersonal, pc, pot, cost, tpd, budget, kd}
  dispose(userId, res) {
    const a = this.agents.get(userId); const c = a && this.calls.get(a.callId);
    if (!c) throw new Error('No call to dispose'); if (!['acw', 'talk', 'hold'].includes(c.state)) throw new Error('Call not finished');
    if (c.mode === 'whatsapp' && res.comment && !/^WhatsApp call/i.test(res.comment)) res = Object.assign({}, res, { comment: 'WhatsApp call: ' + String(res.comment).trim() });
    res = checkWrap(res);
    if (['talk', 'hold'].includes(c.state)) { c.hangupBy = 'agent'; this.drv(c).hangup(c.id, 'normal'); this.endTalk(c); }
    const t = now(); const acw = Math.round((t - c.end) / 1000);
    const csA = c.campaignId ? this.camp.get(c.campaignId) : null; if (csA) { (csA.acwSamples = csA.acwSamples || []).push(acw); if (csA.acwSamples.length > 100) csA.acwSamples.shift(); }
    db.prepare('UPDATE calls SET wrap_end=?, acw_sec=? WHERE id=?').run(t, acw, c.id);
    this.saveWrap(a, c, res);
    a.callId = null; this.calls.delete(c.id); this.afterCall(a);
  }
  // a wrap-up whose form closed before it was saved, filled in later from the agent's own list
  lateWrap(userId, callId, res) {
    const row = db.prepare('SELECT * FROM calls WHERE id=?').get(callId), a = this.agents.get(userId);
    if (!row || !a || row.user_id !== userId || row.crm_state !== 'missing') throw new Error('This call does not need a wrap-up');
    let mode = null; try { mode = JSON.parse(row.extra || '{}').mode; } catch (e) {}
    this.saveWrap(a, { id: row.id, phone: row.phone, campaignId: row.campaign_id, mode, lead: row.lead_id ? q.leadById.get(row.lead_id) : null }, checkWrap(res), row);
  }
  saveWrap(a, c, res, late) {
    const st = res.statusId, t = now();
    db.prepare('UPDATE calls SET status_id=?, comment=?, followup=?, result=?, extra=? WHERE id=?')
      .run(st, res.comment, res.followup, 'connected', JSON.stringify({ pc: res.pc || null, pot: res.pot || null, cost: res.cost || null, tpd: res.tpd || null, epd: res.epd || null, budget: res.budget || null, kd: res.kd || null, mode: c.mode }), c.id);
    trace(c.id, 'wrapup_saved', a.name + (late ? ' (filled in later)' : ''), { userId: a.id });
    if (c.lead && res.newName) db.prepare(`UPDATE leads SET name=?, assigned_user_id=COALESCE(assigned_user_id,?) WHERE id=? AND crm_lead_id IS NULL AND name IN (${callbacks.STRANGERS.map(() => '?').join(',')})`).run(res.newName, a.id, c.lead.id, ...callbacks.STRANGERS);
    // a wrap-up filled in late must not undo what a newer call has already set on the lead
    if (late && c.lead && db.prepare("SELECT 1 FROM calls WHERE lead_id=? AND start>? AND wrap_end IS NOT NULL LIMIT 1").get(c.lead.id, late.start)) c = Object.assign({}, c, { stale: true });
    if (c.lead && !c.stale) {
      const fuMs = res.followup ? Date.parse(res.followup.replace(' ', 'T') + '+05:30') : 0;
      const status = isLost(st) ? 'closed' : (res.callbackPersonal ? 'callback' : (fuMs ? 'retry' : 'closed'));
      db.prepare('UPDATE leads SET status=?, grade=?, last_result=?, last_comment=?, followup_at=?, next_attempt_at=?, callback_user_id=?, attempts=CASE WHEN ? THEN 0 ELSE attempts END WHERE id=?')
        .run(status, st, 'connected', res.comment, res.followup || null, fuMs || 0, res.callbackPersonal ? a.id : null, fuMs ? 1 : 0, c.lead.id);
    }
    if (st && isLost(st) && res.dnc) { db.prepare('INSERT OR IGNORE INTO dnc(phone,reason,added_by,added_at) VALUES(?,?,?,?)').run(String(c.phone).slice(-10), 'Requested by patient', a.id, t); }
    this.emit('disposed', { call: c, res, agent: a });
  }
  afterCall(a) {
    if (a.pauseAfterCall) { const r = a.pauseAfterCall; a.pauseAfterCall = null; this.endSession(a, 'break'); a.failed = null; this.setState(a, S.BREAK, r); }
    else this.setState(a, S.IDLE);
  }
  // ---------------- predictive pacer (runs every second) ----------------
  tick() {
    const t = now(); const mins = tzMinutes();
    // queued calls: inbound routing + predictive safe-harbour abandon
    const harbour = (+getSetting('safe_harbor_sec') || 2) * 1000;
    for (const id of [...this.queue]) {
      const c = this.calls.get(id); if (!c) { this.queueRemove({ id }); continue; }
      const a = this.pickAgentFor(c);
      if (a) { this.connect(c, a); continue; }
      if (c.dir === 'out' && t - c.queuedAt > harbour) { this.driver.hangup(c.id, 'abandon'); this.abandon(c, 'abandoned'); }
      else if (c.dir === 'in' && t - c.queuedAt > ((c.campaignId && this.camp.get(c.campaignId) ? +this.camp.get(c.campaignId).c.max_queue_wait_sec : 0) || 120) * 1000) { this.driver.hangup(c.id, 'callback'); this.abandon(c, 'abandoned', 'queue_timeout'); }
    }
    // IVR safety net: a menu that never reported a key press goes to its own campaign's queue
    for (const c of [...this.calls.values()]) if (c.state === 'ivr' && t - c.ivrAt > 45000) this.onIvr(c.id, null);
    // inbound ringing at agent too long → missed
    for (const c of this.calls.values()) if (c.state === 'agent_ring' && t - c.agentRingAt >= ((c.campaignId && this.camp.get(c.campaignId) ? +this.camp.get(c.campaignId).c.ring_next_sec : 0) || 20) * 1000) this.rejectOrMissInbound(c);
    for (const a of this.agents.values()) if (a.session && !a.bot) this.sessionTick(a, t);
    for (const cs of this.camp.values()) {
      const c = cs.c; if (c.status !== 'active' || c.type === 'inbound') continue;
      if (c.daily_reset) this.dailyReset(c, mins);
      const inWin = openNow(c);
      let members = [...this.agents.values()].filter(a => a.campaignId === c.id && a.state !== S.OFF && (a.bot || a.online > 0 || a.callId));   // never send calls to an agent whose browser is closed
      if (c.type !== 'predictive') members = members.filter(a => a.bot);   // people work through a calling session
      if (c.type === 'preview') {
        for (const a of members) if (a.preview && (!inWin || a.preview.campaignId !== c.id)) this.releasePreview(a, true);
        if (!inWin) continue;
        for (const a of members) {
          if (a.preview) { const age = this.previewAge(a, t); if ((a.preview.autoSec > 0 && !a.preview.holdStart && age >= a.preview.autoSec) || (a.bot && age >= 3 + (a.id % 5))) { try { this.previewCall(a.id); } catch (e) { /* lead gone: next tick offers another */ } } continue; }
          if (a.state === S.IDLE && !a.callId) this.offerPreview(a, c);
        }
        continue;
      }
      if (!inWin) continue;
      const ready = members.filter(a => a.state === S.IDLE && !a.callId);
      if (c.type === 'progressive') { for (const a of ready) { const l = this.pickLeads(c, 1, [a.id], true)[0]; if (l && !this.dialLead(l, c.id, a.id, 'progressive') && gsm.routeOf(c) === 'gsm') break; } continue; }
      // predictive
      const aht = avg(cs.ahtSamples) || 150;
      const acwAvg = avg(cs.acwSamples || []) || 45;
      const soon = members.filter(a => (a.state === S.TALK && (t - a.since) / 1000 > aht) || (a.state === S.ACW && (t - a.since) / 1000 > Math.max(25, acwAvg * 0.8))).length;
      const inflight = [...this.calls.values()].filter(x => x.campaignId === c.id && x.dir === 'out' && ['dialing', 'ringing', 'queued'].includes(x.state) && !x.reservedFor).length;
      const cr = Math.max(0.08, cs.attempts.length >= 20 ? avg(cs.attempts) : (+getSetting('sim_answer_rate') || 0.35));
      const recent = cs.answered.slice(-100); const ab = recent.length >= 20 ? avg(recent) * 100 : 0; cs.abandonPct = ab;
      if (recent.length >= 20 && cs.lastAdj !== cs.answered.length) { cs.lastAdj = cs.answered.length;   // adjust once per new answered call, not every second
        if (ab > c.target_abandon) cs.k = Math.max(0.3, cs.k - 0.04); else if (ab < c.target_abandon * 0.5 && ready.length > 0) cs.k = Math.min(1.25, cs.k + 0.01); }
      if (c.ownership === 'strict') { this.ownDumpDial(c, cs, ready, cr, t); continue; }
      // agents about to free up count only 30%, and never more than the ready agents + 2 (prevents over-dialling when everyone is on long calls)
      const base = ready.length + Math.min(soon, ready.length + 2) * 0.3;
      const maxR = cs.answered.length < 50 ? Math.min(c.max_ratio, 1.6) : c.max_ratio;   // learning phase: stay gentle until 50 answered calls
      let target = Math.min(base / cr * cs.k, base * maxR);
      if (recent.length >= 20 && ab > c.target_abandon * 2) target = Math.min(target, ready.length);   // brake: abandons far over the cap → 1 line per ready agent until it recovers
      cs.ratio = base > 0 ? target / base : 0; cs.connectRate = cr;
      let toDial = Math.floor(target) - inflight; if (base > 0 && inflight === 0 && toDial < 1) toDial = 1;
      // server capacity guard: never exceed the total phone lines this server is set to carry
      const cap = +getSetting('max_lines_total') || 80;
      const busyLines = [...this.calls.values()].filter(x => !x.virtual && !['acw', 'done'].includes(x.state)).length;
      this.lineUse = busyLines; this.lineCap = cap;
      toDial = Math.min(toDial, cap - busyLines);
      if (gsm.routeOf(c) === 'gsm') toDial = Math.min(toDial, gsm.available());
      if (toDial <= 0) continue;
      const prefer = c.ownership === 'pool' ? [] : ready.map(a => a.id).concat(members.map(a => a.id));
      for (const l of this.pickLeads(c, Math.min(toDial, 25), prefer, c.ownership === 'strict')) this.dialLead(l, c.id, null, 'predictive');
    }
    if (t - (this.lastSweep || 0) > 60000) this.sweep(t);
    if (this.driver.tick) this.driver.tick();
    this.botsTick();
    this.alertsTick();
  }
  // predictive on each agent's OWN dump: every ready agent gets 1–3 lines dialled from their own leads only; the first answer
  // is theirs, the others still ringing are stopped. Lines per agent follow the answer rate and the abandon cap.
  ownDumpDial(c, cs, ready, cr, t) {
    const learning = cs.answered.length < 50;
    const per = Math.max(1, Math.min(Math.floor(c.max_ratio) || 2, learning ? 2 : 3, Math.round(cs.k / cr)));
    cs.ratio = ready.length ? per : 0; cs.connectRate = cr;
    const cap = +getSetting('max_lines_total') || 80;
    let budget = cap - [...this.calls.values()].filter(x => !x.virtual && !['acw', 'done'].includes(x.state)).length;
    if (gsm.routeOf(c) === 'gsm') budget = Math.min(budget, gsm.available());
    // lines of agents who are no longer free (break, another call, logged out) stop ringing
    for (const x of [...this.calls.values()]) if (x.ownerFor && x.campaignId === c.id && ['dialing', 'ringing'].includes(x.state)) { const a = this.agents.get(x.ownerFor); if (!a || a.state !== S.IDLE || a.callId) this.cancelDial(x); }
    for (const a of ready) {
      if (budget <= 0) break;
      const mine = [...this.calls.values()].filter(x => x.ownerFor === a.id && ['dialing', 'ringing', 'queued'].includes(x.state)).length;
      const need = Math.min(per - mine, budget); if (need <= 0) continue;
      for (const l of this.pickLeads(c, need, [a.id], true)) { const x = this.dialLead(l, c.id, null, 'predictive', a.id); if (x) budget--; else if (gsm.routeOf(c) === 'gsm') return; }
    }
  }
  // safety net every minute: a lead marked 'dialing' or 'preview' with no live call / preview behind it goes back to the queue
  sweep(t) {
    this.lastSweep = t;
    if (openNow()) callbacks.reassign(id => { const a = this.agents.get(id); return !!a && a.state !== S.OFF; }, t - Math.max(0, tzMinutes() - hm2min(getSetting('calling_start'))) * 60000, t);
    const live = new Set([...this.calls.values()].filter(c => c.lead).map(c => c.lead.id));
    for (const a of this.agents.values()) if (a.preview) live.add(a.preview.leadId);
    const stuck = db.prepare("SELECT id FROM leads WHERE status IN ('dialing','preview')").all().filter(r => !live.has(r.id));
    if (stuck.length) { const u = db.prepare("UPDATE leads SET status='retry', next_attempt_at=?, last_result=COALESCE(last_result,'interrupted') WHERE id=? AND status IN ('dialing','preview')"); stuck.forEach(r => u.run(t + 30 * 60000, r.id)); }
  }
  // daily dump: every morning at the campaign's start time, yesterday's unreached leads get a fresh set of attempts
  dailyReset(c, mins) {
    const day = localDateTime(now()).slice(0, 10); const key = 'reset_' + c.id;
    if (mins < hm2min(c.start_time) || getSetting(key) === day) return;
    const r = db.prepare("UPDATE leads SET attempts=0, status='retry', next_attempt_at=0 WHERE campaign_id=? AND status IN ('max_attempts','retry')").run(c.id);
    setSetting(key, day); audit(null, 'daily-reset', { campaign: c.id, leads: r.changes });
  }
  pickLeads(c, n, preferOwners, strict) {
    const t = now(); const out = [];
    // rotation: the owner whose lead was tried longest ago comes first, so one agent's leads are not all dialled before the others'
    const turns = c.lead_order === 'rotation' ? db.prepare('SELECT l.assigned_user_id o, MAX(k.start) s FROM calls k JOIN leads l ON l.id=k.lead_id WHERE k.campaign_id=? AND k.start>? AND l.assigned_user_id IS NOT NULL GROUP BY o').all(c.id, t - 86400000).map(r => `WHEN ${+r.o} THEN ${+r.s}`).join(' ') : '';
    const order = c.lead_order === 'rotation' ? `${turns ? `CASE assigned_user_id ${turns} ELSE 0 END, ` : ''}priority, attempts, id` : ORDER[c.lead_order] || ORDER.followup_due_first;
    const base = "SELECT * FROM leads WHERE campaign_id=? AND status IN ('new','retry','callback') AND COALESCE(is_intl,0)=0 AND next_attempt_at<=? AND phone NOT LIKE '#%' AND substr(phone,-10) NOT IN (SELECT phone FROM dnc)";
    if (preferOwners.length) {
      const ids = [...new Set(preferOwners)].join(',');
      out.push(...db.prepare(`${base} AND (callback_user_id IN (${ids}) OR assigned_user_id IN (${ids})) ORDER BY ${order} LIMIT ?`).all(c.id, t, n));
    }
    if (!strict && out.length < n) out.push(...db.prepare(`${base} AND callback_user_id IS NULL ${out.length ? 'AND id NOT IN (' + out.map(l => l.id).join(',') + ')' : ''} ORDER BY ${order} LIMIT ?`).all(c.id, t, n - out.length));
    return out;
  }
  // ---------------- simulated agents (demo / training / load test) ----------------
  botsTick() {
    const on = getSetting('sim_bots') === '1';
    for (const a of this.agents.values()) {
      if (!isCaller(a.role)) continue;
      if (!on || a.online) { if (a.bot && a.state === S.OFF) a.bot = false; if (a.bot && !on && !a.callId) { this.setState(a, S.OFF); a.bot = false; } continue; }
      if (!a.bot && a.state === S.OFF) { a.bot = true; try { this.login(a.id); } catch (e) {} continue; }
      if (!a.bot) continue;
      const d = (now() - a.since) / 1000;
      if (a.state === S.IDLE && !a.callId && Math.random() < a.profile.breakRate / 60) this.pause(a.id, pick(['Tea break', 'Washroom break', 'Tea break', 'Meeting with TL', 'Away (unapproved)']));
      if (a.state === S.BREAK && d > a.profile.breakLen * (a.reason === 'Washroom break' ? 0.4 : 1)) this.ready(a.id);
    }
  }
  botTalk(a, c) { const ms = Math.max(15000, logn(a.profile.talk, 0.7) * 1000); c.botEnd = setTimeout(() => { if (a.bot && this.calls.get(c.id) && ['talk', 'hold'].includes(c.state) && c.userId === a.id) { c.hangupBy = 'agent'; this.driver.hangup(c.id, 'normal'); this.endTalk(c); } }, Math.min(ms, 900000)); }
  botWrap(a, c) {
    setTimeout(() => {
      if (!a.bot || !this.calls.get(c.id) || c.state !== 'acw' || a.callId !== c.id) return;
      if (Math.random() > a.profile.dispo) { // forgot to update CRM — auto-ready after limit
        db.prepare('UPDATE calls SET wrap_end=?, acw_sec=?, result=? WHERE id=?').run(now(), Math.round((now() - c.end) / 1000), 'connected', c.id);
        this.emit('disposed', { call: c, res: null, agent: a }); a.callId = null; this.calls.delete(c.id); this.afterCall(a); return;
      }
      try { this.dispose(a.id, botOutcome(c)); } catch (e) { a.callId = null; this.calls.delete(c.id); this.afterCall(a); }
    }, Math.max(5000, logn(a.profile.acw, 0.6) * 1000));
  }
  // ---------------- alerts ----------------
  alertsTick() {
    const t = now(), ia = +getSetting('idle_alert') * 1000, aa = +getSetting('acw_alert') * 1000, ga = +getSetting('gap_alert') * 1000;
    const idleMs = live.idleAfter(); let breaks = crmApi.breakList(); if (!breaks) { breaks = {}; try { breaks = JSON.parse(getSetting('breaks')); } catch (e) {} }   // the CRM's list once fetched
    for (const a of this.agents.values()) {
      if (a.state === S.OFF || !isCaller(a.role)) continue; const d = t - a.since; const k = a.id + ':' + a.since;
      if (a.state === S.IDLE && a.reason !== 'idle' && !a.callId && a.online > 0 && !a.bot && t - (a.lastActivity || a.since) >= idleMs) { this.setState(a, S.IDLE, 'idle'); continue; }
      if (a.state === S.IDLE && a.reason === 'idle') this.alert(k + ':idle', a, 'crit', `Idle: no activity for ${Math.round(idleMs / 60000)} min`);
      else if (a.state === S.IDLE && d > ia) this.alert(k + ':idle', a, 'warn', `Waiting ${Math.round(d / 1000)} s without a call`);
      if (a.state === S.ACW && d > aa) this.alert(k + ':acw', a, 'warn', `ACW ${Math.round(d / 1000)}s — CRM update pending`);
      if (a.state === S.BREAK) { const v = breaks[a.reason], al = (v || 0) * 60000; if (v === undefined || v === 0) this.alert(k + ':unap', a, 'crit', `Unapproved break: ${a.reason}`); else if (al && d > al) this.alert(k + ':over', a, 'crit', `${a.reason} overrun`); }   // null: on the list, no time limit
      if ([S.IDLE, S.ACW].includes(a.state) && a.lastCallEnd && t - a.lastCallEnd > ga) this.alert(a.id + ':' + a.lastCallEnd + ':gap', a, 'warn', `No call for ${Math.round((t - a.lastCallEnd) / 60000)} min`);
      if (a.state === S.IDLE && a.screen === 'non-work' && d > 60000) this.alert(k + ':scr', a, 'warn', 'Non-work app on screen while idle');
    }
    for (const cs of this.camp.values()) if (cs.c.status === 'active' && cs.abandonPct > cs.c.target_abandon) this.alert('camp' + cs.c.id + ':' + Math.floor(t / 600000), { id: 0, name: cs.c.name }, 'crit', `Abandon rate ${cs.abandonPct.toFixed(1)}% above ${cs.c.target_abandon}% cap — pacing reduced`);
  }
  alert(key, a, sev, msg) { if (this.alerts.find(x => x.key === key)) return; const x = { key, userId: a.id, name: a.name, sev, msg, ts: now() }; live.store(x); this.alerts.unshift(x); if (this.alerts.length > 300) this.alerts.pop(); }
  // ---------------- snapshot for live screens ----------------
  snapshot() {
    const t = now();
    const agents = [...this.agents.values()].filter(a => isCaller(a.role)).map(a => {
      const c = a.callId ? this.calls.get(a.callId) : null;
      return { id: a.id, name: a.name, team: a.team, state: a.state, since: a.since, reason: a.reason, campaignId: a.campaignId, bot: a.bot, online: a.online, screen: a.screen, session: !!a.session, display: live.display(a), today: live.todayOf(a.id), lastCallEnd: a.lastCallEnd,
        call: c ? { id: c.id, mode: c.mode, dir: c.dir, phone: c.phone, state: c.state, start: c.start, connect: c.connect, leadName: c.lead ? c.lead.name : '', leadId: c.lead ? c.lead.id : null, crmLeadId: c.lead ? c.lead.crm_lead_id : null } : null };
    });
    const calls = [...this.calls.values()].map(c => ({ virtual: !!c.virtual, mode: c.mode, id: c.id, dir: c.dir, phone: c.phone, state: c.state, start: c.start, connect: c.connect, queuedAt: c.queuedAt, leg: c.leg, userId: c.userId, campaignId: c.campaignId, leadName: c.lead ? c.lead.name : '', tries: c.tries || 0 }));
    const campaigns = [...this.camp.values()].map(cs => ({ id: cs.c.id, name: cs.c.name, type: cs.c.type, status: cs.c.status, ratio: cs.ratio || 0, k: cs.k, abandonPct: cs.abandonPct || 0, connectRate: cs.connectRate || 0, target: cs.c.target_abandon, maxRatio: cs.c.max_ratio,
      inflight: calls.filter(c => c.campaignId === cs.c.id && ['dialing', 'ringing'].includes(c.state)).length, agents: agents.filter(a => a.campaignId === cs.c.id && a.state !== 'OFF').length, dialed: cs.dialedToday }));
    return { t, agents, calls, campaigns, alerts: this.alerts, lines: { inUse: calls.filter(c => !c.virtual && !['acw', 'done'].includes(c.state)).length, cap: +getSetting('max_lines_total') || 80 }, gsm: (() => { const s = gsm.summary(); return { busy: s.busy, enabled: s.enabled, blocked: s.blocked, available: s.available, ports: s.ports }; })() };
  }
}
// ---------------- helpers ----------------
// the wrap-up form as the CRM will accept it; throws the first thing the agent has to correct
function checkWrap(res = {}) {
  const st = Math.floor(+res.statusId) || 0, comment = String(res.comment || '').trim().slice(0, 2000), lost = isLost(st);
  if (st < 1 || st > 99 || !crmApi.knownStatus(st)) throw new Error('Select the lead status (grade)');
  if (comment.length < 5) throw new Error('Write a comment (5+ characters)');
  let fu = null; const rule = crmApi.statusRule(st);
  if (!lost && !(rule && rule.appt)) {   // Grade 5: the CRM ties the follow-up to the appointment, none is sent
    const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)/.exec(String(res.followup || '')); if (!m) throw new Error('Set a follow-up date and time');
    const lo = getSetting('followup_min') || '10:00', hi = getSetting('followup_max') || '19:00'; if (m[2] < lo || m[2] > hi) throw new Error(`Choose a follow-up time between ${lo} and ${hi}`);
    fu = m[1] + ' ' + m[2] + ':00'; const fuMs = Date.parse(fu.replace(' ', 'T') + '+05:30'); if (!(fuMs > now())) throw new Error('Choose a follow-up time in the future');
    if (rule && rule.max && fuMs > now() + rule.max * 86400000) throw new Error(`For this grade the CRM allows a follow-up at most ${rule.max} day${rule.max > 1 ? 's' : ''} from now`);
  }
  if (st === 21 && (!res.tpd || !(+res.budget > 0) || !/^\d{4}-\d\d-\d\d$/.test(res.epd || ''))) throw new Error('For grade 6C, fill in the likely time, the budget and the expected procedure date');
  return Object.assign({}, res, { statusId: st, comment, followup: fu, newName: res.newName ? String(res.newName).trim().slice(0, 80) : null });
}
const NOOP = { hangup() {}, hold() {}, bridge() {}, originate() {}, listen() {} };
const avg = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
const pick = a => a[Math.floor(Math.random() * a.length)];
function ivrOptions(c) { try { const o = JSON.parse(c.ivr_options || '{}'); return Object.fromEntries(Object.entries(o).filter(([k, v]) => /^[0-9]$/.test(k) && +v)); } catch (e) { return {}; } }
function logn(mean, sd) { const u = Math.random() || 1e-9, v = Math.random(); const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); return mean * Math.exp(sd * z - sd * sd / 2); }
function botProfile(id) {
  const kinds = [
    { talk: 170, acw: 25, dispo: 0.99, breakRate: 0.03, breakLen: 600, nonwork: 0.03 },
    { talk: 140, acw: 40, dispo: 0.95, breakRate: 0.05, breakLen: 700, nonwork: 0.08 },
    { talk: 120, acw: 65, dispo: 0.88, breakRate: 0.08, breakLen: 900, nonwork: 0.18 },
    { talk: 90, acw: 55, dispo: 0.75, breakRate: 0.12, breakLen: 1200, nonwork: 0.4 }];
  return kinds[[0, 1, 1, 2, 1, 3, 1, 0, 2, 1][id % 10]];
}
const COMMENTS = {
  3: ['Not planning now, call after salary', 'Will discuss with family, call next week'], 4: ['Asked for crown and frontal photos on WhatsApp', 'Will send photos tonight'],
  5: ['Photos received – Norwood 5, est. 3000 grafts', 'Explained BioFUE and EMI options'], 6: ['Consultation booked at Sarabha Nagar', 'Appointment confirmed for Saturday 12 pm'],
  8: ['Comparing cost with another clinic', 'Deciding after discussing with family'], 9: ['Agreed to pay token tomorrow via UPI'], 10: ['Token received via UPI'],
  16: ['Not interested in procedure any more'], 14: ['Budget below 50k'], 13: ['Wrong enquiry'], 17: ['Number does not belong to patient'] };
function botOutcome(c) {
  const r = Math.random(); let st;
  if (r < .015) st = 10; else if (r < .045) st = 9; else if (r < .14) st = 6; else if (r < .2) st = 8; else if (r < .29) st = 5; else if (r < .51) st = 4; else if (r < .74) st = 3; else if (r < .88) st = 16; else if (r < .93) st = 14; else if (r < .97) st = 13; else st = 17;
  const days = { 3: 4, 4: 1, 5: 1, 6: 2, 8: 2, 9: 1, 10: 3 }[st] || 1;
  return { statusId: st, comment: pick(COMMENTS[st]), followup: LOST.includes(st) ? null : localDateTime(Date.now() + days * 86400000).slice(0, 11) + pick(['11:00:00', '12:30:00', '15:00:00', '17:30:00']) };
}
module.exports = { Engine, S, LOST, localDateTime, tzMinutes, openNow };
