// AK Dialer Pro — who may do what (permissions) and to whom (scope).
// One rule for every module: a user sees themselves + everyone below them in the reports_to tree;
// admin sees everyone; QA sees every agent and manager (read-only screens).
'use strict';
const { db } = require('./db');

const RANK = { agent: 1, manager: 2, supervisor: 3, admin: 4 };          // qa is a side role, outside the chain
const ROLES = ['agent', 'manager', 'supervisor', 'admin', 'qa'];
const PARENTS = { agent: ['manager', 'supervisor'], manager: ['supervisor', 'admin'], supervisor: ['admin'], qa: ['supervisor', 'admin'], admin: [] };
const CALLERS = ['agent', 'manager'];                                    // roles with a calling seat
const isCaller = role => CALLERS.includes(role);

const PERMS = {
  'call.make': ['agent', 'manager'],
  'call.intl': ['manager', 'admin'],
  'live.view': ['manager', 'supervisor', 'admin'],
  'live.control': ['manager', 'supervisor', 'admin'],
  'monitor.listen': ['manager', 'supervisor', 'admin'],
  'monitor.whisper': ['manager', 'supervisor', 'admin'],
  'monitor.barge': ['manager', 'supervisor', 'admin'],
  'recording.play': ['agent', 'manager', 'supervisor', 'admin', 'qa'],
  'recording.download': ['admin', 'qa'],
  'reports.view': ['agent', 'manager', 'supervisor', 'admin', 'qa'],
  'reports.export': ['manager', 'supervisor', 'admin', 'qa'],
  'leads.view': ['agent', 'manager', 'supervisor', 'admin'],
  'leads.assign': ['manager', 'supervisor', 'admin'],
  'campaigns.view': ['manager', 'supervisor', 'admin', 'qa'],
  'campaigns.edit': ['supervisor', 'admin'],
  'users.view': ['manager', 'supervisor', 'admin'],
  'users.manage': ['admin'],
  'settings.edit': ['admin'],
  'gsm.view': ['supervisor', 'admin'],
  'gsm.edit': ['admin'],
  'system.view': ['supervisor', 'admin'],
  'system.manage': ['admin'],
  'dnc.edit': ['supervisor', 'admin'],
  'dnc.remove': ['admin'],
  'messages.track': ['supervisor', 'admin', 'qa'],
  'audit.view': ['supervisor', 'admin'],
  'qa.review': ['supervisor', 'admin', 'qa'],
};
const can = (u, perm) => { if (!PERMS[perm]) throw new TypeError('Unknown permission ' + perm); return !!u && PERMS[perm].includes(u.role); };
const permsOf = u => Object.keys(PERMS).filter(p => PERMS[p].includes(u.role));

// The tree is read from the database at most every 5 s (another process, e.g. the repair tool, may change it);
// changed() makes the next read immediate and is called on every write to users.
let tree = null, readAt = 0;
function changed() { tree = null; }
function load() {
  if (tree && Date.now() - readAt < 5000) return tree;
  const rows = db.prepare('SELECT id, role, reports_to FROM users').all(); const kids = new Map();
  for (const r of rows) if (r.reports_to) { if (!kids.has(r.reports_to)) kids.set(r.reports_to, []); kids.get(r.reports_to).push(r.id); }
  tree = { rows, kids, sets: new Map() }; readAt = Date.now(); return tree;
}
function subtree(userId) {   // everyone below userId, not including userId
  const { kids } = load(); const seen = new Set([userId]); const queue = [userId];
  while (queue.length) for (const k of kids.get(queue.shift()) || []) if (!seen.has(k)) { seen.add(k); queue.push(k); }
  seen.delete(userId); return [...seen];
}
function scopeOf(u) {
  const t = load(); const key = u.role + ':' + u.id; if (t.sets.has(key)) return t.sets.get(key);
  let ids;
  if (u.role === 'admin') ids = t.rows.map(r => r.id);
  else if (u.role === 'qa') ids = [u.id, ...t.rows.filter(r => isCaller(r.role)).map(r => r.id)];
  else if (u.role === 'agent') ids = [u.id];
  else ids = [u.id, ...subtree(u.id)];
  const s = new Set(ids); t.sets.set(key, s); return s;
}
const inScope = (u, userId) => scopeOf(u).has(+userId);
// SQL condition limiting a user-id column to the scope. Ids come from the database as integers, never from the request.
const scopeSql = (u, col) => u.role === 'admin' ? '1=1' : `${col} IN (${[...scopeOf(u)].map(Number).join(',')})`;

// a lead belongs to its owner (or the agent who promised the callback); unowned leads are open to those who assign leads
function leadInScope(u, lead) {
  if (!can(u, 'leads.view')) return false; if (u.role === 'admin') return true;
  if (!lead.assigned_user_id && !lead.callback_user_id) return can(u, 'leads.assign');
  return inScope(u, lead.assigned_user_id) || inScope(u, lead.callback_user_id);
}

module.exports = { RANK, ROLES, PARENTS, CALLERS, PERMS, isCaller, can, permsOf, scopeOf, inScope, scopeSql, subtree, changed, leadInScope };
