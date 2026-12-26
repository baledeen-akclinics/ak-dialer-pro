// Calling a CRM patient by lead id: the hidden number is only shown, and the real one is known only while the call is placed.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { db, makeEngine, addAgent, addCampaign, addLead, signIn } = h;
const leads = require('../server/leads'), crmDial = require('../server/crm-dial'), { AsteriskDriver } = require('../server/telephony/asterisk');

const { engine, driver } = makeEngine(); driver.originateAgentFirst = o => driver.originated.push(o);
const user = a => db.prepare('SELECT * FROM users WHERE id=?').get(a.id), row = (id, mobile = '98781*****') => ({ id, name: 'Patient ' + id, mobile });
const setup = () => { const a = addAgent(engine), c = addCampaign(engine, { agents: [a] }); signIn(engine, a, c); return { a, c }; };
const wait = () => new Promise(r => setTimeout(r, 30)), dnc = p => db.prepare('INSERT INTO dnc(phone) VALUES(?)').run(p);
const NUMBER = '9123460001';

test('two patients with the same hidden digits stay two people', () => {
  const { a, c } = setup(), x = leads.fromCrm(user(a), row(801), c.id), y = leads.fromCrm(user(a), row(802), c.id);
  assert.notEqual(x.id, y.id); assert.deepEqual([x.phone, x.phone_masked, x.crm_lead_id, y.phone], ['#801', '98781*****', 801, '#802']); assert.equal(leads.fromCrm(user(a), row(801), c.id).id, x.id, 'not added twice');
  const call = engine.manualDial(a.id, { leadId: x.id }); assert.deepEqual([call.phone, driver.originated.at(-1).crmLeadId, driver.originated.at(-1).userId], ['#801', 801, a.id]);
  const b = addAgent(engine); signIn(engine, b, c); assert.throws(() => engine.manualDial(b.id, { leadId: x.id }), /already in progress/); assert.ok(engine.manualDial(b.id, { leadId: y.id }), 'the other patient can be called');
  dnc('#803'); const z = leads.fromCrm(user(a), row(803), c.id), d = setup(); assert.throws(() => engine.manualDial(d.a.id, { leadId: z.id }), /Do-Not-Call/);
  assert.throws(() => leads.fromCrm(user(a), row(804, '+97150*****'), c.id), /International/);
});
test('do-not-call holds for every lead of the same CRM patient', () => {
  const { a, c } = setup(); addLead(c, null, { phone: '9123460050' }); db.prepare("UPDATE leads SET crm_lead_id=810, status='archived' WHERE phone='9123460050'").run(); dnc('9123460050');
  const l = leads.fromCrm(user(a), row(810), c.id); assert.equal(l.phone, '#810'); assert.throws(() => engine.manualDial(a.id, { leadId: l.id }), /Do-Not-Call/);
});
test('never dialled ahead for whoever is free', () => {
  const { a, c } = setup(), l = leads.fromCrm(user(a), row(815), c.id); assert.equal(engine.dialLead(l, c.id, null, 'predictive'), null);
  assert.ok(!engine.pickLeads(engine.camp.get(c.id).c, 10, [a.id], false).some(x => x.id === l.id));
});
test('when the patient rings us, both leads become one, with their own agent, follow-up and calls', () => {
  const { a, c } = setup(), old = leads.fromCrm(user(a), row(820), c.id); db.prepare("UPDATE leads SET status='retry', followup_at='2027-01-02 11:00', notes='Prefers evenings' WHERE id=?").run(old.id);
  db.prepare("INSERT INTO calls(id,lead_id,phone,start) VALUES('old-1',?,'#820',1)").run(old.id);
  const inb = addLead(c, null, { name: 'Inbound caller', status: 'inbound', phone: '9123460020' });
  const n = leads.linkCrm(inb, { id: 820, name: 'Patient 820' }, a.id); assert.deepEqual([n.phone, n.assigned_user_id, n.status, n.followup_at, n.notes, n.name], ['9123460020', a.id, 'retry', '2027-01-02 11:00', 'Prefers evenings', 'Patient 820']);
  assert.equal(leads.get(old.id).status, 'archived'); assert.equal(db.prepare("SELECT lead_id l FROM calls WHERE id='old-1'").get().l, n.id);
  assert.equal(leads.fromCrm(user(a), row(820), c.id).id, n.id, 'the known number is used from now on');
});
test('Asterisk: refused until the CRM offers it; then the number goes to the gateway only', async t => {
  const sent = [], ast = new AsteriskDriver(); ast.connect = () => {}; ast.api = async (m, p) => { sent.push(decodeURIComponent(p)); return { id: 'b' }; };
  const old = engine.driver; engine.driver = ast; ast.attach(engine); t.after(() => { engine.driver = old; crmDial.connect(null); });
  const { a, c } = setup(), l = leads.fromCrm(user(a), row(830), c.id), dialled = () => sent.filter(p => p.includes('endpoint=PJSIP/') && !p.includes('-agent'));
  assert.throws(() => engine.manualDial(a.id, { leadId: l.id }), /cannot place calls by lead ID yet/); assert.equal(sent.length, 0); assert.equal(leads.get(l.id).attempts, 0);
  const asked = []; crmDial.connect(async q => { asked.push(q); return '+91 ' + NUMBER; });
  const place = () => { const k = engine.manualDial(a.id, { leadId: l.id }); return ast.originate({ callId: k.id, phone: k.phone, crmLeadId: 830, userId: a.id }).then(() => k); };
  const k = await place(); assert.deepEqual(asked, [{ crmLeadId: 830, userId: a.id }]); assert.equal(dialled().length, 1); assert.ok(dialled()[0].includes(NUMBER));
  const stored = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().filter(x => JSON.stringify(db.prepare(`SELECT * FROM "${x.name}"`).all()).includes(NUMBER)).map(x => x.name); assert.deepEqual(stored, [], 'the number is saved nowhere');
  engine.onAgentLeg(k.id, false);
  // the agent cancels while the CRM is still answering: nobody is called
  sent.length = 0; let give; crmDial.connect(() => new Promise(r => { give = r; })); const p = place(); await wait(); engine.finishUnconnected(engine.calls.get(engine.agents.get(a.id).callId), 'cancelled', { uncounted: true }); give(NUMBER); await p; assert.equal(dialled().length, 0);
  // no number: not an attempt, no mark against the SIM, and the agent is told
  crmDial.connect(async () => { throw new Error('down ' + NUMBER); }); await place(); const s = engine.agents.get(a.id); assert.equal(dialled().length, 0); assert.equal(s.failed.result, 'crm_no_number'); assert.equal(s.callId, null); assert.equal(leads.get(l.id).attempts, 0);
  // the real number is on the list
  dnc(NUMBER); crmDial.connect(async () => NUMBER); await place(); assert.equal(dialled().length, 0); assert.equal(engine.agents.get(a.id).failed.result, 'crm_dnc'); assert.equal(leads.get(l.id).status, 'dnc'); assert.throws(() => engine.manualDial(a.id, { leadId: l.id }), /Do-Not-Call/);
});
