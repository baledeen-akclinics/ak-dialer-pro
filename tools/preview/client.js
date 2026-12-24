/* Preview only: the role switcher and a pretend phone for the calling desk. No call is placed and nothing is saved. */
'use strict';
(() => {
  const loaded = new Promise(ok => addEventListener('load', ok)), realFetch = window.fetch.bind(window);
  window.fetch = async (u, o) => { if (u === '/api/me') await loaded; return realFetch(u, o); };   // app.js starts only when calling.js has added its screens

  // ---------- bar ----------
  const ROLES = { agent: 'Agent', manager: 'Manager', supervisor: 'Supervisor', qa: 'Quality', admin: 'Admin' };
  const SHOW = { ready: 'Up next list', offer: 'Next patient countdown', dial: 'Calling a patient', incoming: 'Incoming call', stranger: 'Incoming, unknown number', talk: 'On a call', wrap: 'Wrap-up form', busy: 'Patient is busy', softphone: 'Softphone not answering', off: 'Signed out of calling' };
  addEventListener('load', () => {
    const css = document.createElement('style'); css.textContent = '#pvb{position:fixed;left:0;right:0;bottom:0;z-index:80;background:#fff4d6;border-top:2px solid #f0b429;color:#3d2c00;display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 18px;font-size:13px}#pvb a,#pvb select{padding:5px 12px;border-radius:6px;background:#fff;border:1px solid #e0b94f;color:#3d2c00;text-decoration:none;font-weight:500}#pvb a.on{background:#3d2c00;color:#fff}#pvb label{margin-left:auto;display:flex;gap:8px;align-items:center}#pvb label[hidden]{display:none}main{padding-bottom:110px!important}.side{padding-bottom:50px}#toast{bottom:64px!important}'; document.head.append(css);
    const bar = document.createElement('div'); bar.id = 'pvb';
    bar.innerHTML = `<b>Preview, sample data.</b> View as ${Object.entries(ROLES).map(([k, n]) => `<a data-role="${k}" href="/preview/as/${k}">${n}</a>`).join('')}<label hidden>Show me <select><option value="">Choose a moment…</option>${Object.entries(SHOW).map(([k, n]) => `<option value="${k}">${n}</option>`).join('')}</select></label>`;
    document.body.append(bar); bar.querySelector('select').onchange = e => { if (e.target.value) show(e.target.value); e.target.value = ''; };
    setInterval(() => { bar.querySelector('label').hidden = !ME || ROUTE !== 'desk'; bar.querySelectorAll('a').forEach(a => a.classList.toggle('on', !!ME && a.dataset.role === ME.role)); }, 300);
  });

  // ---------- pretend phone ----------
  let T = [], n = 0, all = [], ready = null, pauseNext = null, filter = 'all';
  const D = () => DESK, later = (ms, f) => T.push(setTimeout(f, ms)), stop = () => { T.forEach(clearTimeout); T = []; };
  const go = (phase, o) => { Object.assign(D(), { countdown: null }, o, { phase, since: Date.now() }); deskRender(); };
  const PICK = { all: () => true, missed: l => l.callback_id, due: l => !l.callback_id && l.followup_at, fresh: l => !l.callback_id && !l.followup_at };
  const newCall = dir => ({ id: 'S' + (++n), dir, sim: 1 + (n * 5) % 19 });
  const remove = l => { D().queue = D().queue.filter(x => x !== l); };
  const timer = (total, left = total) => ({ total, left, until: Date.now() + left, paused: false });
  function finish() { stop(); if (pauseNext) { const r = pauseNext; pauseNext = null; D().session = null; go('break', { breakReason: r, lead: null }); } else if (D().session) offer(); else go('ready', { lead: null }); }
  function offer() { stop(); const l = D().queue.find(PICK[filter]); if (!l) { D().session = null; toast('Session finished: no more patients in this list'); return go('ready', { lead: null }); } go('offer', { lead: l, countdown: timer(15000) }); later(15000, () => dial(l)); }
  function dial(l, forced) {
    stop(); if (D().session) D().session.dialled++; go('dial', { lead: l, call: newCall('out'), step: 0 });
    if (forced === 'agent_no_answer') return later(3500, () => go('failed', { result: forced }));
    later(1500, () => { D().step = 1; deskRender(); });
    later(5500, () => { const r = forced || ['connected', 'connected', 'no_answer', 'connected', 'busy', 'connected', 'rejected', 'connected'][n % 8]; D().day.calls++; if (r === 'connected') return talk(); remove(l); go('failed', { result: r }); });
  }
  function talk() { stop(); if (D().session) D().session.connected++; D().day.connected++; D().call.connect = Date.now(); go('talk'); }
  function incoming(l) { stop(); go('incoming', { lead: l, call: newCall('in'), countdown: timer(20000) }); later(20000, () => { toast('Missed: the call went to the next free agent'); finish(); }); }
  function endCall(by) { stop(); const c = D().call; c.talk = Math.max(1, Math.round((Date.now() - c.connect) / 1000)); c.by = by; D().day.talk += c.talk; go('wrap'); }
  const stranger = () => ({ id: null, name: null, phone: 'xxxxxx4821', history: [] });
  function show(k) {
    stop(); const l = D().queue[0] || all[0]; D().session = null; if (!l && k !== 'off') return toast('No sample patients for this person');
    if (k === 'ready') go('ready', { lead: null }); else if (k === 'off') go('off', { lead: null }); else if (k === 'offer') { filter = 'all'; D().session = { dialled: 0, connected: 0, skipped: 0 }; offer(); }
    else if (k === 'dial') dial(l); else if (k === 'incoming') incoming(l); else if (k === 'stranger') incoming(stranger());
    else if (k === 'talk' || k === 'wrap') { go('dial', { lead: l, call: newCall('out') }); talk(); D().call.connect -= 134000; if (k === 'wrap') endCall('Patient'); else deskRender(); }
    else if (k === 'busy') { go('dial', { lead: l, call: newCall('out') }); go('failed', { result: 'busy' }); } else dial(l, 'agent_no_answer');
  }
  const busy = () => !['ready', 'break', 'offer', 'off'].includes(D().phase);
  const driver = {
    async open() {
      ready = ready || Promise.all([api('/api/agent/up-next'), api('/api/dashboard')]).then(([q, d]) => { all = q; D().queue = q.slice(); D().day = { calls: d.totals.calls, connected: d.totals.connected, talk: d.totals.talk }; D().peers = ['Aarti Verma', 'Divya Kaur', 'Jaspreet Rana']; if (D().phase === 'off') go('ready'); });
      try { await ready; } catch (e) { ready = null; return toast('⚠ ' + e.message); }
      const w = D().wanted; D().wanted = null; if (w && !busy()) { const l = all.find(x => x.id === w); if (l) dial(l); else toast('This patient is not in your list'); }
    },
    ready() { stop(); go('ready', { lead: null }); }, off() { stop(); D().session = null; go('off', { lead: null }); },
    pause(r) { if (busy()) { pauseNext = r; toast(r + ' starts after this call'); } else { stop(); D().session = null; go('break', { breakReason: r, lead: null }); } },
    start(f) { filter = f; D().session = { dialled: 0, connected: 0, skipped: 0 }; offer(); }, endSession() { stop(); D().session = null; go('ready', { lead: null }); },
    callNow() { dial(D().lead); }, call(id) { dial(D().queue.find(l => l.id === id)); }, redial() { dial(D().lead); }, next: finish,
    holdOffer() { const c = D().countdown; stop(); if (c.paused) { D().countdown = timer(c.total, c.left); later(c.left, () => dial(D().lead)); } else { c.paused = true; c.left = Math.max(0, c.until - Date.now()); } deskRender(); },
    skip() { D().session.skipped++; remove(D().lead); offer(); }, cancel() { stop(); if (D().session) { remove(D().lead); offer(); } else go('ready', { lead: null }); },
    answer() { D().day.calls++; talk(); }, decline() { toast('Declined: the call goes to the next free agent'); finish(); },
    hold() { go(D().phase === 'hold' ? 'talk' : 'hold'); }, hangup() { endCall('Agent'); }, transfer(who) { toast('Transferred to ' + who); endCall('Agent'); },
    save() { const l = D().lead; toast('Wrap-up saved for ' + (l.name || 'the new patient')); remove(l); finish(); },
    dialNumber(v) { v = String(v).replace(/\D/g, ''); if (!/^[6-9]\d{9}$/.test(v)) return toast('Enter a 10-digit mobile number'); dial({ id: null, name: null, phone: 'xxxxxx' + v.slice(-4), history: [] }); },
  };
  addEventListener('load', () => { DESK.driver = driver; });
})();
