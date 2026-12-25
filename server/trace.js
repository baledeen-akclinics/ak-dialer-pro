// Call trace: one row for every step of a call, shown in the call's "Step by step" list.
'use strict';
const { db } = require('./db');
const ins = db.prepare('INSERT INTO call_events(call_id,ts,type,user_id,port,detail) VALUES(?,?,?,?,?,?)');
// detail is a short plain sentence for people. Never a full phone number.
function trace(callId, type, detail, o = {}) { try { ins.run(callId, o.ts || Date.now(), type, o.userId || null, o.port || null, detail ? String(detail).slice(0, 300) : null); } catch (e) { console.error('[trace]', e.message); } }   // a lost trace line must never stop a call
const eventsOf = callId => db.prepare('SELECT ts, type, COALESCE(detail,\'\') detail FROM call_events WHERE call_id=? ORDER BY ts, id').all(callId);
const purge = before => db.prepare('DELETE FROM call_events WHERE ts<?').run(before).changes;
module.exports = { trace, eventsOf, purge };
