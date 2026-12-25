// Module 2: agent rings first, calling sessions, call results, incoming calls, missed-call callbacks, call trace.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, S, makeEngine, addAgent, addCampaign, addLead, signIn } = h;
const callbacks = require('../server/callbacks'), causes = require('../server/telephony/causes'), { eventsOf } = require('../server/trace');

const { engine, driver } = makeEngine(); let net = 0;
driver.agentFirst = []; driver.originateAgentFirst = (o, a) => driver.agentFirst.push(Object.assign({ agent: a.id }, o));
driver.monitor = async (id, sup, mode) => ({ ok: true, mode }); driver.unmonitor = async () => {};
const row = id => db.prepare('SELECT * FROM calls WHERE id=?').get(id), leadRow = id => db.prepare('SELECT * FROM leads WHERE id=?').get(id), types = id => eventsOf(id).map(e => e.type);
const ringing = id => driver.agentFirst.filter(o => o.callId === id).length, tomorrow = () => new Date(Date.now() + 86400000 + 19800000).toISOString().slice(0, 10) + ' 11:00';
const wrap = () => ({ statusId: 4, comment: 'Will send photos tonight', followup: tomorrow() });
function desk(o = {}) { const a = addAgent(engine), c = addCampaign(engine, Object.assign({ agents: [a] }, o)); signIn(engine, a, c); return { a, c }; }
function answered(a, call) { engine.onAgentLeg(call.id, true); engine.onRinging(call.id); engine.onAnswered(call.id); }
const inbound = o => { const agents = o.agents || [], c = addCampaign(engine, { type: 'inbound', agents }); db.prepare('UPDATE campaigns SET inbound_did=?, ring_next_sec=20, max_queue_wait_sec=? WHERE id=?').run(o.did, o.wait || 120, c.id); engine.loadCampaigns(); return engine.camp.get(c.id).c; };

