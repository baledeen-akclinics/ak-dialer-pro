// Secrets come from the environment; no account is created with a well-known password.
'use strict';
const h = require('./helpers');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { db, dbm } = h;

test('an environment variable overrides the saved setting, and unsetting it restores the setting', () => {
  dbm.setSetting('ari_pass', 'from-settings');
  process.env.AKD_ARI_PASS = 'from-env';
  assert.equal(dbm.getSetting('ari_pass'), 'from-env');
  delete process.env.AKD_ARI_PASS;
  assert.equal(dbm.getSetting('ari_pass'), 'from-settings');
});

test('there is no built-in ARI password', () => {
  db.prepare("DELETE FROM settings WHERE key='ari_pass'").run();
  assert.equal(dbm.getSetting('ari_pass'), '');
});

test('every account created on first start must change its password, and none uses an old default', () => {
  const users = db.prepare('SELECT username, role, is_tl, pass_hash, must_change FROM users').all();
  assert.ok(users.length >= 60);
  const OLD = ['Admin@2026', 'Super@2026', 'Quality@2026', 'Agent@2026', 'Leader@2026'];
  const admin = users.find(u => u.username === 'admin');
  for (const pw of OLD) assert.equal(dbm.checkPassword(pw, admin.pass_hash), false, 'admin must not use ' + pw);
  assert.ok(dbm.checkPassword(process.env.AKD_INITIAL_PASSWORD, admin.pass_hash));
  assert.deepEqual(users.filter(u => !u.must_change).map(u => u.username), []);
});

test('the source code and README contain no default passwords', () => {
  const root = path.join(__dirname, '..');
  const files = ['README.md', ...['server', 'public', 'install'].flatMap(d => fs.readdirSync(path.join(root, d), { recursive: true }).map(f => path.join(d, f)))]
    .filter(f => /\.(js|md|sh|ps1|bat|html)$/.test(f));
  const OLD = /(Admin|Super|Quality|Agent|Leader)@2026/;
  // upgrade.js lists the old defaults on purpose, to find accounts that still use them
  const hits = files.filter(f => !f.endsWith(path.join('server', 'upgrade.js')) && OLD.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(hits, []);
});
