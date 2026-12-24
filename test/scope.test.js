'use strict';
const { db, makeEngine, addAgent } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const scope = require('../server/scope');
const users = require('../server/users');
const auth = require('../server/auth');
const reports = require('../server/reports');
const { engine } = makeEngine();

const row = id => db.prepare('SELECT * FROM users WHERE id=?').get(id);
const admin = row(db.prepare("SELECT id FROM users WHERE username='admin'").get().id);
const mk = (role, reportsTo, team) => addAgent(engine, { role, isTl: role === 'manager', reportsTo, team }).id;
const sup = mk('supervisor', admin.id), sup2 = mk('supervisor', admin.id), mgr = mk('manager', sup, 'Alpha'), mgr2 = mk('manager', sup2, 'Beta');
const a1 = mk('agent', mgr, 'Alpha'), a2 = mk('agent', mgr, 'Alpha'), direct = mk('agent', sup), qa = mk('qa', admin.id);
const refused = (code, re) => e => e.code === code && re.test(e.message);

test('the demo accounts are linked into one tree with managers in place of Team Leaders', () => {
  assert.equal(db.prepare("SELECT COUNT(*) n FROM users WHERE role='agent' AND is_tl=1").get().n, 0);
  assert.ok(db.prepare("SELECT COUNT(*) n FROM users WHERE role='manager' AND username LIKE 'tl.%'").get().n >= 7);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM users WHERE username NOT LIKE 't.%' AND role IN ('manager','supervisor','qa') AND reports_to IS NULL").get().n, 0);
});

test('each role sees exactly the people below it', () => {
  const ids = id => [...scope.scopeOf(row(id))].sort((x, y) => x - y);
  assert.deepEqual(ids(a1), [a1]);
  assert.deepEqual(ids(mgr), [mgr, a1, a2].sort((x, y) => x - y));
  assert.deepEqual(ids(sup), [sup, mgr, a1, a2, direct].sort((x, y) => x - y));
  assert.equal(scope.scopeOf(admin).size, db.prepare('SELECT COUNT(*) n FROM users').get().n);
  assert.ok(scope.inScope(row(qa), a1) && scope.inScope(row(qa), mgr2) && !scope.inScope(row(qa), sup));
});

test('reports are limited to the scope', () => {
  const q = { from: Date.now() - 1000, to: Date.now(), scope: [...scope.scopeOf(row(mgr))] };
  const names = reports.users(q).map(r => r.name).sort();
  assert.deepEqual(names, [mgr, a1, a2].map(id => row(id).name).sort());
});

test('moving an agent changes who sees them at once, and the team follows the manager', () => {
  users.move([a2], mgr2, admin);
  assert.ok(!scope.inScope(row(mgr), a2) && scope.inScope(row(mgr2), a2));
  assert.equal(row(a2).team, 'Beta');
  users.move([a2], mgr, admin);
});

test('a bulk move is all or nothing', () => {
  assert.throws(() => users.move([a1, sup], mgr2, admin), refused(409, /must report to/));
  assert.equal(row(a1).reports_to, mgr);
});

test('the hierarchy rules are enforced', () => {
  assert.throws(() => users.save({ id: a1, reports_to: a2 }, admin), refused(409, /must report to/));
  assert.throws(() => users.save({ id: mgr, reports_to: mgr }, admin), refused(409, /./));
  assert.throws(() => users.save({ id: mgr, active: 0 }, admin), refused(409, /Move their 2 people/));
  assert.throws(() => users.save({ id: mgr, role: 'qa', reports_to: sup }, admin), refused(409, /Move their/));
  assert.throws(() => users.save({ id: admin.id, active: 0 }, admin), refused(409, /only admin/));
  assert.throws(() => users.save({ id: a1, extension: row(a2).extension }, admin), refused(409, /already used/));
});

test('nobody is disabled in the middle of a call', () => {
  const was = auth.hooks.isBusy; auth.hooks.isBusy = id => id === a1;
  try { assert.throws(() => users.save({ id: a1, active: 0 }, admin), refused(409, /on a call/)); } finally { auth.hooks.isBusy = was; }
});

test('a disabled account leaves the floor and loses its sessions', () => {
  const id = mk('agent', mgr, 'Alpha');
  db.prepare("INSERT INTO sessions(token,user_id,created_at,last_seen) VALUES('tok-x',?,?,?)").run(id, Date.now(), Date.now());
  users.save({ id, active: 0 }, admin); engine.loadAgents();
  assert.equal(auth.sessionUser('tok-x'), null); assert.ok(!engine.agents.has(id));
});

test('CSV import links people to their manager and reports bad rows', () => {
  const r = users.importCsv('email,name,role,manager_email,team,extension\nboss@example.com,New Boss,manager,sup1,Gamma,\nnew@example.com,New Agent,agent,boss@example.com,,\nbad@example.com,Bad Row,agent,nobody@example.com,,', admin);
  assert.equal(r.added, 2); assert.match(r.rows[2].error, /not found/);
  const n = db.prepare("SELECT * FROM users WHERE email='new@example.com'").get();
  assert.equal(n.team, 'Gamma'); assert.equal(n.auth_source, 'crm'); assert.equal(n.pass_hash, null); assert.equal(r.rows[1].password, undefined);
});
