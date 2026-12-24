// AK Dialer Pro — user accounts and the reports_to tree (Agent → Manager → Supervisor → Admin, plus QA).
'use strict';
const crypto = require('node:crypto');
const { db, getSetting, audit, hashPassword } = require('./db');
const { HttpError } = require('./http-error');
const auth = require('./auth');
const scope = require('./scope');
const { ROLES, PARENTS, scopeSql } = scope;

const get = id => db.prepare('SELECT * FROM users WHERE id=?').get(+id || 0);
const COLS = 'id,username,email,name,role,reports_to,team,extension,crm_user_id,auth_source,wa_number,is_tl,active,must_change,last_login_at,created_at';
const ORDER = "ORDER BY CASE role WHEN 'admin' THEN 0 WHEN 'supervisor' THEN 1 WHEN 'qa' THEN 2 WHEN 'manager' THEN 3 ELSE 4 END, name";
const s = v => String(v ?? '').trim();
const bad = m => { throw new HttpError(400, m); };
const conflict = m => { throw new HttpError(409, m); };
const plural = n => n === 1 ? '1 person' : n + ' people';

function listUsers(viewer, q = {}) {
  let sql = `SELECT ${COLS} FROM users WHERE ${scopeSql(viewer, 'id')}`; const p = [];
  if (q.role) { sql += ' AND role=?'; p.push(q.role); }
  if (q.active !== undefined && q.active !== '') { sql += ' AND active=?'; p.push(+q.active ? 1 : 0); }
  if (q.q) { sql += ' AND (name LIKE ? OR username LIKE ? OR email LIKE ?)'; p.push(...Array(3).fill('%' + q.q + '%')); }
  return db.prepare(`${sql} ${ORDER}`).all(...p).map(u => Object.assign(u, { crm_linked: auth.crmLinked(u) }));
}
// names only, for filters and pickers
const people = viewer => db.prepare(`SELECT id,name,role,team,active FROM users WHERE ${scopeSql(viewer, 'id')} ${ORDER}`).all();

function checkParent(role, parentId, selfId) {
  if (!parentId) return null;
  const p = get(parentId);
  if (!p || !p.active) bad('"Reports to" must be an active user');
  if (!PARENTS[role].includes(p.role)) conflict(role === 'admin' ? 'An admin does not report to anyone' : `${role === 'qa' ? 'QA' : role[0].toUpperCase() + role.slice(1)} must report to a ${PARENTS[role].join(' or ')}`);
  for (let x = p, n = 0; x; x = x.reports_to ? get(x.reports_to) : null) if (x.id === selfId || ++n > 50) conflict('That would make a circle in the hierarchy');
  return p;
}
function usable(id) { if (auth.hooks.isBusy(id)) conflict('They are on a call — try again when it has ended'); }

