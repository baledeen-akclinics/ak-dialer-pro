// Agent state machine: OFF → IDLE → RING → TALK (⇄ HOLD) → ACW → IDLE / BREAK, and the time log behind every report.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, S, makeEngine, addAgent, addCampaign, addLead, signIn } = h;

const { engine, driver } = makeEngine();
const openEvents = id => db.prepare('SELECT * FROM agent_events WHERE user_id=? AND end IS NULL').all(id);
const states = id => db.prepare('SELECT state FROM agent_events WHERE user_id=? ORDER BY id').all(id).map(r => r.state);
const followup = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10) + ' 11:00:00';

test('sign-in, break, ready and sign-out are logged with exactly one open segment', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] });
  signIn(engine, a, c);            assert.equal(a.state, S.IDLE);  assert.equal(openEvents(a.id).length, 1);
  engine.pause(a.id, 'Tea break'); assert.equal(a.state, S.BREAK); assert.equal(a.reason, 'Tea break'); assert.equal(openEvents(a.id).length, 1);
  engine.ready(a.id);              assert.equal(a.state, S.IDLE);  assert.equal(openEvents(a.id).length, 1);
  engine.logout(a.id);             assert.equal(a.state, S.OFF);   assert.equal(openEvents(a.id).length, 0);
  assert.deepEqual(states(a.id), [S.IDLE, S.BREAK, S.IDLE]);
});

test('a full manual call: RING → TALK → HOLD → TALK → ACW → IDLE, with the call row filled in', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c);
  const call = engine.manualDial(a.id, { leadId: l.id });
  assert.equal(a.state, S.RING); assert.equal(driver.originated.at(-1).callId, call.id);
  engine.onAnswered(call.id);
  assert.equal(a.state, S.TALK); assert.equal(driver.bridged.at(-1).id, call.id);
  engine.hold(a.id);   assert.equal(a.state, S.HOLD);
  engine.hold(a.id);   assert.equal(a.state, S.TALK);
  engine.hangup(a.id); assert.equal(a.state, S.ACW);
  engine.dispose(a.id, { statusId: 4, comment: 'Asked for photos on WhatsApp', followup: followup() });
  assert.equal(a.state, S.IDLE); assert.equal(a.callId, null);
  const row = db.prepare('SELECT * FROM calls WHERE id=?').get(call.id);
  assert.equal(row.result, 'connected'); assert.equal(row.user_id, a.id); assert.equal(row.status_id, 4); assert.equal(row.hangup_by, 'agent');
  assert.ok(row.connect && row.end && row.wrap_end);
  assert.deepEqual(states(a.id), [S.IDLE, S.RING, S.TALK, S.HOLD, S.TALK, S.ACW, S.IDLE]);
  assert.equal(openEvents(a.id).length, 1);
});

test('a break asked for during a call starts only after the wrap-up', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c);
  const call = engine.manualDial(a.id, { leadId: l.id }); engine.onAnswered(call.id);
  engine.pause(a.id, 'Lunch break');
  assert.equal(a.state, S.TALK);
  engine.hangup(a.id);
  engine.dispose(a.id, { statusId: 4, comment: 'Call back after lunch please', followup: followup() });
  assert.equal(a.state, S.BREAK); assert.equal(a.reason, 'Lunch break');
});

test('the agent cannot sign out in the middle of a call', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c); engine.manualDial(a.id, { leadId: l.id });
  assert.throws(() => engine.logout(a.id), /Finish the current call/);
});

test('wrap-up needs a grade, a comment and a follow-up (except for lost grades)', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c); const call = engine.manualDial(a.id, { leadId: l.id }); engine.onAnswered(call.id); engine.hangup(a.id);
  assert.throws(() => engine.dispose(a.id, { comment: 'something useful' }), /grade/);
  assert.throws(() => engine.dispose(a.id, { statusId: 4, comment: 'hi' }), /comment/);
  assert.throws(() => engine.dispose(a.id, { statusId: 4, comment: 'Interested, call later' }), /follow-up/);
  assert.equal(a.state, S.ACW);
  engine.dispose(a.id, { statusId: 16, comment: 'Not interested any more' });   // 16 = lost: no follow-up needed
  assert.equal(a.state, S.IDLE);
  assert.equal(db.prepare('SELECT status FROM leads WHERE id=?').get(l.id).status, 'closed');
});

test('an unanswered manual call returns the agent to Ready and records the result', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c); const call = engine.manualDial(a.id, { leadId: l.id });
  engine.onFailed(call.id, 'busy');
  assert.equal(a.state, S.IDLE); assert.equal(a.callId, null);
  assert.equal(db.prepare('SELECT result FROM calls WHERE id=?').get(call.id).result, 'busy');
});

test('the patient hanging up during the talk ends the call as hung up by the customer', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c); const call = engine.manualDial(a.id, { leadId: l.id }); engine.onAnswered(call.id);
  engine.onRemoteHangup(call.id);
  assert.equal(a.state, S.ACW);
  assert.equal(db.prepare('SELECT hangup_by FROM calls WHERE id=?').get(call.id).hangup_by, 'customer');
});
