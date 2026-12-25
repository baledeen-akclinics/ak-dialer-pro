// GSM SIM pool rules: one call per SIM, per-SIM limits, automatic blocking of failing SIMs, international SIMs kept apart.
'use strict';
const h = require('./helpers');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const gsm = require('../server/gsm');
const { db } = h;

const EP = ['gsm1-p01', 'gsm1-p02', 'gsm1-p03'];
beforeEach(() => {
  for (const ep of [...gsm.busy.keys()]) gsm.busy.delete(ep);
  db.exec('DELETE FROM calls');
  db.exec("UPDATE gsm_ports SET enabled=0, blocked=0, fail_streak=0, intl=0, owner_user_id=NULL, min_gap_sec=0, last_call_at=0, hourly_cap=25, daily_cap=150, reg_state='unknown'");
  db.prepare(`UPDATE gsm_ports SET enabled=1 WHERE endpoint IN (${EP.map(() => '?').join(',')})`).run(...EP);
});
const outCall = (ep, id) => db.prepare("INSERT INTO calls(id,direction,phone,start,port) VALUES(?,?,?,?,?)").run(id, 'out', '9800000000', Date.now(), ep);

test('one call per SIM: a busy SIM is never picked', () => {
  const picked = new Set();
  for (let i = 0; i < EP.length; i++) { const p = gsm.pickPort(); assert.ok(p, 'a free SIM'); assert.ok(!picked.has(p.endpoint)); picked.add(p.endpoint); gsm.take(p.endpoint, 'C' + i); }
  assert.equal(gsm.pickPort(), null, 'all SIMs busy → no SIM');
  gsm.release('gsm1-p02', 'connected');
  assert.equal(gsm.pickPort().endpoint, 'gsm1-p02');
});

test('disabled, blocked and unregistered SIMs are skipped', () => {
  db.prepare('UPDATE gsm_ports SET enabled=0 WHERE endpoint=?').run('gsm1-p01');
  db.prepare('UPDATE gsm_ports SET blocked=1 WHERE endpoint=?').run('gsm1-p02');
  db.prepare("UPDATE gsm_ports SET reg_state='offline' WHERE endpoint=?").run('gsm1-p03');
  assert.equal(gsm.pickPort(), null);
});

test('a SIM at its hourly limit is not used', () => {
  db.prepare('UPDATE gsm_ports SET enabled=0 WHERE endpoint<>?').run('gsm1-p01');
  db.prepare('UPDATE gsm_ports SET hourly_cap=2 WHERE endpoint=?').run('gsm1-p01');
  outCall('gsm1-p01', 'H1'); assert.equal(gsm.pickPort().endpoint, 'gsm1-p01');
  outCall('gsm1-p01', 'H2'); assert.equal(gsm.pickPort(), null);
});

test('a SIM at its daily limit is not used', () => {
  db.prepare('UPDATE gsm_ports SET enabled=0 WHERE endpoint<>?').run('gsm1-p01');
  db.prepare('UPDATE gsm_ports SET daily_cap=1 WHERE endpoint=?').run('gsm1-p01');
  outCall('gsm1-p01', 'D1'); assert.equal(gsm.pickPort(), null);
});

test('a SIM rests for its minimum gap between calls', () => {
  db.prepare('UPDATE gsm_ports SET enabled=0 WHERE endpoint<>?').run('gsm1-p01');
  db.prepare('UPDATE gsm_ports SET min_gap_sec=20 WHERE endpoint=?').run('gsm1-p01');
  gsm.take('gsm1-p01', 'G1'); gsm.release('gsm1-p01', 'connected');
  assert.equal(gsm.pickPort(), null);
});

test('the least-used SIM today is picked first', () => {
  outCall('gsm1-p01', 'L1'); outCall('gsm1-p01', 'L2'); outCall('gsm1-p02', 'L3');
  assert.equal(gsm.pickPort().endpoint, 'gsm1-p03');
});

test('a SIM is blocked automatically after repeated network failures', () => {
  const limit = 5;
  for (let i = 0; i < limit - 1; i++) { gsm.take('gsm1-p01', 'F' + i); gsm.release('gsm1-p01', 'network_failure'); }
  assert.equal(db.prepare('SELECT blocked FROM gsm_ports WHERE endpoint=?').get('gsm1-p01').blocked, 0);
  gsm.take('gsm1-p01', 'F9'); gsm.release('gsm1-p01', 'network_failure');
  assert.equal(db.prepare('SELECT blocked FROM gsm_ports WHERE endpoint=?').get('gsm1-p01').blocked, 1);
});

test('a connected call resets the failure count', () => {
  for (let i = 0; i < 3; i++) gsm.release('gsm1-p01', 'network_failure');
  gsm.release('gsm1-p01', 'connected');
  assert.equal(db.prepare('SELECT fail_streak FROM gsm_ports WHERE endpoint=?').get('gsm1-p01').fail_streak, 0);
});

test('international SIMs carry only international calls', () => {
  db.prepare('UPDATE gsm_ports SET intl=1 WHERE endpoint=?').run('gsm1-p03');
  for (let i = 0; i < 2; i++) { const p = gsm.pickPort(); assert.notEqual(p.endpoint, 'gsm1-p03'); gsm.take(p.endpoint, 'N' + i); }
  assert.equal(gsm.pickPort(), null, 'national call never takes the international SIM');
  assert.equal(gsm.pickPort({ intl: true }).endpoint, 'gsm1-p03');
});

test('a SIM dedicated to one agent carries only that agent\'s calls', () => {
  db.prepare('UPDATE gsm_ports SET enabled=0 WHERE endpoint<>?').run('gsm1-p01');
  db.prepare('UPDATE gsm_ports SET owner_user_id=77 WHERE endpoint=?').run('gsm1-p01');
  assert.equal(gsm.pickPort({ userId: 5 }), null);
  assert.equal(gsm.pickPort({ userId: 77 }).endpoint, 'gsm1-p01');
});