// create (no id) or change a user; fields left out keep their value
function save(b, by) {
  const prev = b.id ? get(b.id) : null; if (b.id && !prev) throw new HttpError(404, 'User not found');
  const val = (k, d = null) => b[k] !== undefined ? b[k] : prev ? prev[k] : d;
  const role = s(val('role', 'agent')).toLowerCase(); if (!ROLES.includes(role)) bad('Invalid role');
  const name = s(val('name')); if (!name) bad('Name is required');
  const email = s(val('email')).toLowerCase() || null; if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) bad('Email is not valid');
  const source = s(val('auth_source', email && !b.password ? 'crm' : 'local')); if (!['crm', 'local'].includes(source)) bad('Invalid sign-in type');
  if (source === 'crm' && !email) bad('CRM sign-in needs the person’s CRM email');
  let username = s(val('username')).toLowerCase();
  if (!username || (source === 'crm' && prev && username === prev.email)) username = email || '';
  if (!/^[a-z0-9._%+@-]{3,80}$/.test(username)) bad('Username: at least 3 letters or numbers');
  for (const x of new Set([username, email].filter(Boolean))) if (db.prepare('SELECT 1 FROM users WHERE (username=? OR email=?) AND id<>?').get(x, x, prev ? prev.id : 0)) conflict(`${x} is already used by another user`);
  const active = +val('active', 1) ? 1 : 0;
  const ext = s(val('extension')) || null;
  if (ext && !/^\d{3,6}$/.test(ext)) bad('Extension: 3–6 digits');
  if (ext && active && db.prepare('SELECT 1 FROM users WHERE extension=? AND active=1 AND id<>?').get(ext, prev ? prev.id : 0)) conflict(`Extension ${ext} is already used by another user`);
  const crmId = +val('crm_user_id') || null;
  if (crmId && db.prepare('SELECT 1 FROM users WHERE crm_user_id=? AND id<>?').get(crmId, prev ? prev.id : 0)) conflict(`CRM user ID ${crmId} is already linked to another user`);
  const wa = s(val('wa_number')).replace(/\D/g, '').slice(-10) || null; if (wa && wa.length !== 10) bad('WhatsApp number: 10 digits');

  const parentId = +val('reports_to') || null;
  // an unchanged manager is not re-checked while disabling someone: their manager may have left already
  const parent = !prev || prev.reports_to !== parentId || prev.role !== role ? checkParent(role, parentId, prev && prev.id) : get(parentId);
  let team = s(val('team')) || null;
  if (parent && parent.role === 'manager' && (!prev || prev.reports_to !== parentId) && (!team || (prev && team === prev.team))) team = parent.team;

  if (prev) {
    if (prev.role === 'admin' && prev.auth_source === 'local' && prev.active && (role !== 'admin' || source !== 'local' || !active)
      && !db.prepare("SELECT 1 FROM users WHERE role='admin' AND auth_source='local' AND active=1 AND id<>?").get(prev.id)) conflict('This is the only admin who can sign in when the CRM is down — add another local admin first');
    const roleChanged = prev.role !== role, off = prev.active && !active;
    if (roleChanged || off) {
      usable(prev.id);
      const reports = db.prepare('SELECT role FROM users WHERE reports_to=? AND active=1').all(prev.id);
      const stuck = off ? reports : reports.filter(r => !PARENTS[r.role].includes(role));
      if (stuck.length) conflict(`Move their ${plural(stuck.length)} to someone else first`);
    }
  }
  const becomesLocal = source === 'local' && (!prev || (prev.auth_source !== 'local' && !prev.pass_hash) || b.password);
  if (becomesLocal && s(b.password).length < 8) bad('Initial password: 8+ characters');
  const keepHash = prev && (source === 'local' || String(getSetting('break_glass_users') || '').split(',').map(s).includes(username));
  const hash = becomesLocal ? hashPassword(s(b.password)) : keepHash ? prev.pass_hash : null;
  const mustChange = becomesLocal ? 1 : source === 'crm' ? 0 : prev.must_change;

  const v = { username, email, name, role, reports_to: parentId, team, is_tl: role === 'manager' ? 1 : 0, extension: ext, crm_user_id: crmId, auth_source: source, pass_hash: hash, must_change: mustChange, active, wa_number: wa, updated_at: Date.now() };
  const keys = Object.keys(v); let id;
  if (prev) {
    id = prev.id;
    db.prepare(`UPDATE users SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => v[k]), id);
    if (role === 'manager' && prev.team && team !== prev.team) db.prepare('UPDATE users SET team=? WHERE reports_to=? AND team=?').run(team, id, prev.team);   // renamed team
  } else id = Number(db.prepare(`INSERT INTO users(${keys.join(',')},created_at) VALUES(${keys.map(() => '?').join(',')},?)`).run(...keys.map(k => v[k]), Date.now()).lastInsertRowid);
  scope.changed();

  const changed = prev ? keys.filter(k => !['updated_at', 'pass_hash', 'is_tl', 'must_change'].includes(k) && prev[k] !== v[k]) : [];
  if (!prev) audit(by.id, 'user-created', { id, username, role });
  else if (changed.length) audit(by.id, 'user-updated', { id, fields: changed });
  if (changed.includes('role')) audit(by.id, 'role-changed', { id, from: prev.role, to: role });
  if (changed.includes('reports_to')) audit(by.id, 'user-moved', { id, from: prev.reports_to, to: parentId });
  if (changed.includes('active') && !active) audit(by.id, 'user-deactivated', { id });
  if (changed.some(k => ['auth_source', 'crm_user_id'].includes(k))) auth.dropTokens(id);
  if (changed.some(k => ['role', 'active', 'auth_source'].includes(k))) auth.logoutAll(id);   // a fresh sign-in picks up the new rights
  return id;
}

function move(ids, parentId, by) {   // all or nothing
  if (!Array.isArray(ids) || !ids.length) bad('Choose at least one user');
  const list = [...new Set(ids.map(Number))].map(id => get(id) || bad('User not found'));
  for (const u of list) checkParent(u.role, parentId, u.id);
  for (const u of list) if (u.reports_to !== (+parentId || null)) save({ id: u.id, reports_to: +parentId || null }, by);
  return list.length;
}

function resetPassword(id, password, by) {
  const u = get(id); if (!u) throw new HttpError(404, 'User not found');
  if (u.auth_source !== 'local') bad('This person signs in with their CRM password — reset it in the CRM');
  if (s(password).length < 8) bad('8+ characters');
  db.prepare('UPDATE users SET pass_hash=?, must_change=1 WHERE id=?').run(hashPassword(s(password)), u.id);
  audit(by.id, 'password-reset', { id: u.id }); auth.logoutAll(u.id);
}

// CSV: name + (email or username) required; role, manager_email, team, extension, crm_user_id, wa_number, password optional.
// A row with an email and no password signs in with the CRM; otherwise it is a local account with a temporary password.
function importCsv(csv, by) {
  const lines = String(csv || '').replace(/\r/g, '').split('\n').filter(l => l.trim()); if (lines.length < 2) bad('Paste a header row and at least one user');
  const split = l => { const out = []; let cur = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === ',' && !q) { out.push(cur.trim()); cur = ''; } else cur += ch; } out.push(cur.trim()); return out; };
  const head = split(lines[0].toLowerCase()); if (!head.includes('name') || !(head.includes('email') || head.includes('username'))) bad('The header row needs at least: email,name (or username,name)');
  const rows = lines.slice(1).map(l => { const v = split(l); const g = k => head.includes(k) ? v[head.indexOf(k)] || '' : '';
    const label = g('email') || g('username');
    try {
      const boss = g('manager_email').toLowerCase(); const parent = boss ? db.prepare('SELECT id FROM users WHERE email=? OR username=?').get(boss, boss) : null;
      if (boss && !parent) bad(`manager ${boss} not found (list managers before their agents)`);
      const local = !g('email') || !!g('password'); const password = local ? g('password') || 'Ak' + crypto.randomBytes(4).toString('hex') + '@1' : undefined;
      const role = (g('role') || 'agent').toLowerCase();
      save({ username: g('username'), email: g('email'), name: g('name'), role: role === 'agent' && /^(1|y|yes|true)$/i.test(g('team_leader')) ? 'manager' : role, reports_to: parent && parent.id, team: g('team'), extension: g('extension'), crm_user_id: g('crm_user_id'), wa_number: g('wa_number'), auth_source: local ? 'local' : 'crm', password }, by);
      return { username: label, name: g('name'), ok: true, password };
    } catch (e) { if (!(e instanceof HttpError)) throw e; return { username: label, ok: false, error: e.message }; }
  });
  const added = rows.filter(r => r.ok).length; audit(by.id, 'users-imported', { added, failed: rows.length - added });
  return { added, rows };
}

// active people in the viewer's scope as nested nodes; stateOf(id) adds the live state
function orgTree(viewer, stateOf) {
  const nodes = new Map(db.prepare(`SELECT id,name,role,team,reports_to FROM users WHERE active=1 AND ${scopeSql(viewer, 'id')} ${ORDER}`).all().map(u => [u.id, Object.assign(u, { state: stateOf(u.id), children: [] })]));
  const roots = []; for (const n of nodes.values()) (nodes.has(n.reports_to) ? nodes.get(n.reports_to).children : roots).push(n);
  return roots;
}
const teamsOf = viewer => db.prepare(`SELECT DISTINCT team FROM users WHERE active=1 AND role IN ('agent','manager') AND COALESCE(team,'')<>'' AND ${scopeSql(viewer, 'id')} ORDER BY team`).all().map(r => r.team);

module.exports = { listUsers, people, save, move, resetPassword, importCsv, orgTree, teamsOf };
