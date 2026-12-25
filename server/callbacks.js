// Missed-call callbacks: every patient who rang and did not reach us, until somebody reaches them.
// One open entry per phone number; it closes by itself when we talk to that number, in either direction.
'use strict';
const { db, audit } = require('./db');
const { scopeSql, inScope } = require('./scope');
const { HttpError } = require('./http-error');

const REASONS = ['reached_other_way', 'wrong_number', 'spam', 'duplicate', 'other'];
const STRANGERS = ['Inbound caller', 'New contact'];   // names the dialer gives to numbers it does not know
const last10 = p => String(p || '').replace(/\D/g, '').slice(-10);
const openRow = phone => db.prepare("SELECT * FROM callbacks WHERE phone=? AND status IN ('pending','attempted')").get(last10(phone));
const activeCaller = id => id && db.prepare("SELECT id FROM users WHERE id=? AND active=1 AND role IN ('agent','manager')").get(id) ? id : null;
const priorityOf = campaignId => { const c = campaignId && db.prepare('SELECT priority_agents p FROM campaigns WHERE id=?').get(campaignId); return String(c && c.p || '').split(',').map(Number).filter(activeCaller); };

function missed(c) {
  const phone = last10(c.phone), t = Date.now(); if (phone.length < 8) return null;   // number withheld: nobody to call back
  const old = openRow(phone);
  if (old) { db.prepare("UPDATE callbacks SET missed_count=missed_count+1, last_missed_at=?, status='pending' WHERE id=?").run(t, old.id); return old.id; }
  const l = c.lead ? db.prepare('SELECT assigned_user_id a, callback_user_id b FROM leads WHERE id=?').get(c.lead.id) || {} : {};
  const owner = activeCaller(l.b) || activeCaller(l.a) || priorityOf(c.campaignId)[0] || null;   // nobody: it waits in the managers' list
  return Number(db.prepare('INSERT INTO callbacks(phone,lead_id,campaign_id,owner_user_id,first_missed_at,last_missed_at,due_at,source_call_id) VALUES(?,?,?,?,?,?,?,?)').run(phone, c.lead ? c.lead.id : null, c.campaignId || null, owner, t, t, t, c.id).lastInsertRowid);
}
function attempt(phone) { const r = openRow(phone); if (!r) return null; db.prepare("UPDATE callbacks SET attempts=attempts+1, last_attempt_at=?, status='attempted' WHERE id=?").run(Date.now(), r.id); return r.id; }
// the patient's phone never rang (our softphone did not answer): not an attempt
function unattempt(id) { db.prepare("UPDATE callbacks SET attempts=MAX(0,attempts-1), status=CASE WHEN attempts<=1 THEN 'pending' ELSE status END WHERE id=? AND status='attempted'").run(id); }
function reached(phone, userId) { const r = openRow(phone); if (r) db.prepare("UPDATE callbacks SET status='connected', close_reason='reached', closed_by=?, closed_at=? WHERE id=?").run(userId || null, Date.now(), r.id); }

// open entries, and those finished since `from`, for the people below this user
function list(u, from) {
  const mine = u.role === 'agent' ? 'b.owner_user_id=' + (+u.id) : `(b.owner_user_id IS NULL OR ${scopeSql(u, 'b.owner_user_id')})`;
  return db.prepare(`SELECT b.*, l.name lead_name, l.grade, l.source, o.name owner FROM callbacks b LEFT JOIN leads l ON l.id=b.lead_id LEFT JOIN users o ON o.id=b.owner_user_id
    WHERE (b.status IN ('pending','attempted') OR b.closed_at>=?) AND ${mine} ORDER BY b.last_missed_at`).all(from).map(r => Object.assign(r, STRANGERS.includes(r.lead_name) ? { lead_name: null, grade: null } : null));
}
const isOpen = c => c.status === 'pending' || c.status === 'attempted';
function get(u, id) {
  const c = db.prepare('SELECT * FROM callbacks WHERE id=?').get(id); if (!c) throw new HttpError(404, 'Callback not found');
  if (c.owner_user_id && !inScope(u, c.owner_user_id)) throw new HttpError(403, 'Not in your team');
  if (!isOpen(c)) throw new HttpError(409, 'This callback is already closed'); return c;
}
function assign(u, id, userId) {
  const c = get(u, id); if (!activeCaller(+userId)) throw new HttpError(400, 'Choose an active agent'); if (!inScope(u, +userId)) throw new HttpError(403, 'Not in your team');
  db.prepare('UPDATE callbacks SET owner_user_id=?, due_at=? WHERE id=?').run(+userId, Date.now(), id); audit(u.id, 'callback-assign', { id, from: c.owner_user_id, to: +userId });
}
function close(u, id, reason) {
  if (!REASONS.includes(reason)) throw new HttpError(400, 'Choose a reason'); get(u, id);
  db.prepare("UPDATE callbacks SET status='closed', close_reason=?, closed_by=?, closed_at=? WHERE id=?").run(reason, u.id, Date.now(), id); audit(u.id, 'callback-close', { id, reason });
}
// An entry nobody tried for `callback_reassign_hours` of today's calling time, whose owner is not signed in, moves to the
// next priority agent who is, or else to the managers' list. Hours before today's opening do not count, so a call missed
// in the evening is still there for its owner in the morning.
function reassign(isOn, openedAt, t = Date.now()) {
  for (const c of db.prepare("SELECT b.*, k.callback_reassign_hours h FROM callbacks b LEFT JOIN campaigns k ON k.id=b.campaign_id WHERE b.status='pending' AND b.owner_user_id IS NOT NULL").all()) {
    if (t - Math.max(c.due_at || c.last_missed_at, openedAt) < (c.h || 4) * 3600000 || isOn(c.owner_user_id)) continue;
    const next = priorityOf(c.campaign_id).find(id => id !== c.owner_user_id && isOn(id)) || null;
    db.prepare('UPDATE callbacks SET owner_user_id=?, due_at=? WHERE id=?').run(next, t, c.id); audit(null, 'callback-reassigned', { id: c.id, from: c.owner_user_id, to: next });
  }
}
module.exports = { missed, attempt, unattempt, reached, list, assign, close, reassign, isOpen, openRow, STRANGERS };
