// Breaks in the CRM: when an agent's break begins on the dialer (at once, or after the call), the CRM is told with
// POST /user-breaks/start, as that agent; when it ends (ready, stop calling, sign-out, another break), POST /user-breaks/end
// is sent, but only for a break the CRM has. One agent's calls go out in order (a.crmQueue), so an end comes before the next
// start. The phone side never waits for it. Follows Settings → CRM mode like call logs: off = nothing, dry_run = nothing sent (the desk says so), live = sent. What happened shows on the agent's desk (a.crmBreak).
'use strict';
const { db, getSetting } = require('./db');
const crmApi = require('./crm-api');

const open = new Map();   // userId → true while the CRM has a break this dialer started (or found already running)
const inOrder = (a, fn) => (a.crmQueue = (a.crmQueue || Promise.resolve()).then(fn).catch(e => console.error('[crm] break', e.message)));
function attach(engine) {
  engine.on('breakStart', a => { if (!a.bot) { const since = a.since, reason = a.reason; a.crmBreakEnd = null; inOrder(a, () => start(engine, a, since, reason)); } });
  engine.on('breakEnd', a => { if (!a.bot) inOrder(a, () => end(engine, a)); });
}
async function end(engine, a) {
  if (!open.get(a.id)) return; open.delete(a.id);
  const set = v => { a.crmBreakEnd = v && Object.assign({ at: Date.now() }, v); engine.emit('change'); };
  try { await crmApi.endBreak(a.id); set(null); }
  catch (e) {
    if (e.code === 422) return set(null);   // no break open in the CRM: it is ended already
    open.set(a.id, true); set({ state: 'failed', msg: e.message });   // still open there: "Try again" on the desk
  }
}
async function start(engine, a, since = a.since, reason = a.reason) {
  const set = v => { if (a.state === 'BREAK' && a.since === since) { a.crmBreak = Object.assign({ at: Date.now() }, v); engine.emit('change'); } };   // only for the break it was sent for
  if (a.state !== 'BREAK' || a.since !== since) return;   // over before its turn came: nothing to start (or end)
  const u = db.prepare('SELECT auth_source FROM users WHERE id=?').get(a.id); if (!u || u.auth_source !== 'crm') return;
  const mode = getSetting('crm_mode'); if (mode === 'off') return;
  if (mode !== 'live') return set({ state: 'dry_run', msg: 'Not sent to the CRM (CRM mode is dry run)' });
  set({ state: 'sending' });
  try {
    let value = crmApi.breakValue(reason);
    if (!value) { await crmApi.breakReasons(a.id); value = crmApi.breakValue(reason); }   // the list is needed for the CRM's code
    if (!value) return set({ state: 'failed', msg: `“${reason}” is not on the CRM’s break list, so the CRM was not told`, final: true });
    const r = await crmApi.startBreak(a.id, value);
    open.set(a.id, true); set({ state: 'on', crmId: r.data.break.id });
  } catch (e) {
    const badReason = e.crm && e.crm.data && e.crm.data.errors && e.crm.data.errors.break_reason;
    if (e.code === 422 && !badReason) { open.set(a.id, true); return set({ state: 'already', msg: 'The CRM already has a break running for you, so it was not started again' }); }
    set({ state: 'failed', msg: e.message, final: !!badReason });
  }
}
// "Try again" on the desk, for a break the CRM did not take
function retry(engine, userId) {
  const a = engine.agents.get(userId);
  if (!a || a.state !== 'BREAK' || !a.crmBreak || a.crmBreak.state !== 'failed' || a.crmBreak.final) throw new Error('Nothing to send again');
  return inOrder(a, () => start(engine, a, a.since, a.reason));
}
// "Try again" on the desk, for a break the CRM still shows after it ended here
function retryEnd(engine, userId) {
  const a = engine.agents.get(userId);
  if (!a || !a.crmBreakEnd || a.state === 'BREAK') throw new Error('Nothing to send again');
  return inOrder(a, () => end(engine, a));
}
module.exports = { attach, retry, retryEnd, start, _open: open };