test('the agent is rung first, and the call has every step in its trace', () => {
  const { a, c } = desk(), l = addLead(c, a), call = engine.manualDial(a.id, { leadId: l.id });
  assert.equal(ringing(call.id), 1); assert.equal(driver.originated.length, 0, 'the patient is not dialled by the engine itself');
  answered(a, call); assert.equal(a.state, S.TALK); engine.hold(a.id); engine.hold(a.id); engine.hangup(a.id); engine.dispose(a.id, wrap());
  assert.deepEqual(types(call.id), ['created', 'agent_leg_ringing', 'agent_leg_answered', 'customer_dialing', 'customer_ringing', 'customer_answered', 'bridged', 'hold', 'unhold', 'hangup', 'wrapup_saved']);
  assert.equal(row(call.id).originate_mode, 'agent_first'); assert.equal(row(call.id).hangup_by, 'agent'); assert.equal(a.state, S.IDLE);
});
test('a softphone that does not answer: no attempt is counted, the lead is free again and the session stops', () => {
  const { a, c } = desk(), l = addLead(c, a); engine.startSession(a.id, 'all'); engine.tick(); const id = a.callId; assert.ok(id);
  engine.onAgentLeg(id, false);
  assert.equal(row(id).result, 'cancelled'); assert.equal(row(id).result_detail, 'agent_no_answer'); assert.equal(leadRow(l.id).attempts, 0); assert.equal(leadRow(l.id).status, 'retry');
  assert.equal(a.session, null); assert.equal(a.sessionEnd.reason, 'softphone'); assert.equal(a.failed.result, 'agent_no_answer'); assert.equal(a.state, S.IDLE);
});
test('one patient is never called twice at the same time', () => {
  const x = desk(), y = desk(), l = addLead(x.c, x.a), twin = addLead(y.c, y.a, { phone: l.phone }); engine.manualDial(x.a.id, { leadId: l.id });
  assert.throws(() => engine.manualDial(y.a.id, { leadId: l.id }), /already in progress/); assert.throws(() => engine.manualDial(y.a.id, { leadId: twin.id }), /already in progress/);
});
test('a masked number is refused, and nobody dials outside calling hours or days', () => {
  const { a, c } = desk(), l = addLead(c, a, { phone: '98XXXXXX10' }), ok = addLead(c, a); assert.throws(() => engine.manualDial(a.id, { leadId: l.id }), /hides this number/);
  for (const [k, v] of [['calling_end', '00:00'], ['calling_days', '9']]) { const old = h.dbm.getSetting(k); h.dbm.setSetting(k, v); try { assert.throws(() => engine.manualDial(a.id, { leadId: ok.id }), /Calls can be placed/); assert.throws(() => engine.startSession(a.id), /Calls can be placed/); } finally { h.dbm.setSetting(k, old); } }
  assert.equal(engine.manualDial(a.id, { leadId: ok.id }).phone, ok.phone);
});
test('a session offers one patient at a time and only goes on after the wrap-up', () => {
  const { a, c } = desk({ previewSec: 15 }), one = addLead(c, a), two = addLead(c, a); engine.startSession(a.id, 'all'); engine.tick();
  assert.equal(a.preview.leadId, one.id); assert.equal(a.callId, null); engine.tick(); assert.equal(a.callId, null, 'the countdown is still running');
  a.preview.at -= 16000; engine.tick(); const call = engine.calls.get(a.callId); assert.equal(call.lead.id, one.id); answered(a, call); engine.tick(); engine.hangup(a.id); engine.tick(); assert.equal(a.preview, null, 'no new patient during the wrap-up');
  assert.deepEqual([a.session.offered, a.session.dialled, a.session.connected], [1, 1, 1]);
  engine.dispose(a.id, wrap()); engine.tick(); assert.equal(a.preview.leadId, two.id);
  engine.previewHold(a.id, true, 'manual'); a.preview.at -= 16000; engine.tick(); assert.equal(a.callId, null, 'paused by the agent');
  engine.previewSkip(a.id, 'later'); assert.equal(a.session.skipped, 1); engine.tick(); assert.equal(a.session, null); assert.equal(a.sessionEnd.reason, 'empty');
  assert.deepEqual({ ...db.prepare('SELECT offered,dialled,skipped,connected,end_reason FROM call_sessions WHERE user_id=?').get(a.id) }, { offered: 2, dialled: 1, skipped: 1, connected: 1, end_reason: 'empty' });
});
test('up next: missed calls first, then follow-ups by due time, then new leads', () => {
  const { a, c } = desk(), fresh = addLead(c, a), due = addLead(c, a), missed = addLead(c, a); db.prepare("UPDATE leads SET status='retry', followup_at='2026-01-02 11:00:00' WHERE id=?").run(due.id);
  callbacks.missed({ id: 'M1', phone: missed.phone, lead: missed, campaignId: c.id }); assert.deepEqual(engine.upNext(a).map(l => l.id), [missed.id, due.id, fresh.id]);
  assert.deepEqual(engine.upNext(a, 'missed').map(l => l.id), [missed.id]); assert.deepEqual(engine.upNext(a, 'due').map(l => l.id), [due.id]); assert.deepEqual(engine.upNext(a, 'fresh').map(l => l.id), [fresh.id]);
});
test('network cause codes become the right result', () => {
  for (const [code, r, by] of [[1, 'invalid_number', 'system'], [17, 'busy', 'patient'], [18, 'no_answer', 'system'], [20, 'no_answer', 'system'], [21, 'rejected', 'patient'], [34, 'network_failure', 'system'], [undefined, 'no_answer', 'system']]) { const f = causes.unanswered(code); assert.equal(f.result, r); assert.equal(f.by, by); }
  const { a, c } = desk(), l = addLead(c, a), call = engine.manualDial(a.id, { leadId: l.id }); engine.onAgentLeg(call.id, true); const f = causes.unanswered(17); engine.onFailed(call.id, f.result, f);
  assert.equal(row(call.id).result, 'busy'); assert.equal(row(call.id).hangup_cause, 17); assert.match(row(call.id).result_detail, /17 User busy/);
  const again = addLead(c, a), k = engine.manualDial(a.id, { leadId: again.id }); answered(a, k); engine.onRemoteHangup(k.id, { cause: 38 }); assert.equal(row(k.id).hangup_by, 'system');
});
test('incoming: the patient’s own agent rings first, a declined call goes to the next agent and never back', () => {
  const x = desk(), y = desk(), c = inbound({ did: '01610000001', agents: [x.a, y.a] }), l = addLead(x.c, y.a); x.a.since = 1;   // x waited longest, y owns the lead
  const id = engine.onInbound({ callId: 'n' + (++net), phone: l.phone, did: '01610000001' }); engine.tick(); const call = engine.calls.get(id); assert.equal(call.userId, y.a.id); assert.equal(call.campaignId, c.id);
  engine.hangup(y.a.id); engine.tick(); assert.equal(call.userId, x.a.id); engine.hangup(x.a.id); engine.tick(); assert.equal(call.state, 'queued', 'both said no: it waits');
  assert.deepEqual(types(id).filter(t => t.startsWith('agent_')), ['agent_declined', 'agent_declined']); engine.onRemoteHangup(id);
});
test('a missed patient is listed once, goes to their agent, and closes when we reach them', () => {
  const { a, c } = desk(), l = addLead(c, a); inbound({ did: '01610000002', wait: 30 }); const ring = () => { const id = engine.onInbound({ callId: 'n' + (++net), phone: l.phone, did: '01610000002' }); engine.onRemoteHangup(id); return id; };
  const id = ring(); assert.equal(row(id).result, 'abandoned'); assert.ok(types(id).includes('callback_created')); ring();
  const cb = callbacks.openRow(l.phone); assert.equal(cb.owner_user_id, a.id); assert.equal(cb.missed_count, 2);
  const miss = engine.manualDial(a.id, { leadId: l.id }); engine.onAgentLeg(miss.id, false); assert.equal(callbacks.openRow(l.phone).attempts, 0, 'our softphone failed: not an attempt'); assert.equal(callbacks.openRow(l.phone).status, 'pending');
  const call = engine.manualDial(a.id, { leadId: l.id }); assert.equal(callbacks.openRow(l.phone).status, 'attempted'); answered(a, call); assert.equal(callbacks.openRow(l.phone), undefined); assert.equal(db.prepare('SELECT status FROM callbacks WHERE id=?').get(cb.id).status, 'connected');
});
test('a caller who waits too long is told we will call back', () => {
  inbound({ did: '01610000003', wait: 30 }); const id = engine.onInbound({ callId: 'n' + (++net), phone: '9811100022', did: '01610000003' }); engine.calls.get(id).queuedAt -= 31000; engine.tick();
  assert.equal(row(id).result_detail, 'queue_timeout'); assert.ok(driver.hungup.some(x => x.id === id && x.reason === 'callback')); assert.equal(callbacks.openRow('9811100022').owner_user_id, null, 'nobody owns this number: the managers see it');
});
test('a callback nobody tried moves on only after hours of calling time, and only when its owner is away', () => {
  const { a, c } = desk(), l = addLead(c, a), id = callbacks.missed({ id: 'R1', phone: l.phone, lead: l, campaignId: c.id }), t = Date.now(), owner = () => db.prepare('SELECT owner_user_id o FROM callbacks WHERE id=?').get(id).o;
  callbacks.reassign(() => false, t - 3600000, t + 3 * 3600000); assert.equal(owner(), a.id); callbacks.reassign(() => true, 0, t + 5 * 3600000); assert.equal(owner(), a.id);
  callbacks.reassign(() => false, t + 4 * 3600000, t + 5 * 3600000); assert.equal(owner(), a.id, 'missed last evening: the owner still has it in the morning'); callbacks.reassign(() => false, 0, t + 5 * 3600000); assert.equal(owner(), null);
});
test('wrap-up follows the CRM rules, and a missed wrap-up can be filled in later', () => {
  const { a, c } = desk(), l = addLead(c, a), call = engine.manualDial(a.id, { leadId: l.id }); answered(a, call); engine.hangup(a.id);
  const day = tomorrow().slice(0, 10); h.dbm.setSetting('followup_max', '19:00');
  try { assert.throws(() => engine.dispose(a.id, Object.assign(wrap(), { followup: day + ' 20:00' })), /between/); } finally { h.dbm.setSetting('followup_max', '23:59'); }
  assert.throws(() => engine.dispose(a.id, Object.assign(wrap(), { followup: '2020-01-01 11:00' })), /future/); assert.throws(() => engine.dispose(a.id, Object.assign(wrap(), { statusId: 21 })), /6C/);
  db.prepare("UPDATE calls SET crm_state='missing' WHERE id=?").run(call.id); a.callId = null; engine.calls.delete(call.id); engine.setState(a, S.IDLE); const other = addAgent(engine);
  assert.throws(() => engine.lateWrap(other.id, call.id, wrap()), /does not need/); engine.lateWrap(a.id, call.id, wrap()); assert.equal(row(call.id).status_id, 4); assert.equal(leadRow(l.id).grade, 4);
});
test('monitoring: join, switch and leave are in the trace, and it ends with the call', async () => {
  const { a, c } = desk(), l = addLead(c, a), call = engine.manualDial(a.id, { leadId: l.id }), boss = { id: 999, name: 'Boss' }; await assert.rejects(engine.monitor(call.id, boss, 'listen'), /has ended/); answered(a, call);
  await engine.monitor(call.id, boss, 'listen'); await engine.monitor(call.id, boss, 'whisper'); assert.equal(await engine.unmonitor(call.id, boss), true); assert.equal(await engine.unmonitor(call.id, boss), false);
  assert.equal(types(call.id).filter(t => t.startsWith('monitor_')).join(), 'monitor_join,monitor_join,monitor_leave'); await engine.monitor(call.id, boss, 'listen'); engine.hangup(a.id); assert.equal(engine.monitors.size, 0);
});
