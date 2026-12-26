// Leads: creating, editing, the history of changes, and the link to the CRM lead that lets a call log reach the CRM.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, makeEngine, addAgent, addCampaign, addLead, signIn } = h;
const leads = require('../server/leads');

const { engine, driver } = makeEngine(); driver.originateAgentFirst = () => {};
const user = a => db.prepare('SELECT * FROM users WHERE id=?').get(a.id), row = id => leads.get(id);
const fields = id => db.prepare('SELECT field FROM lead_history WHERE lead_id=? ORDER BY id').all(id).map(r => r.field);
const a = addAgent(engine), other = addAgent(engine), camp = addCampaign(engine, { agents: [a] }), foreign = addCampaign(engine, { agents: [other] }); signIn(engine, a, camp);

test('a new lead belongs to its creator; bad input, duplicates and do-not-call numbers are refused', () => {
  const l = leads.create(user(a), { name: ' Meera Shah ', phone: '091234 50001'.replace(' ', ''), campaign_id: camp.id, notes: 'Prefers evenings' });
  assert.deepEqual([l.name, l.phone, l.assigned_user_id, l.status, l.notes], ['Meera Shah', '9123450001', a.id, 'new', 'Prefers evenings']); assert.deepEqual(fields(l.id), ['created']);
  const make = b => () => leads.create(user(a), Object.assign({ name: 'X Y', phone: '9123450002', campaign_id: camp.id }, b));
  assert.throws(make({ phone: '+91 91234 50001' }), /already have a lead/); assert.throws(() => leads.create(user(other), { name: 'X', phone: '9123450001', campaign_id: foreign.id }), /already a lead of Test Agent/);
  assert.throws(make({ phone: '12345' }), /10-digit/); assert.throws(make({ phone: '98XXXXXX10' }), /10-digit/); assert.throws(make({ name: ' ' }), /name/); assert.throws(make({ name: 'Inbound caller' }), /name/);
  assert.throws(make({ campaign_id: foreign.id }), /your campaigns/); assert.throws(make({ campaign_id: '' }), /Choose a campaign/);
  db.prepare("INSERT INTO dnc(phone) VALUES('9123450003')").run(); assert.throws(make({ phone: '9123450003' }), /Do-Not-Call/);
});
test('an edit changes only what was sent and keeps the old value', () => {
  const l = addLead(camp, a, { name: 'Old Name' }); const n = leads.update(user(a), l, { name: 'New Name', city: 'Pune', phone: '9999999999', grade: 9 }, false);
  assert.deepEqual([n.name, n.city, n.phone, n.grade, n.status], ['New Name', 'Pune', l.phone, l.grade, 'new']);
  const f = leads.form(user(a), n).history; assert.deepEqual(f.map(x => [x.what, x.from, x.to]), [['City', null, 'Pune'], ['Name', 'Old Name', 'New Name']]);
  leads.update(user(a), n, { name: 'New Name', city: 'Pune' }, false); assert.equal(fields(l.id).length, 2, 'nothing changed: nothing recorded');
  assert.throws(() => leads.update(user(a), n, { campaign_id: foreign.id }, false), /your campaigns/);
});
test('an unknown caller becomes a lead during the call, and the wrap-up works on it', () => {
  const inb = addCampaign(engine, { type: 'inbound', agents: [a] }); db.prepare("UPDATE campaigns SET inbound_did='01610009999' WHERE id=?").run(inb.id); engine.loadCampaigns();
  const id = engine.onInbound({ callId: 'n1', phone: '9123450010', did: '01610009999' }); engine.tick(); engine.answerInbound(a.id); const call = engine.calls.get(id), l = row(call.lead.id);
  const n = leads.update(user(a), l, { name: 'Kiran Bose', source: 'Referral' }, true); assert.deepEqual([n.name, n.assigned_user_id, n.status], ['Kiran Bose', a.id, 'inbound']); assert.equal(fields(l.id)[0], 'created');
  engine.hangup(a.id); engine.dispose(a.id, { statusId: 4, comment: 'Will send photos', followup: new Date(Date.now() + 86400000 + 19800000).toISOString().slice(0, 10) + ' 11:00' });
  const end = row(l.id); assert.deepEqual([end.name, end.source, end.status, end.grade], ['Kiran Bose', 'Referral', 'retry', 4]);
  const late = addLead(inb, null, { name: 'Inbound caller', status: 'inbound' }); assert.equal(leads.update(user(a), late, { name: 'After The Call' }, false).status, 'new');
});
test('the CRM link is set once and never replaced', () => {
  const l = addLead(camp, null, { name: 'Inbound caller' }), n = leads.linkCrm(l, { id: 501, name: 'Dev Anand' }, a.id); assert.deepEqual([n.crm_lead_id, n.name], [501, 'Dev Anand']);
  assert.equal(leads.linkCrm(n, { id: 502, name: 'Else' }, a.id).crm_lead_id, 501);
});
test('a Today Calling row keeps its CRM id on the call', () => {
  const r = { id: 700, name: 'Lata Iyer', mobile: '9123450020', procedure_category: { id: 1, name: 'Hair Transplant' }, lead_source: 'Website', lead_status: { id: 3 } };
  const l = leads.fromCrm(user(a), r, camp.id); assert.deepEqual([l.crm_lead_id, l.name, l.procedure, l.source, l.grade], [700, 'Lata Iyer', 'Hair Transplant', 'Website', 3]); assert.equal(leads.fromCrm(user(a), r, camp.id).id, l.id, 'not added twice');
  const known = addLead(camp, a, { phone: '9123450021' }); assert.equal(leads.fromCrm(user(a), { id: 701, name: 'Z', mobile: '+919123450021' }, camp.id).id, known.id); assert.equal(row(known.id).crm_lead_id, 701);
  assert.ok(leads.isPhone('+91 91234 50020') && leads.isPhone('09123450020')); for (const p of ['+4412345678', '98781*****', '', null]) assert.ok(!leads.isPhone(p), String(p));
  assert.equal(engine.manualDial(a.id, { leadId: l.id }).lead.crm_lead_id, 700);
});
