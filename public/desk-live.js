/* Calling desk, live: turns the server's one-second updates (SNAP) into what the desk shows, and its buttons into server calls.
   The server decides every state; this file only translates. Rules: server/engine.js. */
'use strict';
(() => {
  const D = DESK, post = (p, body) => act('/api/agent/' + p, body);
  let key = '', queueAt = 0, dayFor = '', endSeen = null, was = '', warned = '';
  const hist = {};   // earlier calls, by lead
  function phaseOf() {
    const m = SNAP.me, c = SNAP.call; if (!m || m.state === 'OFF') return 'off'; if (m.state === 'BREAK') return 'break';
    if (SNAP.preview) return 'offer'; if (!c) return m.failed ? 'failed' : 'ready';
    if (c.state === 'agent_ring') return 'incoming'; return { talk: 'talk', hold: 'hold', acw: 'wrap' }[c.state] || 'dial';
  }
  function history(l) {
    if (!l || !l.id) return []; const known = D.queue.find(q => q.id === l.id); if (hist[l.id]) return hist[l.id]; hist[l.id] = known && known.history || [];
    api('/api/agent/history?leadId=' + l.id).then(r => { hist[l.id] = r.filter(x => x.end && x.result !== 'missed' && (!SNAP.call || x.id !== SNAP.call.id)).slice(0, 4); if (D.lead && D.lead.id === l.id) { D.lead.history = hist[l.id]; deskRender(); } }).catch(() => {}); return hist[l.id];
  }
  async function refresh(all) {
    queueAt = now(); try { const [q, d] = await Promise.all([api('/api/agent/up-next'), all ? api('/api/dashboard') : null]); D.queue = q; if (d) D.day = { calls: d.totals.calls, connected: d.totals.connected, talk: d.totals.talk }; if (D.phase === 'ready' || all) deskRender(); } catch (e) { /* the next refresh tries again */ }
  }
  function sync() {
    if (!SNAP || !SNAP.me || !isCaller(ME)) return; const m = SNAP.me, c = SNAP.call, pv = SNAP.preview, p = phaseOf(), t = now(), skew = t - SNAP.t;   // the PC clock may differ from the server's
    const lead = pv ? pv.lead : SNAP.lead, k = [p, c && c.id, c && c.leg, c && c.state, lead && lead.id, lead && lead.updated_at, pv && pv.held, m.session && Object.values(m.session).join(), m.reason, m.failed && m.failed.callId, (SNAP.notes || []).length, m.pauseAfterCall, m.crmBreak && m.crmBreak.state + m.crmBreak.at, m.crmBreakEnd && m.crmBreakEnd.at, m.crmOpenBreak && m.crmOpenBreak.at, m.crmBoard && m.crmBoard.error, m.crmBeat && m.crmBeat.error].join('|');
    D.peers = SNAP.peers; if (pv) pvPresence();
    if (m.sessionEnd && m.sessionEnd.at !== endSeen) { if (endSeen !== null || t - skew - m.sessionEnd.at < 5000) { const x = { empty: 'Session finished: no more patients in this list', hours: 'Calling hours are over, so the session has ended', softphone: 'The session stopped because your softphone did not answer' }[m.sessionEnd.reason]; if (x) toast(x, 6000); } endSeen = m.sessionEnd.at; } else if (endSeen === null) endSeen = 0;
    if (k !== key) {
      if (was === 'incoming' && p === 'ready') toast('That call was not answered. It went to the next free agent.', 6000);
      key = k; if (p !== was && ['ready', 'failed', 'wrap'].includes(p)) queueAt = 0;
      Object.assign(D, { phase: p, session: m.session, breakReason: m.reason || 'Break', crmBreak: m.crmBreak || null, crmBreakEnd: m.crmBreakEnd || null, crmOpenBreak: m.crmOpenBreak || null, crmBoard: m.crmBoard || null, crmBeat: m.crmBeat || null, wrapLimit: SNAP.wrapup || 90, result: m.failed && m.failed.result, notes: SNAP.notes || [], script: (pv ? pv.script : SNAP.script) || '',
        since: (p === 'wrap' && c.end ? c.end : p === 'failed' ? m.failed.at : m.since) + skew, step: c && c.leg === 'agent' ? 0 : 1,
        lead: lead ? Object.assign({}, lead, { history: history(lead) }) : c ? { id: null, name: null, phone: c.phone, history: [] } : D.phase === p ? D.lead : null });
      if (!D.lead && ['offer', 'dial', 'incoming', 'talk', 'hold', 'wrap', 'failed'].includes(p)) D.lead = { id: null, name: null, phone: '', history: [] };
      D.call = c ? { id: c.id, dir: c.dir, sim: c.sim, mode: c.mode, connect: c.connect && c.connect + skew, talk: c.connect && c.end ? Math.max(0, Math.round((c.end - c.connect) / 1000) - c.holdSec) : 0, by: { agent: 'You', patient: 'The patient', system: 'The network' }[c.by] } : null;
      D.countdown = pv && pv.autoSec ? { total: pv.autoSec * 1000, left: pv.left * 1000, until: t + pv.left * 1000, paused: !!pv.held } : p === 'incoming' ? { total: c.ringFor, left: 0, until: c.ringAt + skew + c.ringFor, paused: false } : null;
      if (p !== was && ['offer', 'dial', 'incoming'].includes(p) && ROUTE !== 'desk') location.hash = 'desk'; else deskRender(); was = p;
    } else if (D.countdown && pv) { const u = t + pv.left * 1000; if (D.countdown.paused) D.countdown.left = pv.left * 1000; else if (Math.abs(u - D.countdown.until) > 1500) D.countdown.until = u; }
    if (ROUTE === 'desk' && !document.hidden && ['ready', 'failed', 'offer', 'break'].includes(p) && t - queueAt > 30000) { const id = m.lastCallEnd + '|' + p; refresh(id !== dayFor); dayFor = id; }
    if (p === 'break') { const left = (CFG.breaks[D.breakReason] || 0) * 60 - (t - D.since) / 1000, s = left > 0 ? 1 : 2; if (CFG.breaks[D.breakReason] && left < 120 && warned !== D.since + ':' + s) { warned = D.since + ':' + s; toast(s === 1 ? 'Your break ends in ' + Math.ceil(left / 60) + ' min' : 'Your break is over. Go ready when you are back.', 8000); } }
    const w = D.wanted; if (w && ROUTE === 'desk') { D.wanted = null; if (p === 'ready' || p === 'failed') D.driver.call(w); else toast(p === 'off' || p === 'break' ? 'Go ready first, then call this patient' : 'Finish this call first'); }
  }
  const soon = p => p.catch(() => {});   // act() has already shown the reason
  D.driver = {
    open() { key = ''; refresh(true); sync(); }, ready() { soon(post(SNAP.me.state === 'OFF' ? 'login' : 'ready')); }, off() { soon(post('logout')); },
    pause(r) { const later = !!SNAP.call; soon(post('pause', { reason: r }).then(() => { if (later) toast(r + ' starts after this call'); })); },
    start(filter) { soon(post('session/start', { filter })); }, endSession() { soon(post('session/stop')); }, callNow() { soon(post('preview-call')); },
    holdOffer() { const hold = !D.countdown.paused; soon(post('preview-hold', { hold, why: 'manual' })); }, skip(reason) { soon(post('preview-skip', { reason })); }, cancel() { soon(post('hangup')); },
    call(leadId) { soon(post('dial', { leadId })); }, redial() { soon(post('dial', { leadId: D.lead.id })); }, next() { soon(post('next')); }, answer() { soon(post('answer')); }, decline() { soon(post('decline')); },
    hold() { soon(post('hold')); }, hangup() { soon(post('hangup')); }, transfer(id) { soon(post('transfer', { toUserId: +id }).then(() => toast('Transferred'))); },
    save(b) { $('#wfGo').disabled = true; post('dispose', wrapBody(b)).then(() => { D.draft = null; if (D.lead && D.lead.id) delete hist[D.lead.id]; toast('Wrap-up saved'); }, () => { const g = $('#wfGo'); if (g) g.disabled = false; }); },
    dialNumber(v) { v = String(v).replace(/\D/g, '').slice(-10); if (!/^\d{10}$/.test(v)) return toast('Enter a 10-digit number'); soon(post('dial', { phone: v })); },
    callCrm(crmLeadId) { soon(post('dial-crm', { crmLeadId })); },
    noteRead() { soon(post('note-read')); }, waAnswered() { soon(post('wa-answered')); }, waNoAnswer() { soon(post('wa-noanswer')); },
  };
  const all = window.live; window.live = () => { all(); sync(); };
})();
