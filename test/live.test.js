// Module 3: Idle and Offline, today's numbers, who changed a state, stored alerts.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, S, Engine, makeEngine, addAgent, addCampaign, addLead, signIn } = h;
const live = require('../server/live');
const { engine } = makeEngine(), shown = a => engine.snapshot().agents.find(x => x.id === a.id).display;
const desk = () => { const a = addAgent(engine), c = addCampaign(engine, { agents: [a] }); signIn(engine, a, c); return { a, c }; };

test('Idle: no activity for the set time, kept as its own time segment, ended by any activity', () => {
  const { a } = desk(); assert.equal(shown(a), 'available'); engine.alertsTick(); assert.equal(a.reason, null);
  a.lastActivity = Date.now() - 6 * 60000; engine.alertsTick(); assert.equal(shown(a), 'idle'); assert.equal(a.state, S.IDLE, 'still able to take calls');
  engine.activity(a.id); assert.equal(shown(a), 'available'); assert.deepEqual(db.prepare('SELECT reason FROM agent_events WHERE user_id=? ORDER BY id').all(a.id).map(r => r.reason), [null, 'idle', null]);
});
test('Offline shows at once when the browser is gone, but never hides a call in progress', () => {
  const { a, c } = desk(), l = addLead(c, a); a.online = 0; assert.equal(shown(a), 'offline'); a.online = 1;
  const call = engine.manualDial(a.id, { leadId: l.id }); assert.equal(shown(a), 'ringing'); engine.onAnswered(call.id); a.online = 0; assert.equal(shown(a), 'on_call');
  engine.autoLogout(a); assert.equal(a.state, S.TALK, 'the call goes on'); engine.onRemoteHangup(call.id); engine.autoLogout(a); assert.equal(shown(a), 'logged_out');
});
test('today’s numbers come from the records, so a restart changes nothing', async () => {
  const { a, c } = desk(), l = addLead(c, a), call = engine.manualDial(a.id, { leadId: l.id }); engine.onAnswered(call.id); engine.calls.get(call.id).connect -= 65000; engine.hangup(a.id);
  db.prepare('UPDATE calls SET talk_sec=65 WHERE id=?').run(call.id); const t = Date.now; Date.now = () => t() + 6000; try { assert.deepEqual({ ...live.todayOf(a.id) }, { calls: 1, connected: 1, talk: 65, brk: 0 }); } finally { Date.now = t; }
});
test('a state changed by a manager keeps who did it', () => {
  const { a } = desk(); engine.forced(77, () => engine.pause(a.id, 'Meeting with TL')); engine.ready(a.id);
  assert.deepEqual(db.prepare('SELECT state, by_user_id b FROM agent_events WHERE user_id=? ORDER BY id').all(a.id).map(r => [r.state, r.b]), [['IDLE', null], ['BREAK', 77], ['IDLE', null]]);
});
test('alerts survive a restart and are acknowledged once, by someone who may see them', () => {
  const { a } = desk(); engine.alert('t1', a, 'warn', 'Something'); engine.alert('t1', a, 'warn', 'Something'); const x = engine.alerts.find(y => y.key === 't1'); assert.equal(db.prepare("SELECT COUNT(*) n FROM alerts WHERE key='t1'").get().n, 1);
  assert.throws(() => live.ack(engine, { id: 1, name: 'M' }, x.id, () => false), /Not in your team/); const boss = db.prepare("SELECT id,name FROM users WHERE role='admin'").get(); live.ack(engine, boss, x.id, () => true); assert.equal(x.ackBy, boss.name);
  const again = new Engine(); assert.equal(again.alerts.find(y => y.key === 't1').ackBy, boss.name);
});
test('the CRM feed is off without a key and refuses a wrong one', () => {
  const call = k => live.ext({ headers: k ? { authorization: 'Bearer ' + k } : {} }, engine), old = process.env.AKD_EXT_API_KEY; delete process.env.AKD_EXT_API_KEY; assert.throws(() => call('x'), /Not found/);
  process.env.AKD_EXT_API_KEY = 'k'.repeat(32); try { assert.throws(() => call(), /Wrong key/); assert.throws(() => call('k'.repeat(31)), /Wrong key/); assert.deepEqual(Object.keys(call('k'.repeat(32))[0]).sort(), ['crm_user_id', 'display_state', 'name', 'on_call', 'since', 'state']); } finally { if (old === undefined) delete process.env.AKD_EXT_API_KEY; else process.env.AKD_EXT_API_KEY = old; }
});
