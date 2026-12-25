// Dialling safety rules (build brief 6.2): the dialer must never place a call it should not.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, S, makeEngine, addAgent, addCampaign, addLead, signIn, hhmmFromNow } = h;

const { engine, driver } = makeEngine();
const dialsFor = phone => driver.originated.filter(o => o.phone === phone).length;
// signed in, Ready and with a calling session running: the only state in which the dialer dials by itself for a person
const start = (a, c) => { signIn(engine, a, c); engine.startSession(a.id, 'all'); assert.ok(a.session); return a; };

test('progressive: dials the next lead for a ready agent with the browser open (control case)', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  start(a, c); engine.tick();
  assert.equal(dialsFor(l.phone), 1);
  assert.equal(a.state, S.RING);
  assert.ok(a.callId, 'the call is reserved for the agent');
});

for (const st of [S.RING, S.TALK, S.HOLD, S.ACW, S.BREAK]) {
  test(`progressive: never dials for an agent who is ${st}`, () => {
    const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
    start(a, c); engine.setState(a, st); engine.tick();
    assert.equal(dialsFor(l.phone), 0);
  });
}

test('progressive: never dials for an agent who is signed out', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  a.online = 1; engine.tick();
  assert.equal(a.state, S.OFF); assert.equal(dialsFor(l.phone), 0);
});

test('progressive: never dials for an agent whose browser is closed', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  start(a, c); a.online = 0; engine.tick();
  assert.equal(dialsFor(l.phone), 0);
});

test('progressive: never dials for an agent who asked for a break after this call', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  start(a, c); engine.pause(a.id, 'Tea break'); engine.tick();
  assert.equal(a.state, S.BREAK); assert.equal(dialsFor(l.phone), 0);
});

test('never dials outside the campaign calling hours', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a], start: hhmmFromNow(60), end: hhmmFromNow(120) }); const l = addLead(c, a);
  start(a, c); engine.tick();
  assert.equal(dialsFor(l.phone), 0);
  assert.equal(a.state, S.IDLE);
});

test('preview: no lead is offered outside calling hours', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { type: 'preview', previewSec: 15, agents: [a], start: hhmmFromNow(-120), end: hhmmFromNow(-60) }); addLead(c, a);
  start(a, c); engine.tick();
  assert.ok(!a.preview, "no preview offered");
});

test('never dials a number on the Do-Not-Call list (automatic dialling)', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  db.prepare('INSERT INTO dnc(phone,reason,added_at) VALUES(?,?,?)').run(l.phone.slice(-10), 'test', Date.now());
  start(a, c); engine.tick();
  assert.equal(dialsFor(l.phone), 0);
});

test('never dials a number on the Do-Not-Call list (manual dial)', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] });
  db.prepare('INSERT INTO dnc(phone,reason,added_at) VALUES(?,?,?)').run('9876500001', 'test', Date.now());
  signIn(engine, a, c);
  assert.throws(() => engine.manualDial(a.id, { phone: '+91 98765 00001' }), /Do-Not-Call/);
  assert.equal(dialsFor('9876500001'), 0);
});

test('dialLead refuses a DNC lead and marks it DNC', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  db.prepare('INSERT INTO dnc(phone,reason,added_at) VALUES(?,?,?)').run(l.phone, 'test', Date.now());
  assert.equal(engine.dialLead(l, c.id, null, 'manual'), null);
  assert.equal(db.prepare('SELECT status FROM leads WHERE id=?').get(l.id).status, 'dnc');
});

test('manual dial is refused unless the agent is Ready', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a);
  signIn(engine, a, c); engine.pause(a.id, 'Tea break');
  assert.throws(() => engine.manualDial(a.id, { leadId: l.id }), /Ready/);
  assert.equal(dialsFor(l.phone), 0);
});

test('a lead waiting for its retry time is not dialled early', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] }); const l = addLead(c, a, { status: 'retry', nextAttemptAt: Date.now() + 3600000 });
  start(a, c); engine.tick();
  assert.equal(dialsFor(l.phone), 0);
});

test('a lead that used up its attempts is not dialled again', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a], maxAttempts: 2 }); const l = addLead(c, a, { attempts: 1 });
  start(a, c); engine.tick();
  assert.equal(dialsFor(l.phone), 1);
  engine.onFailed(a.callId, 'no_answer');                       // second attempt, not answered
  assert.equal(db.prepare('SELECT status FROM leads WHERE id=?').get(l.id).status, 'max_attempts');
  engine.next(a.id); engine.tick();
  assert.equal(dialsFor(l.phone), 1);
});

test('an unanswered call is retried after the campaign retry time, not straight away', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a], retryMinutes: 120 }); const l = addLead(c, a);
  start(a, c); engine.tick(); engine.onFailed(a.callId, 'no_answer');
  const row = db.prepare('SELECT status, next_attempt_at FROM leads WHERE id=?').get(l.id);
  assert.equal(row.status, 'retry');
  assert.ok(row.next_attempt_at >= Date.now() + 119 * 60000, 'retry about 2 hours later');
  engine.next(a.id); engine.tick();
  assert.equal(dialsFor(l.phone), 1);
});

test('a paused campaign dials nothing', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a], status: 'paused' }); const l = addLead(c, a);
  start(a, c); engine.tick();
  assert.equal(dialsFor(l.phone), 0);
});

test('strict ownership: an agent is never given another agent\'s lead', () => {
  const a = addAgent(engine), b = addAgent(engine); const c = addCampaign(engine, { agents: [a, b] }); const lb = addLead(c, b);
  start(a, c); engine.tick();
  assert.equal(dialsFor(lb.phone), 0);
});

test('international calls are for Team Leaders only', () => {
  const a = addAgent(engine); const c = addCampaign(engine, { agents: [a] });
  signIn(engine, a, c);
  assert.throws(() => engine.intlDial(a.id, { number: '+971501234567' }), /Team Leaders/);
});
