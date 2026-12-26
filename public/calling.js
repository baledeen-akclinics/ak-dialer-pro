/* AK Dialer Pro — Module 2 (Calling) screens: dashboard, calling desk, missed calls & callbacks, live calls, call
   search with trace, CRM sync, recording uploads. Endpoints: server/calling-api.js. */
'use strict';

// ---------------- shared pieces ----------------
const SVG = { phone: ICON.panel, down: '<path d="M12 4v14M6 12l6 6 6-6"/>', up: '<path d="M12 20V6M6 12l6-6 6 6"/>', pause: '<path d="M9 5v14M15 5v14"/>', play: '<path d="M7 4l13 8-13 8z"/>', end: '<path d="M3 14c5-5 13-5 18 0l-2 3-4-1v-3c-2-.7-4-.7-6 0v3l-4 1z"/>', ear: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><path d="M4 14h3v6H5a1 1 0 0 1-1-1zM20 14h-3v6h2a1 1 0 0 0 1-1z"/>', check: '<path d="M5 12l5 5 9-10"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', cloud: '<path d="M7 18a5 5 0 0 1 0-10 6 6 0 0 1 11 2 4 4 0 0 1 0 8z"/>', mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>' };
const ico = k => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${SVG[k]}</svg>`;
// result → label, tone, what it means for the agent
const RES = {
  connected: ['Connected', 'good', ''], no_answer: ['No answer', 'mid', 'The phone rang but nobody picked up. It will be tried again later.'],
  busy: ['Busy', 'mid', 'The patient is on another call. It will be tried again in 20 minutes.'], rejected: ['Declined', 'mid', 'The patient declined the call. It will be tried again later.'],
  invalid_number: ['Invalid number', 'bad', 'This number does not exist, so the lead will be closed.'], network_failure: ['Network problem', 'bad', 'The SIM could not place the call. It will be tried again in 10 minutes from another SIM.'],
  dropped: ['Dropped', 'bad', 'The network cut the call.'], abandoned: ['Patient hung up waiting', 'bad', ''], missed: ['Missed by agent', 'bad', ''], cancelled: ['Cancelled', 'off', ''], machine: ['Answering machine', 'off', ''], transferred: ['Transferred', 'off', ''], interrupted: ['Interrupted', 'bad', ''],
  agent_no_answer: ['Your softphone did not answer', 'bad', 'Check that MicroSIP is open and shows “Online”, then call again. This does not count as an attempt.'],
  crm_no_number: ['The CRM did not give the number', 'bad', 'The patient was not called. Try again in a minute; if it keeps happening, tell your manager. This does not count as an attempt.'],
  crm_dnc: ['On the Do-Not-Call list', 'bad', 'This patient asked not to be called, so no call was made.'],
};
const NOCALL = ['agent_no_answer', 'crm_no_number', 'crm_dnc'];   // the patient's phone never rang
RES.invalid = RES.invalid_number; RES.congestion = RES.network_failure;
const resName = r => (RES[r] || [r])[0];
const resPill = r => `<span class="rp ${(RES[r] || [, 'off'])[1]}">${esc(resName(r))}</span>`;
const dirTag = d => d === 'in' ? `<span class="dir">${ico('down')}Incoming</span>` : `<span class="dir">${ico('up')}Outgoing</span>`;
const gradeTag = g => g ? `<span class="gr">${esc((LSTAT[g] || '').startsWith('Lost') ? 'Lost' : (LSTAT[g] || '').split(' ')[0])}</span>` : '<span class="gr none">New</span>';
const gradeText = g => (LSTAT[g] || 'New lead').replace(/^G\d+[A-C]?\s/, '');
const ago = ms => { const m = Math.max(0, Math.round((now() - ms) / 60000)); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.floor(m / 60) + ' h ' + pad(m % 60) + ' min ago'; };
const hm = ms => clk(ms).slice(0, 5);
const kpi = (l, v, d, tone) => `<div class="kpi"><div class="l">${l}</div><div class="v ${tone || ''}">${v}</div><div class="d">${d || '&nbsp;'}</div></div>`;
const failBox = e => `<div class="card empty"><b>This page could not be loaded</b><p>${esc(e.message)}</p><button class="btn pri" onclick="rerender()">Try again</button></div>`;
const share = (a, b) => b ? Math.round(100 * a / b) + '%' : '–';
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');

// ---------------- menu ----------------
(() => {
  const put = (role, list) => { NAV[role] = list; };
  const drop = (role, keys) => NAV[role].filter(([k]) => !keys.includes(k));
  put('agent', [['home', 'My Day'], ['desk', 'Calling Desk'], ['callbacks', 'Missed Calls'], ...drop('agent', ['panel'])]);
  put('manager', [['home', 'Dashboard'], ['desk', 'Calling Desk'], ['callbacks', 'Missed Calls'], ['livecalls', 'Live Calls'], ['trace', 'Team Calls'], ...drop('manager', ['panel', 'calls'])]);
  put('supervisor', [['home', 'Dashboard'], ['livecalls', 'Live Calls'], ['callbacks', 'Missed Calls'], ['trace', 'Calls'], ...drop('supervisor', ['calls'])]);
  put('qa', [['home', 'Dashboard'], ['trace', 'Calls'], ...drop('qa', ['calls'])]);
  put('admin', [['home', 'Dashboard'], ['livecalls', 'Live Calls'], ['callbacks', 'Missed Calls'], ['trace', 'Calls'], ['crmsync', 'CRM Sync'], ['uploads', 'Recording Uploads'], ...drop('admin', ['calls'])]);
  Object.assign(PTITLE, { home: 'Dashboard', desk: 'Calling Desk', callbacks: 'Missed Calls & Callbacks', livecalls: 'Live Calls', trace: 'Calls', crmsync: 'CRM Sync', uploads: 'Recording Uploads' });
  Object.assign(ICON, { home: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>', desk: ICON.panel, callbacks: '<path d="M15 3l6 6M21 3l-6 6"/><path d="M20 17v3a2 2 0 0 1-2 2A16 16 0 0 1 2 6a2 2 0 0 1 2-2h3l2 5-2 1a12 12 0 0 0 6 6l1-2z"/>', livecalls: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><path d="M4 14h3v6H5a1 1 0 0 1-1-1zM20 14h-3v6h2a1 1 0 0 0 1-1z"/>', trace: '<path d="M4 6h16M4 11h8M4 16h6"/><circle cx="16" cy="15" r="4"/><path d="M19 18l3 3"/>', crmsync: '<path d="M20 11a8 8 0 0 0-14-5L3 9M3 4v5h5M4 13a8 8 0 0 0 14 5l3-3M21 20v-5h-5"/>', uploads: '<path d="M7 18a5 5 0 0 1 0-10 6 6 0 0 1 11 2 4 4 0 0 1 1 7.7"/><path d="M12 21v-9M8.5 15L12 11.5l3.5 3.5"/>' });
})();

// ======================= DASHBOARD =======================
VIEWS.home = async () => {
  if (!$('#hm')) $('#main').innerHTML = '<div id="hm"><div class="card empty">Loading today’s numbers…</div></div>';
  let d; try { d = await api('/api/dashboard'); } catch (e) { $('#main').innerHTML = failBox(e); return; }
  if (ROUTE !== 'home' || !$('#hm')) return; const t = d.totals, r = d.role, caller = r === 'agent';
  const tiles = [kpi('Calls today', t.calls, `${t.inbound} incoming · ${t.calls - t.inbound} outgoing`), kpi('Connected', t.connected, share(t.connected, t.calls) + ' of calls'), kpi('Talk time', dur(t.talk), t.connected ? mss(t.talk / t.connected) + ' average per call' : ''), kpi('Appointments', t.appts, share(t.appts, t.connected) + ' of connected calls'),
    r === 'qa' ? '' : kpi(caller ? 'Patients to call back' : 'Missed calls open', d.callbacks.open, d.callbacks.late ? `${d.callbacks.late} waiting over 1 hour` : 'None waiting over 1 hour', d.callbacks.late ? 'is-bad' : '')].join('');
  $('#hm').innerHTML = `${caller ? agentHello(d) : ''}<div class="kpis five">${tiles}</div>${r === 'admin' ? sysStrip(d) : ''}
   <div class="g2"><div class="card"><h3>Calls by hour <span class="sub">today</span></h3>${hourChart(d.hourly)}</div><div class="card"><h3>How calls ended <span class="sub">${plural(t.calls, 'call')}</span></h3>${barList(d.results.map(x => [resName(x.result), x.n]), t.calls)}</div></div>
   ${d.team.length ? `<div class="card gap"><h3>${r === 'manager' ? 'My agents' : 'Teams'} <span class="sub">live state and today’s calls</span><span class="r">${csvBtn('hteam')}</span></h3>${teamTable(d.team, r)}</div>` : ''}
   ${r === 'qa' ? '' : `<div class="${d.sims ? 'g2' : 'gap'}"><div class="card"><h3>${caller ? 'Call these patients back' : 'Longest-waiting missed calls'}<span class="r"><a class="btn sm" href="#callbacks">See all</a></span></h3>${cbMini(d.callbacks.rows, caller)}</div>${d.sims ? `<div class="card"><h3>SIM cards <span class="sub">${plural(d.sims.length, 'SIM')} · calls used today of the daily limit</span></h3>${simGrid(d.sims)}</div>` : ''}</div>`}`;
};
const agentHello = d => `<div class="hello"><div><b>${new Date().getHours() < 12 ? 'Good morning' : new Date().getHours() < 17 ? 'Good afternoon' : 'Good evening'}, ${esc(ME.name.split(' ')[0])}</b><span>${d.callbacks.open ? plural(d.callbacks.open, 'patient') + ' called and could not reach you.' : 'No missed calls waiting.'}${d.wrapups ? ' ' + plural(d.wrapups, 'call') + ' still ' + (d.wrapups === 1 ? 'needs' : 'need') + ' a wrap-up.' : ''}</span></div><span class="sp"></span>${d.wrapups ? '<a class="btn" href="#callbacks" onclick="CBT=\'wrap\'">Finish wrap-ups</a>' : ''}<a class="btn pri lg" href="#desk">${ico('phone')}Start calling</a></div>`;
function hourChart(rows) {
  const max = Math.max(1, ...rows.map(r => r.connected + r.other)), step = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000].find(s => max / s <= 4) || 5000, top = Math.ceil(max / step) * step;
  const grid = []; for (let v = 0; v <= top; v += step) grid.push(`<i style="bottom:${v / top * 100}%"><em>${v}</em></i>`);
  return `<div class="legend"><span><span class="dot sq c1"></span>Connected</span><span><span class="dot sq c2"></span>Not connected</span></div>
   <div class="hc" role="img" aria-label="Calls by hour, details in the table below"><div class="hc-g">${grid.join('')}</div>${rows.map(r => `<div class="hc-c" data-tip="${pad(r.h)}:00 – ${pad(r.h + 1)}:00\nConnected: ${r.connected}\nNot connected: ${r.other}"><div class="hc-b">${r.other ? `<div class="c2" style="height:${r.other / top * 100}%"></div>` : ''}${r.connected ? `<div class="c1 ${r.other ? 'under' : ''}" style="height:${r.connected / top * 100}%"></div>` : ''}</div><small>${pad(r.h)}</small></div>`).join('')}</div>
   <details class="tv"><summary>Show as a table</summary><table><thead><tr><th class="l">Hour</th><th>Connected</th><th>Not connected</th></tr></thead><tbody>${rows.map(r => `<tr><td class="l">${pad(r.h)}:00</td><td>${r.connected}</td><td>${r.other}</td></tr>`).join('')}</tbody></table></details>`;
}
const barList = (rows, total) => { const max = Math.max(1, ...rows.map(r => r[1])); return rows.length ? `<div class="bl">${rows.map(([n, v]) => `<div data-tip="${esc(n)}: ${v} (${share(v, total)})"><span>${esc(n)}</span><div><i class="c1" style="width:${v / max * 100}%"></i></div><b>${v}</b><em>${share(v, total)}</em></div>`).join('')}</div>` : '<div class="muted">No calls yet today.</div>'; };
function teamTable(team, role) {
  const live = id => SNAP && SNAP.agents ? SNAP.agents.find(a => a.id === id) : null;
  const cols = [{ k: 'name', n: role === 'manager' ? 'Agent' : 'Manager', l: 1, f: (v, x) => `<b>${esc(v)}</b>${x.team ? `<div class="muted">${esc(x.team)}</div>` : ''}` },
    role === 'manager' ? { k: 'state', n: 'Now', l: 1, v: x => (live(x.id) || { state: 'OFF' }).state, f: v => sdot(v) + ' ' + ST[v][0] } : { k: 'on', n: 'Signed in', v: x => x.ids.filter(i => (live(i) || { state: 'OFF' }).state !== 'OFF').length, f: (v, x) => `${v} of ${x.ids.length}` },
    { k: 'calls', n: 'Calls' }, { k: 'connected', n: 'Connected' }, { k: 'rate', n: 'Connect rate', v: x => x.calls ? x.connected / x.calls : 0, f: v => Math.round(v * 100) + '%' }, { k: 'talk', n: 'Talk time', f: dur }, { k: 'appts', n: 'Appointments' }, { k: 'callbacks', n: 'Missed calls open', f: v => v ? `<b class="is-bad">${v}</b>` : '0' }];
  return table('hteam', cols, team);
}
const cbMini = (rows, caller) => rows.length ? `<div class="ml">${rows.map(c => `<div><div><b>${esc(c.lead_name || 'Unknown caller')}</b> <span class="muted num">${esc(c.phone)}</span><small>${c.missed_count > 1 ? c.missed_count + ' missed calls · ' : ''}last ${ago(c.last_missed_at)}${caller ? '' : ' · ' + esc(c.owner || 'nobody assigned')}</small></div>${caller ? `<a class="btn sm good" href="#desk" onclick="deskCall(${c.lead_id})">${ico('phone')}Call</a>` : ''}</div>`).join('')}</div>` : '<div class="empty">No missed calls are waiting.</div>';
const SIMST = { online: 'Working', blocked: 'Blocked after repeated failures', offline: 'Not registered' };
const simGrid = sims => `<div class="sims">${sims.map(s => `<div class="sim ${s.state}" data-tip="SIM ${s.port} · ${esc(s.operator || '')} ${esc(s.number || '')}\n${SIMST[s.state]}\n${s.used} of ${s.cap} calls used"><b>${s.port}</b>${s.intl ? '<em>Int’l</em>' : ''}<span>${s.state === 'online' ? s.used + '/' + s.cap : s.state === 'blocked' ? 'Blocked' : 'Offline'}</span><u><i style="width:${Math.min(100, s.used / s.cap * 100)}%"></i></u></div>`).join('')}</div>`;
const sysStrip = d => { const c = d.crm || {}, u = d.uploads || {}, bad = d.sims.filter(s => s.state !== 'online').length, it = (href, l, v, n) => `<a href="#${href}" class="${n ? 'att' : ''}"><span>${l}</span><b>${v}</b></a>`; return `<div class="sys">${it('crmsync', 'CRM sync', (c.failed || c.blocked) ? plural((c.failed || 0) + (c.blocked || 0), 'call') + ' need attention' : 'All calls sent', c.failed || c.blocked)}${it('uploads', 'Recording uploads', u.failed ? plural(u.failed, 'upload') + ' failed' : (u.pending || 0) + ' waiting', u.failed)}${it('gsm', 'SIM cards', bad ? `${bad} of ${d.sims.length} not working` : 'All working', bad)}</div>`; };

// ======================= CALLING DESK =======================
// DESK holds what the screen shows; a driver changes it and calls deskRender(). The preview installs a pretend driver
// (tools/preview/client.js); the live one (desk-live.js) fills it from the server stream. The view never decides call results itself.
const DESK = { phase: 'off', since: Date.now(), queue: [], lead: null, call: null, session: null, countdown: null, step: 0, result: null, breakReason: '', day: { calls: 0, connected: 0, talk: 0 }, wrapLimit: 90, driver: null };
const deskAct = (name, arg) => DESK.driver && DESK.driver[name] && DESK.driver[name](arg);
window.deskCall = leadId => { DESK.wanted = leadId; };   // from another page: call this lead once the desk is open
let DKF = 'all', DKFORM = null;
const DKNAME = { off: 'Signed out of calling', ready: 'Ready', offer: 'Next patient', dial: 'Calling', incoming: 'Incoming call', talk: 'On call', hold: 'On hold', failed: 'Not connected', wrap: 'Wrap-up', break: 'On break' };
const DKDOT = { off: 'OFF', ready: 'IDLE', offer: 'RING', dial: 'RING', incoming: 'RING', talk: 'TALK', hold: 'HOLD', failed: 'ACW', wrap: 'ACW', break: 'BREAK' };
VIEWS.desk = () => {
  DKFORM = null; $('#main').innerHTML = '<div class="dk"><section><div class="dkbar" id="dkBar"></div><div id="dkNote"></div><div id="dkStage" aria-live="polite"></div><div class="card gap" id="dkForm" hidden></div></section><aside id="dkSide"></aside></div>';
  deskAct('open'); deskRender();
};
function deskRender() {
  if (ROUTE !== 'desk' || !$('#dkBar')) return; const d = DESK, p = d.phase, inCall = ['talk', 'hold'].includes(p), free = ['ready', 'break', 'offer'].includes(p);
  $('#dkBar').innerHTML = `${sdot(DKDOT[p])}<div><b>${DKNAME[p]}${p === 'break' ? ' · ' + esc(d.breakReason) : ''}</b><small>${d.session ? `Calling session · ${d.session.dialled} called · ${d.session.connected} connected · ${d.session.skipped} skipped` : p === 'off' ? 'You will not receive calls' : p === 'break' ? 'Calls are paused' : p === 'ready' ? 'You can call and receive calls' : p === 'incoming' ? 'A patient is calling you' : p === 'wrap' ? 'New calls wait until you save' : 'No other call can reach you now'}</small></div><span class="tm" data-since="${d.since}"></span>
   ${p === 'off' ? '<button class="btn pri" onclick="deskAct(\'ready\')">Go ready</button>' : p === 'break' ? '<button class="btn good" onclick="deskAct(\'ready\')">End break</button>' : `<select aria-label="Take a break" onchange="if(this.value)deskAct('pause',this.value);this.value=''"><option value="">${free ? 'Take a break…' : 'Break after this call…'}</option>${Object.entries(CFG.breaks).map(([k, m]) => `<option value="${esc(k)}">${esc(k)}${m ? ` (${m} min)` : ''}</option>`).join('')}</select>`}${p === 'ready' || p === 'break' ? '<button class="btn" onclick="deskAct(\'off\')">Stop calling</button>' : ''}`;
  $('#dkNote').innerHTML = (d.notes || []).length ? `<div class="note gapb"><b>Message from ${esc((USERS.find(u => u.id === d.notes[0].from_user) || {}).name || 'your manager')}</b><p>${d.notes.map(n => esc(n.text)).join('<br>')}</p><button class="btn sm" onclick="deskAct('noteRead')">Got it</button></div>` : '';
  const bd = d.crmBoard && d.crmBoard.error ? d.crmBoard.error : d.crmBeat && d.crmBeat.error;   // PUT /agent/status or POST /agent/heartbeat failed
  if (bd) $('#dkNote').innerHTML += `<div class="note gapb"><b>The CRM’s live agents board may not show your status</b><p>${esc(bd)}${d.crmBoard && d.crmBoard.final ? '' : ' The dialer tries again every minute.'}</p></div>`;
  const ob = d.crmOpenBreak;   // a break the CRM still has open from before this sign-in (GET /user-breaks/current)
  if (ob && d.phase !== 'break') $('#dkNote').innerHTML += ob.error
    ? `<div class="note gapb"><b>Could not check your break in the CRM</b><p>${esc(ob.error)}</p><button class="btn sm" onclick="act('/api/agent/crm-break-check').catch(()=>{})">Check again</button></div>`
    : `<div class="note gapb"><b>The CRM still shows you on a break: ${esc(ob.label)}${ob.since ? ' since ' + clk(ob.since).slice(0, 5) : ''}</b><p>Go on with it here, or end it in the CRM if you are back.</p><button class="btn sm" onclick="deskAct('pause',DESK.crmOpenBreak.label)">Continue this break</button> <button class="btn sm pri" onclick="act('/api/agent/crm-break-close').catch(()=>{})">End it in the CRM</button></div>`;
  $('#dkNote').innerHTML += d.crmBreakEnd && d.phase !== 'break' ? `<div class="note gapb"><b>The CRM still shows you on a break</b><p>${esc(d.crmBreakEnd.msg)}</p><button class="btn sm" onclick="act('/api/agent/crm-break-end-retry').catch(()=>{})">Try again</button></div>` : '';
  const lid = d.lead && d.lead.id, lkOn = !!lid && LK_PHASES.includes(p);
  $('#dkStage').innerHTML = (STAGE[p] || STAGE.ready)(d) + (p === 'ready' ? dump1Card() : '') + (lkOn ? crmLeadCard(lid) : '');
  if (lkOn) loadLookup(lid, deskRender);
  if (p === 'ready' && !DK1.at && !DK1.loading && !DK1.off) loadDump1();
  const showForm = inCall || p === 'wrap', f = $('#dkForm'); f.hidden = !showForm;
  if (showForm && DKFORM !== d.call.id) { DKFORM = d.call.id; f.innerHTML = wrapForm(d.lead); bindWrap(d.call.id); }
  if (showForm) { $('#wfGo').disabled = p !== 'wrap'; $('#wfHint').textContent = p === 'wrap' ? 'Save to finish this call' : 'You can fill this in while you talk'; }
  $('#dkSide').innerHTML = deskSide(d); deskTick();
}
// ---- CRM Today Calling (GET /leads/today-calling/dump-1 through /api/crm/dump-1) ----
// The caller's own queue as the CRM orders it. Numbers come masked for Telecallers (98781*****): Call sends
// only the CRM lead id and the server places the call (server/crm-dial.js). Off on real lines until the CRM offers that.
const DK1 = { rows: [], meta: null, err: '', at: 0, loading: false, off: false, tab: 'todo' };
async function loadDump1() {
  DK1.loading = true; DK1.err = ''; deskRender();
  try { const r = await api('/api/crm/dump-1?per_page=100&sort_by=priority', { crm: true }); DK1.rows = r.data.leads; DK1.meta = r.data.meta || null; }
  catch (e) { if (/does not sign in through the CRM|Only callers/.test(e.message)) DK1.off = true; else DK1.err = e.message; }
  DK1.at = Date.now(); DK1.loading = false; deskRender();
}
window.loadDump1 = loadDump1;
const dialable = m => /^\d{10}$/.test(String(m || '').replace(/\D/g, '')) && !/[*xX]/.test(String(m));
function dump1Card() {
  if (DK1.off) return '';
  const tabs = { todo: ['Not called today', l => !l.called_today], done: ['Called today', l => l.called_today] }, rows = DK1.rows.filter(tabs[DK1.tab][1]);
  const byId = CFG.callById, masked = !byId && DK1.rows.some(l => l.mobile && !dialable(l.mobile));   // a hidden number is called by its CRM id
  const head = `<h3>Today Calling <span class="sub">from the CRM (Dump 1)${DK1.meta ? ' · ' + DK1.meta.total + ' leads' + (DK1.meta.total > DK1.rows.length ? ', first ' + DK1.rows.length + ' shown' : '') : ''}${DK1.at ? ' · updated ' + clk(DK1.at) : ''}</span><span class="r"><button class="btn sm" ${DK1.loading ? 'disabled' : ''} onclick="loadDump1()">${DK1.loading ? 'Loading…' : 'Refresh'}</button></span></h3>`;
  if (DK1.err) return `<div class="card gap">${head}<div class="empty"><b>Could not load the CRM list</b><p>${esc(DK1.err)}</p></div></div>`;
  if (!DK1.at) return `<div class="card gap">${head}<div class="empty">Loading…</div></div>`;
  return `<div class="card gap">${head}
   <div class="sctabs flat">${Object.entries(tabs).map(([k, [n, fn]]) => `<button class="${DK1.tab === k ? 'on' : ''}" onclick="DK1.tab='${k}';deskRender()">${n} <em>${DK1.rows.filter(fn).length}</em></button>`).join('')}</div>
   ${masked ? '<p class="muted">Patients with a hidden number cannot be called yet: the CRM has to switch on calling by lead ID.</p>' : ''}
   ${rows.length ? `<div class="ql">${rows.map(l => { const g = l.lead_status && l.lead_status.id, ok = dialable(l.mobile) || (byId && l.mobile);
     return `<div>${gradeTag(g)}<div><b>${esc(l.name)}</b> <span class="muted num">${esc(l.mobile || 'no number')}</span><small>${l.followup_date ? 'Follow-up ' + esc(fuText(l.followup_date.slice(0, 16).replace('T', ' '))) : 'No follow-up set'}${l.lead_source ? ' · ' + esc(l.lead_source) : ''}${l.today_call_status ? ' · today: ' + esc(l.today_call_status.replace('_', ' ')) : ''} · CRM #${l.id}</small></div><span class="muted pr">${esc((l.procedure_category && l.procedure_category.name) || '')}</span><button class="btn sm good" ${ok ? `onclick="deskAct('callCrm',${l.id})"` : `disabled title="${l.mobile ? 'The CRM cannot place calls by lead ID yet' : 'No number in the CRM'}"`}>${ico('phone')}Call</button></div>`; }).join('')}</div>` : '<div class="empty">Nothing in this list right now.</div>'}</div>`;
}
// ---- CRM lead lookup (GET /leads/lookup?phone= through /api/crm/lookup?leadId=) ----
// Who the patient on the desk (or a missed call) is in the CRM: the server looks up the number of a dialer lead this
// person may open. Kept 2 minutes per lead so the desk's redraws do not call the CRM again; "Look up again" forces it.
const LK = new Map(), LK_PHASES = ['offer', 'dial', 'incoming', 'talk', 'hold', 'wrap'];
let LKOFF = false;
async function loadLookup(id, redraw, force) {
  const c = LK.get(id); if (LKOFF || ME.auth_source !== 'crm' || (!force && c && (c.loading || Date.now() - c.at < 120000))) return;
  LK.set(id, { loading: true, at: 0 }); if (force) redraw();
  let v; try { const r = await api('/api/crm/lookup?leadId=' + id, { crm: true }); v = { found: !!r.found, lead: r.data && r.data.lead, msg: r.message }; }
  catch (e) { if (/does not sign in through the CRM/.test(e.message)) LKOFF = true; v = { err: e.message }; }
  LK.set(id, Object.assign(v, { at: Date.now() })); redraw();
  if (v.found && redraw === deskRender) loadHistory(id, redraw, 1);   // the desk shows the history; Missed calls only the line
}
window.loadLookup = loadLookup;
// ---- CRM call history (GET /leads/lookup/{lead}/call-logs through /api/crm/call-logs) ----
// Loaded with the lookup, newest first, 5 at a time; "Show more" asks for the next page and adds it below.
async function loadHistory(id, redraw, page) {
  const c = LK.get(id); if (!c || !c.found) return; const h = c.logs = page > 1 && c.logs ? c.logs : { rows: [], meta: null };
  h.loading = true; h.err = ''; if (page > 1) redraw();
  try { const r = await api(`/api/crm/call-logs?crmLeadId=${c.lead.id}&leadId=${id}&page=${page}&per_page=5`, { crm: true }); h.rows = h.rows.concat(r.data.call_logs); h.meta = r.data.meta || null; }
  catch (e) { h.err = e.message; }
  h.loading = false; if (LK.get(id) === c) redraw();
}
window.loadHistory = loadHistory;
const crmSecs = v => { const m = /^(\d+):(\d\d):(\d\d)$/.exec(String(v || '')); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };
function crmHistory(id, c, redraw) {
  const h = c.logs; if (!h) return '';
  const more = h.meta && h.meta.page < h.meta.last_page;
  const rows = h.rows.map(x => { const s = crmSecs(x.call_duration), good = x.call_status === 'connected';
    return `<div><span class="rp ${good ? 'good' : 'bad'}">${esc(x.call_status_label || x.call_status || '–')}</span><div><b>${esc(crmDate(x.call_date) || '–')}</b>${s != null ? ' <span class="muted">· ' + dur(s) + '</span>' : ''}${x.called_by && x.called_by.name ? ' <span class="muted">· ' + esc(x.called_by.name) + '</span>' : ''}<small>${[x.lead_status && x.lead_status.name, x.procedure_category && x.procedure_category.name, x.cost_given_label, x.followup_date && 'follow-up ' + crmDate(x.followup_date)].filter(Boolean).map(esc).join(' · ')}${x.description ? '<br>' + esc(x.description) : ''}</small></div></div>`; }).join('');
  return `<h4 class="gapt">Call history <span class="sub">${h.meta ? plural(h.meta.total, 'call') + ' in the CRM' : ''}</span></h4>
    ${h.err ? `<div class="empty"><b>Could not load the call history</b><p>${esc(h.err)}</p><button class="btn sm" onclick="loadHistory(${id},${redraw},${(h.meta ? h.meta.page : 0) + 1})">Try again</button></div>` : ''}
    ${rows ? `<div class="ql">${rows}</div>` : !h.loading && !h.err ? '<div class="empty">No calls in the CRM yet.</div>' : ''}
    ${h.loading ? '<div class="muted">Loading the call history…</div>' : more ? `<button class="btn sm" onclick="loadHistory(${id},${redraw},${h.meta.page + 1})">Show more</button>` : ''}`;
}
const crmDate = v => v ? fuText(String(v).slice(0, 16).replace('T', ' ')) : '';
function crmLeadCard(id) {
  if (LKOFF || ME.auth_source !== 'crm') return ''; const c = LK.get(id);
  const head = t => `<h3>In the CRM ${t || ''}<span class="r"><button class="btn sm" ${!c || c.loading ? 'disabled' : ''} onclick="loadLookup(${id},deskRender,true)">${!c || c.loading ? 'Looking up…' : 'Look up again'}</button></span></h3>`;
  if (!c || c.loading) return `<div class="card gap">${head()}<div class="empty">Looking up this number in the CRM…</div></div>`;
  if (c.err) return `<div class="card gap">${head()}<div class="empty"><b>Could not look up this number</b><p>${esc(c.err)}</p></div></div>`;
  if (!c.found) return `<div class="card gap">${head()}<div class="empty">No lead with this number in the CRM.</div></div>`;
  const l = c.lead, f = (n, v, wide) => v ? `<div${wide ? ' class="wide"' : ''}><dt>${n}</dt><dd>${esc(v)}</dd></div>` : '';
  const flags = [l.is_opportunity_dump && 'In the opportunity dump', l.is_opportunity_pool_unclaimed && 'Unclaimed in the opportunity pool'].filter(Boolean).join(' · ');
  return `<div class="card gap">${head(`<span class="sub">CRM #${l.id}${l.lead_owner_name ? ' · owner ' + esc(l.lead_owner_name) : ''}</span>`)}<dl class="facts">
    <div><dt>Name</dt><dd>${esc(l.name)}</dd></div><div><dt>Status</dt><dd>${l.lead_status_id ? gradeTag(l.lead_status_id) + ' ' : ''}${esc(l.lead_status_name || '–')}</dd></div>
    ${f('Stage', l.lead_stage_name)}${f('Interested in', l.procedure_category_name)}${f('Came from', l.lead_source_name)}${f('City', [l.city, l.state_name, l.country_name].filter(Boolean).join(', '))}
    ${f('Follow-up due', crmDate(l.followup_date))}${f('In the CRM since', crmDate(l.created_at))}${f('Note', flags, 1)}${f('Description', l.description, 1)}</dl>${crmHistory(id, c, 'deskRender')}</div>`;
}
// the same lookup, one row at a time, in Missed calls (only when asked: a table of rows must not call the CRM for each)
function crmMiss(id) {
  if (LKOFF || ME.auth_source !== 'crm' || !id) return ''; const c = LK.get(id);
  if (!c) return `<div><button class="btn sm" onclick="loadLookup(${id},rerender)">Look up in CRM</button></div>`;
  if (c.loading) return '<div class="muted">Looking up in the CRM…</div>';
  if (c.err) return `<div class="is-bad">${esc(c.err)} <button class="btn sm" onclick="loadLookup(${id},rerender,true)">Try again</button></div>`;
  if (!c.found) return '<div class="muted">Not in the CRM</div>';
  return `<div class="muted">CRM #${c.lead.id} · ${esc(c.lead.name)}${c.lead.lead_status_name ? ' · ' + esc(c.lead.lead_status_name) : ''}${c.lead.lead_owner_name ? ' · ' + esc(c.lead.lead_owner_name) : ''}</div>`;
}
const leadHead = (l, extra) => `<div class="lh"><div class="av">${esc(l.name ? l.name.split(' ').map(w => w[0]).join('').slice(0, 2) : '?')}</div><div><h2>${esc(l.name || 'New caller')}</h2><div class="num">${esc(l.phone)}</div></div><span class="sp"></span>${l.id && ['talk', 'hold', 'wrap', 'failed'].includes(DESK.phase) ? `<button class="btn sm" onclick="leadForm(${l.id})">${l.name ? 'Edit details' : 'Create lead'}</button>` : ''}${extra || ''}</div>`;
const leadFacts = l => `<dl class="facts"><div><dt>Grade</dt><dd>${gradeTag(l.grade)} ${esc(gradeText(l.grade))}</dd></div><div><dt>Interested in</dt><dd>${esc(l.procedure || '–')}</dd></div><div><dt>Came from</dt><dd>${esc(l.source || '–')}</dd></div><div><dt>City</dt><dd>${esc(l.city || '–')}</dd></div><div><dt>Follow-up due</dt><dd>${esc(l.followup_at ? fuText(l.followup_at) : 'None set')}</dd></div><div><dt>Attempts so far</dt><dd>${l.attempts || 0}</dd></div>${l.last_comment ? `<div class="wide"><dt>Last note</dt><dd>${esc(l.last_comment)}</dd></div>` : ''}${l.notes ? `<div class="wide"><dt>Notes on this patient</dt><dd>${esc(l.notes)}</dd></div>` : ''}</dl>`;
const fuText = s => { const d = new Date(s.replace(' ', 'T')); return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' + s.slice(11, 16); };
// what the CRM said about this break (POST /user-breaks/start, sent by the server when the break began)
const crmBreakNote = b => !b ? '' : b.state === 'sending' ? '<p class="muted">Telling the CRM…</p>'
  : b.state === 'on' ? '<p class="muted">The CRM has this break.</p>'
  : b.state === 'dry_run' || b.state === 'already' ? `<p class="muted">${esc(b.msg)}</p>`
  : `<p class="is-bad">The CRM did not take this break: ${esc(b.msg)}${b.final ? '' : ' <button class="btn sm" onclick="act(\'/api/agent/crm-break-retry\').catch(()=>{})">Try again</button>'}</p>`;
const STAGE = {
  off: () => '<div class="card empty big"><b>You are not taking calls</b><p>Open MicroSIP and put your headset on, then go ready.</p><button class="btn pri lg" onclick="deskAct(\'ready\')">Go ready</button></div>',
  break: d => `<div class="card empty big"><b>${esc(d.breakReason)}</b><div class="bigt" data-since="${d.since}"></div><p>${CFG.breaks[d.breakReason] ? 'Allowed time: ' + CFG.breaks[d.breakReason] + ' minutes' : CFG.breaks[d.breakReason] === null ? 'No time limit for this break.' : 'This break is not on the approved list. Your manager can see it.'}</p>${crmBreakNote(d.crmBreak)}<button class="btn good lg" onclick="deskAct('ready')">End break</button></div>`,
  ready: d => { const F = { all: ['All', () => true], missed: ['Missed calls', l => l.callback_id], due: ['Follow-ups due', l => !l.callback_id && l.followup_at], fresh: ['New leads', l => !l.callback_id && !l.followup_at] }; const rows = d.queue.filter(F[DKF][1]);
    return `<div class="card"><h3>Up next <span class="sub">missed calls first, then follow-ups that are due</span><span class="r"><button class="btn pri" ${rows.length ? '' : 'disabled'} onclick="deskAct('start',DKF)">${ico('play')}Start calling session</button></span></h3>
     <div class="sctabs flat">${Object.entries(F).map(([k, [n, fn]]) => `<button class="${DKF === k ? 'on' : ''}" onclick="DKF='${k}';deskRender()">${n} <em>${d.queue.filter(fn).length}</em></button>`).join('')}</div>
     ${rows.length ? `<div class="ql">${rows.slice(0, 40).map(l => `<div>${gradeTag(l.grade)}<div><b>${esc(l.name)}</b> <span class="muted num">${esc(l.phone)}</span><small>${l.callback_id ? `<span class="is-bad">Missed call ${ago(l.missed_at)}</span>` : l.followup_at ? 'Follow-up ' + esc(fuText(l.followup_at)) : 'New lead · ' + esc(l.source || '')}${l.last_comment ? ' · ' + esc(l.last_comment) : ''}</small></div><span class="muted pr">${esc(l.procedure || '')}</span><button class="btn sm good" onclick="deskAct('call',${l.id})">${ico('phone')}Call</button></div>`).join('')}</div>` : '<div class="empty">Nothing in this list right now.</div>'}</div>`; },
  offer: d => `<div class="card stage">${leadHead(d.lead, d.countdown ? `<div class="ring" style="--p:0"><b data-left></b><small>sec</small></div>` : '')}${leadFacts(d.lead)}<div class="acts"><button class="btn good lg" onclick="deskAct('callNow')">${ico('phone')}Call now</button>${d.countdown ? `<button class="btn lg" onclick="deskAct('holdOffer')">${d.countdown.paused ? 'Resume countdown' : 'Pause countdown'}</button>` : ''}<select aria-label="Skip this patient" onchange="if(this.value)deskAct('skip',this.value)"><option value="">Skip…</option><option value="later">Call later (1 hour)</option><option value="handled">Already handled</option><option value="wrong">Wrong number</option><option value="dnc">Asked not to be called</option></select><span class="sp"></span><button class="btn bad" onclick="deskAct('endSession')">End session</button></div></div>`,
  dial: d => { if (d.call.mode === 'whatsapp') return `<div class="card stage">${leadHead(d.lead)}<div class="why"><b>WhatsApp call</b><p>Press the call button in the WhatsApp chat, then tell us how it went.</p></div><div class="acts"><button class="btn good lg" onclick="deskAct('waAnswered')">Patient answered</button><button class="btn lg" onclick="deskAct('waNoAnswer')">No answer</button></div></div>`;
    const s = ['Your softphone', 'Patient’s phone', 'Connected']; return `<div class="card stage">${leadHead(d.lead, d.call.sim ? `<span class="muted">From SIM ${d.call.sim}</span>` : '')}<ol class="steps">${s.map((n, i) => `<li class="${i < d.step ? 'done' : i === d.step ? 'on' : ''}">${i < d.step ? ico('check') : `<i>${i + 1}</i>`}<span>${n}${i === d.step ? '<small>ringing…</small>' : ''}</span></li>`).join('')}</ol>${leadFacts(d.lead)}<div class="acts"><button class="btn bad lg" onclick="deskAct('cancel')">${ico('end')}Cancel call</button></div></div>`; },
  incoming: d => `<div class="card stage incoming">${leadHead(d.lead, `<div class="ring" style="--p:0"><b data-left></b><small>sec</small></div>`)}${d.lead.id ? leadFacts(d.lead) : '<p class="lead">This number is not in the CRM. You can create a lead in the wrap-up.</p>'}<div class="acts"><button class="btn good lg" onclick="deskAct('answer')">${ico('phone')}Answer</button><button class="btn bad lg" onclick="deskAct('decline')">Decline</button><span class="muted">If you do not answer, the call goes to the next free agent.</span></div></div>`,
  talk: d => callStage(d), hold: d => callStage(d),
  failed: d => { const r = RES[d.result] || [d.result, 'mid', '']; return `<div class="card stage">${leadHead(d.lead, resPill(NOCALL.includes(d.result) ? 'cancelled' : d.result))}<div class="why"><b>${esc(r[0])}</b><p>${esc(r[2])}</p>${NOCALL.includes(d.result) ? '' : '<p class="muted">Saved automatically. You do not need to fill in a wrap-up.</p>'}</div><div class="acts">${['invalid_number', 'crm_dnc'].includes(d.result) ? '' : `<button class="btn good lg" onclick="deskAct('redial')">${ico('phone')}Call again</button>`}<button class="btn pri lg" onclick="deskAct('next')">${d.session ? 'Next patient' : 'Back to list'}</button></div></div>`; },
  wrap: d => `<div class="card stage slim">${leadHead(d.lead, `<div class="wt"><small>Time to save</small><b data-wrap></b></div>`)}<div class="muted">${d.call.dir === 'in' ? 'Incoming' : 'Outgoing'} call · talked ${dur(d.call.talk)}${d.call.by ? ' · ' + esc(d.call.by) + ' ended the call' : ''}</div></div>`,
};
const callStage = d => `<div class="card stage ${d.phase === 'hold' ? 'held' : 'oncall'}">${leadHead(d.lead, `<div class="calltime"><small>${d.phase === 'hold' ? 'On hold' : 'Talking'}</small><b data-since="${d.phase === 'hold' ? d.since : d.call.connect}"></b></div>`)}${d.lead.id ? leadFacts(d.lead) : ''}<div class="acts"><button class="btn lg" onclick="deskAct('hold')">${ico(d.phase === 'hold' ? 'play' : 'pause')}${d.phase === 'hold' ? 'Resume' : 'Hold'}</button><select aria-label="Transfer the call" onchange="if(this.value)deskAct('transfer',this.value)"><option value="">Transfer to…</option>${(d.peers || []).map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><span class="sp"></span><button class="btn stop lg" onclick="deskAct('hangup')">${ico('end')}End call</button></div></div>`;
function deskSide(d) {
  const h = d.lead && d.lead.history || [], onLead = !['ready', 'off', 'break'].includes(d.phase);
  return `<div class="card"><h3>My day</h3><div class="mini"><div><span>Calls</span><b>${d.day.calls}</b></div><div><span>Connected</span><b>${d.day.connected}</b></div><div><span>Talk time</span><b>${dur(d.day.talk)}</b></div></div></div>
   ${onLead ? `<div class="card gap"><h3>Earlier calls with this patient</h3>${h.length ? `<div class="hist">${h.map(c => `<div><div>${resPill(c.result)}<span class="muted">${dts(c.start)}</span></div>${c.comment ? `<p>${esc(c.comment)}</p>` : ''}<small>${c.direction === 'in' ? 'Incoming' : 'Outgoing'}${c.talk_sec ? ' · talked ' + mss(c.talk_sec) : ''}${c.agent ? ' · ' + esc(c.agent) : ''}</small></div>`).join('')}</div>` : '<div class="muted">This is the first call.</div>'}</div><div class="card gap"><h3>What to say</h3>${d.script ? `<p class="script">${esc(d.script.replace(/\{agent\}/g, ME.name).replace(/\{recording_notice\}/g, CFG.recordingNotice || ''))}</p>` : '<ol class="say"><li>Give your name and say the call is from AK Clinics.</li><li>Say the call is recorded for quality.</li><li>Ask about the concern, how long, and any earlier treatment.</li><li>Ask for photos on WhatsApp.</li><li>Offer a consultation at the nearest clinic.</li></ol>'}</div>`
    : `<div class="card gap"><h3>Dial a number</h3><form class="flex" onsubmit="event.preventDefault();deskAct('dialNumber',this.n.value)"><input name="n" type="text" inputmode="numeric" maxlength="10" placeholder="10-digit mobile" aria-label="Mobile number" style="flex:1"><button class="btn good" ${d.phase === 'ready' ? '' : 'disabled'}>${ico('phone')}Call</button></form><p class="muted">Numbers on the do-not-call list are refused.</p></div>${can('call.intl') ? `<div class="card gap"><h3>International call <span class="sub" id="intlFree">${CFG.intl ? CFG.intl.free + ' of ' + CFG.intl.total + ' SIMs free' : ''}</span></h3><form class="flex" onsubmit="event.preventDefault();intlDial()"><select id="intlCc" aria-label="Country" style="width:120px" onchange="intlLimit()">${intlOptions()}</select><input id="intlNum" onfocus="intlLimit()" type="text" inputmode="numeric" placeholder="Number" aria-label="International number" style="flex:1;min-width:0"><button class="btn good" ${d.phase === 'ready' ? '' : 'disabled'}>${ico('phone')}Call</button></form></div>` : ''}`}`;
}
function deskTick() {
  if (ROUTE !== 'desk') return; const t = now(), d = DESK;
  document.querySelectorAll('.dk [data-since]').forEach(e => { e.textContent = d.phase === 'off' ? '' : mss((t - +e.dataset.since) / 1000); });
  const L = $('[data-left]'), c = d.countdown; if (L && c) { const left = c.paused ? c.left : Math.max(0, c.until - t); L.textContent = Math.ceil(left / 1000); L.parentElement.style.setProperty('--p', left / c.total); }
  const W = $('[data-wrap]'); if (W) { const left = d.wrapLimit - (t - d.since) / 1000; W.textContent = left > 0 ? mss(left) : 'Over by ' + mss(-left); W.className = left < 15 ? 'is-bad' : ''; }
}
setInterval(deskTick, 250);

function wrapForm(l) {
  const times = {}; for (let m = 600; m <= 1140; m += 30) { const k = pad(Math.floor(m / 60)) + ':' + pad(m % 60); times[k] = k; }
  const t = new Date(now() + 86400000), day = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`, pc = procId(l.procedure);
  return `<h3>Wrap-up <span class="sub" id="wfHint"></span></h3><form id="wf" autocomplete="off" novalidate>
   ${l.name || l.id && l.name === undefined ? '' : '<div class="row"><label class="f grow">Patient name *<input name="newName" type="text"></label></div>'}
   <div class="row"><label class="f grow">Grade after this call *<select name="grade">${opt(LSTAT, l.grade || '', 'Choose a grade')}</select></label><label class="f grow">Procedure<select name="pc">${opt(procOpts(pc), pc, 'Not discussed')}</select></label></div>
   <label class="f gap">What was discussed? *<textarea name="note" rows="3" placeholder="What the patient said, and the next step"></textarea></label>
   <div class="row gap" id="wfFu"><label class="f">Next follow-up *<input type="date" name="day" value="${day}" min="${day.slice(0, 8)}01"></label><label class="f">Time *<select name="time">${opt(times, '11:00')}</select></label><div class="qk">${[['Tomorrow', 1], ['3 days', 3], ['1 week', 7]].map(([n, k]) => `<button type="button" class="btn sm" data-d="${k}">${n}</button>`).join('')}</div><span class="muted" id="wfFuMax"></span></div>
   <div class="note gap" id="wfAppt" hidden>For this grade the CRM sets the follow-up from the patient’s appointment, so none is asked here. Book the appointment in the CRM.</div>
   <div class="note gap" id="wfLost" hidden>Lost leads need no follow-up. <label class="chk"><input type="checkbox" name="dnc"> The patient asked not to be called again</label></div>
   <div class="row gap" id="wf6c" hidden><label class="f">When do they want it? *<select name="tpd">${opt(TPD, '', 'Choose')}</select></label><label class="f">Expected procedure date *<input type="date" name="epd" min="${day}"></label><label class="f">Patient’s budget (₹) *<input type="number" name="budget" min="0" step="any"></label><label class="f">Cost given<select name="cost">${opt(COSTS, '', 'Not discussed')}</select></label></div>
   <div class="acts"><button class="btn pri lg" id="wfGo">Save wrap-up</button><span id="wfErr" class="ferr" role="alert"></span></div></form>`;
}
// what the form holds → what the server saves
const wrapBody = b => ({ statusId: b.grade, comment: b.note, followup: b.followup, pc: +b.pc || null, tpd: b.tpd || null, epd: b.epd || null, budget: +b.budget || null, cost: b.cost || null, dnc: !!b.dnc, newName: b.newName || null });
function bindWrap(callId) {
  const f = $('#wf'), sync = () => { const g = +f.grade.value, lost = NO_FU.includes(g), appt = !lost && !!fuRule(g).appt; $('#wfFu').hidden = lost || appt; $('#wfAppt').hidden = !appt; $('#wfLost').hidden = !lost; $('#wf6c').hidden = g !== 21; f.day.max = fuMaxDay(g); $('#wfFuMax').textContent = fuRule(g).max ? `at most ${plural(fuRule(g).max, 'day')} ahead for this grade` : ''; };
  if (callId && DESK.draft && DESK.draft.id === callId) for (const [k, v] of Object.entries(DESK.draft.v)) if (f[k]) { if (f[k].type === 'checkbox') f[k].checked = true; else f[k].value = v; }   // half-written before opening another page
  if (callId) f.addEventListener('input', () => { DESK.draft = { id: callId, v: Object.fromEntries(new FormData(f)) }; });
  f.grade.onchange = sync; sync();
  f.querySelectorAll('[data-d]').forEach(b => { b.onclick = () => { const t = new Date(now() + b.dataset.d * 86400000); f.day.value = `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; }; });
  f.onsubmit = e => { e.preventDefault(); const lost = NO_FU.includes(+f.grade.value) || !!fuRule(+f.grade.value).appt, is6c = +f.grade.value === 21; let err = '';
    if (f.newName && !f.newName.value.trim() && !(callId && DESK.lead && DESK.lead.name)) err = 'Enter the patient’s name.'; else if (!f.grade.value) err = 'Choose a grade.'; else if (f.note.value.trim().length < 5) err = 'Write a short note about the call.'; else if (!lost && (!f.day.value || new Date(f.day.value + 'T' + f.time.value) <= new Date())) err = 'Choose a follow-up time in the future.'; else if (!lost && fuTooFar(+f.grade.value, f.day.value, f.time.value)) err = fuTooFar(+f.grade.value, f.day.value, f.time.value); else if (+f.grade.value === 21 && (!f.tpd.value || !f.epd.value || !(+f.budget.value > 0))) err = 'For this grade, fill in when they want it, the expected date and the budget.';
    $('#wfErr').textContent = err; if (!err) deskAct('save', { grade: +f.grade.value, note: f.note.value.trim(), followup: lost ? null : f.day.value + ' ' + f.time.value, pc: f.pc.value, tpd: is6c ? f.tpd.value : '', epd: is6c ? f.epd.value : '', budget: is6c ? f.budget.value : '', cost: is6c ? f.cost.value : '', dnc: NO_FU.includes(+f.grade.value) && f.dnc.checked, newName: f.newName ? f.newName.value.trim() : '' }); };
}

// ======================= MISSED CALLS & CALLBACKS =======================
let CBT = 'open', CBROWS = [];
const CBST = { pending: ['Not called yet', 'bad'], attempted: ['Tried, not reached', 'mid'], connected: ['Reached', 'good'], closed: ['Closed', 'off'] };
const CLOSE = { reached_other_way: 'Reached another way', wrong_number: 'Wrong number', spam: 'Spam call', duplicate: 'Duplicate', other: 'Other', reached: 'Reached by phone' };
VIEWS.callbacks = async () => {
  if (!$('#cb')) $('#main').innerHTML = '<div id="cb"><div class="card empty">Loading…</div></div>';
  let wraps = []; try { CBROWS = await api('/api/callbacks'); if (isCaller(ME)) wraps = await api('/api/agent/pending-wrapups'); } catch (e) { $('#main').innerHTML = failBox(e); return; }
  if (ROUTE !== 'callbacks') return; const open = CBROWS.filter(c => ['pending', 'attempted'].includes(c.status)), done = CBROWS.filter(c => !open.includes(c)), boss = can('leads.assign');
  const tabs = [['open', 'To call back', open.length], ['done', 'Finished today', done.length]].concat(isCaller(ME) ? [['wrap', 'My unfinished wrap-ups', wraps.length]] : []);
  const col = [{ k: 'lead_name', n: 'Patient', l: 1, f: (v, c) => `<b>${esc(v || 'Unknown caller')}</b> ${c.lead_name ? gradeTag(c.grade) : ''}<div class="muted num">${esc(c.phone)}</div>${crmMiss(c.lead_id)}` }, { k: 'last_missed_at', n: 'Last missed', l: 1, f: v => `${hm(v)}<div class="${now() - v > 3600000 && CBT === 'open' ? 'is-bad' : 'muted'}">${ago(v)}</div>` }, { k: 'missed_count', n: 'Times' }, { k: 'attempts', n: 'We tried' }, { k: 'status', n: 'Status', l: 1, f: (v, c) => `<span class="rp ${CBST[v][1]}">${CBST[v][0]}</span>${v === 'closed' ? ` <span class="muted">${CLOSE[c.close_reason] || ''}</span>` : ''}` }]
    .concat(boss ? [{ k: 'owner', n: 'Assigned to', l: 1, f: v => v ? esc(v) : '<b class="is-bad">Nobody</b>' }] : []).concat(CBT === 'open' ? [{ k: 'id', n: '', f: (v, c) => (isCaller(ME) && c.owner_user_id === ME.id && c.lead_id ? `<a class="btn sm good" href="#desk" onclick="deskCall(${c.lead_id})">${ico('phone')}Call</a> ` : '') + (boss ? `<button class="btn sm" onclick="cbAssign(${v})">Reassign</button> <button class="btn sm" onclick="cbClose(${v})">Close</button>` : '') }] : []);
  $('#main').innerHTML = `<div id="cb"><div class="sctabs">${tabs.map(([k, n, c]) => `<button class="${CBT === k ? 'on' : ''}" onclick="CBT='${k}';rerender()">${n} <em>${c}</em></button>`).join('')}</div>
   <div class="card">${CBT === 'wrap' ? `<h3>Calls without a wrap-up <span class="sub">the form closed before it was saved, so the CRM does not have these yet</span></h3>${wraps.length ? `<div class="ql">${wraps.map(c => `<div>${gradeTag(c.grade)}<div><b>${esc(c.lead_name || 'Unknown caller')}</b> <span class="muted num">${esc(c.phone)}</span><small>${hm(c.start)} · ${c.direction === 'in' ? 'incoming' : 'outgoing'} · talked ${mss(c.talk_sec)}</small></div><span></span><button class="btn sm pri" onclick="lateWrap('${c.id}')">Fill in</button></div>`).join('')}</div>` : '<div class="empty">All your calls are wrapped up.</div>'}`
    : `<h3>${CBT === 'open' ? 'Patients waiting for a call back' : 'Finished today'} <span class="sub">${CBT === 'open' ? 'oldest first; the entry closes by itself when we reach the patient' : ''}</span><span class="r">${csvBtn('cbt')}</span></h3>${(CBT === 'open' ? open : done).length ? table('cbt', col, (CBT === 'open' ? open : done).sort((a, b) => a.last_missed_at - b.last_missed_at)) : `<div class="empty">${CBT === 'open' ? 'Nobody is waiting for a call back.' : 'Nothing finished yet today.'}</div>`}`}</div></div>`;
  window._wraps = wraps;
};
window.cbAssign = id => { const c = CBROWS.find(x => x.id === id); modal(`<h2>Reassign ${esc(c.lead_name || 'this caller')}</h2><label class="f">Who should call back?<select id="cbU">${USERS.filter(isCaller).map(u => `<option value="${u.id}" ${u.id === c.owner_user_id ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></label><div class="ctl"><button class="btn pri" onclick="act('/api/callbacks/${id}/assign',{userId:+$('#cbU').value}).then(()=>{closeModal();toast('Reassigned');rerender()})">Reassign</button><button class="btn" onclick="closeModal()">Cancel</button></div>`); };
window.cbClose = id => modal(`<h2>Close without calling back</h2><label class="f">Reason<select id="cbR">${opt(Object.fromEntries(Object.entries(CLOSE).filter(([k]) => k !== 'reached')))}</select></label><div class="ctl"><button class="btn pri" onclick="act('/api/callbacks/${id}/close',{reason:$('#cbR').value}).then(()=>{closeModal();toast('Closed');rerender()})">Close callback</button><button class="btn" onclick="closeModal()">Cancel</button></div>`);
window.lateWrap = id => { const c = window._wraps.find(x => x.id === id); modal(`<div class="card">${wrapForm({ id: c.lead_name ? c.lead_id : null, grade: c.grade, procedure: c.procedure })}</div>`); bindWrap(); $('#wfHint').textContent = (c.lead_name || 'Unknown caller') + ' · ' + hm(c.start); const f = $('#wf'), check = f.onsubmit; f.onsubmit = async e => { const keep = DESK.driver; DESK.driver = { save: b => { act('/api/agent/pending-wrapups/' + id, wrapBody(b)).then(() => { closeModal(); toast('Wrap-up saved'); rerender(); }, () => {}); } }; check(e); DESK.driver = keep; }; };

// ======================= LIVE CALLS =======================
let MON = null;
const LCS = { talk: 'Talking', hold: 'On hold', agent_ring: 'Ringing agent', dialing: 'Calling patient', ringing: 'Patient ringing', queued: 'Waiting for an agent', acw: 'Wrap-up' };
VIEWS.livecalls = () => { $('#main').innerHTML = '<div id="lcMon"></div><div class="kpis five" id="lcK"></div><div class="card"><h3>Calls right now <span class="sub">Listen: nobody hears you · Whisper: only the agent hears you · Join: everyone hears you</span></h3><div id="lcL"></div></div>'; LIVE.livecalls(); };
LIVE.livecalls = () => {
  if (!$('#lcL')) return VIEWS.livecalls();   // an older page that finished loading late may have drawn over this one
  if (!SNAP || !SNAP.calls) return; const t = now(), C = SNAP.calls.filter(c => c.state !== 'acw'), n = f => C.filter(f).length, q = C.filter(c => c.state === 'queued');
  if (MON && !C.some(c => c.id === MON.id)) { toast('The call you were monitoring has ended'); MON = null; }
  $('#lcMon').innerHTML = MON ? `<div class="monbar">${ico('ear')}<div><b>${{ listen: 'Listening to', whisper: 'Whispering to', barge: 'Joined the call of' }[MON.mode]} ${esc(MON.name)}</b><small class="num">${mss((t - MON.since) / 1000)}</small></div><span class="sp"></span>${[['listen', 'Listen'], ['whisper', 'Whisper'], ['barge', 'Join']].map(([m, l]) => `<button class="btn sm ${MON.mode === m ? 'cur' : ''}" onclick="monStart('${MON.id}','${m}')">${l}</button>`).join('')}<button class="btn sm stop" onclick="monStop()">Leave</button></div>` : '';
  $('#lcK').innerHTML = kpi('Talking', n(c => c.state === 'talk'), n(c => c.state === 'hold') + ' on hold') + kpi('Incoming', n(c => c.dir === 'in'), n(c => c.state === 'agent_ring') + ' ringing an agent') + kpi('Outgoing', n(c => c.dir === 'out'), n(c => ['dialing', 'ringing'].includes(c.state)) + ' being dialled') + kpi('Waiting in queue', q.length, q.length ? 'longest ' + mss(Math.max(...q.map(c => (t - c.queuedAt) / 1000))) : 'nobody is waiting', q.length ? 'is-bad' : '') + kpi('Free agents', SNAP.agents.filter(a => a.state === 'IDLE').length, SNAP.agents.filter(a => a.state !== 'OFF').length + ' signed in');
  const key = C.map(c => c.id + c.state).join() + (MON ? MON.id + MON.mode : ''); if ($('#lcL').dataset.key === key) { document.querySelectorAll('#lcL [data-t]').forEach(e => { e.textContent = mss((t - e.dataset.t) / 1000); }); return; }
  const ord = { queued: 0, talk: 1, hold: 1, agent_ring: 2, ringing: 3, dialing: 4 }; C.sort((a, b) => ord[a.state] - ord[b.state] || a.start - b.start);
  $('#lcL').dataset.key = key; $('#lcL').innerHTML = C.length ? `<div class="tw"><table><thead><tr><th class="l">Agent</th><th class="l">Patient</th><th class="l">Direction</th><th class="l">State</th><th>Time</th><th></th></tr></thead><tbody>${C.map(c => { const a = SNAP.agents.find(x => x.id === c.userId), live = ['talk', 'hold'].includes(c.state);
    return `<tr class="${MON && MON.id === c.id ? 'monrow' : ''}"><td class="l">${a ? `<b>${esc(a.name)}</b><div class="muted">${esc(a.team || '')}</div>` : '<span class="muted">No agent yet</span>'}</td><td class="l">${esc(c.leadName || 'Unknown caller')}<div class="muted num">${esc(c.phone)}</div></td><td class="l">${dirTag(c.dir)}</td><td class="l"><span class="dot" style="background:${c.state === 'talk' ? ST.TALK[1] : c.state === 'hold' ? ST.HOLD[1] : c.state === 'queued' ? 'var(--danger)' : ST.RING[1]}"></span> ${LCS[c.state] || esc(c.state)}</td><td data-t="${c.connect || c.queuedAt || c.start}">${mss((t - (c.connect || c.queuedAt || c.start)) / 1000)}</td><td>${live && can('monitor.listen') ? `<button class="btn sm" onclick="monStart('${c.id}','listen')">Listen</button> <button class="btn sm" onclick="monStart('${c.id}','whisper')">Whisper</button> <button class="btn sm" onclick="monStart('${c.id}','barge')">Join</button>` : ''}</td></tr>`; }).join('')}</tbody></table></div>` : '<div class="empty">No calls at this moment.</div>';
};
window.monStart = async (id, mode) => { const c = SNAP.calls.find(x => x.id === id), a = c && SNAP.agents.find(x => x.id === c.userId); if (!a) return; try { await act('/api/sup/monitor', { callId: id, mode }); } catch (e) { return; } MON = { id, mode, name: a.name, since: MON && MON.id === id ? MON.since : now() }; LIVE.livecalls(); };
window.monStop = () => { act('/api/sup/monitor/leave', { callId: MON.id }).catch(() => {}); MON = null; LIVE.livecalls(); };

// ======================= CALLS + TRACE =======================
let TF = { userId: '', result: '', dir: '', q: '', minTalk: '' };
VIEWS.trace = async () => {
  if (!$('#tcT')) $('#main').innerHTML = '<div id="tcF"></div><div class="card" id="tcT">Loading…</div>';
  let rows; try { rows = await api('/api/calls?' + new URLSearchParams({ from: today0(), to: now(), limit: 500, userId: TF.userId, result: TF.result, q: TF.q, minTalk: TF.minTalk })); } catch (e) { $('#main').innerHTML = failBox(e); return; }
  if (ROUTE !== 'trace' || !$('#tcF')) return; rows = rows.filter(r => r.result !== 'dialing' && (!TF.dir || r.direction === TF.dir));
  const set = k => `onchange="TF.${k}=this.value;rerender()"`;
  $('#tcF').innerHTML = `<div class="filters"><label class="f">Search<input type="text" value="${esc(TF.q)}" placeholder="Patient, note or last 4 digits" ${set('q')} style="min-width:230px"></label><label class="f">Agent<select ${set('userId')}><option value="">All agents</option>${USERS.filter(isCaller).map(u => `<option value="${u.id}" ${String(u.id) === TF.userId ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></label><label class="f">Result<select ${set('result')}>${opt(Object.fromEntries(['connected', 'no_answer', 'busy', 'rejected', 'invalid_number', 'network_failure', 'missed', 'abandoned', 'cancelled'].map(k => [k, RES[k][0]])), TF.result, 'All results')}</select></label><label class="f">Direction<select ${set('dir')}>${opt({ in: 'Incoming', out: 'Outgoing' }, TF.dir, 'Both')}</select></label><label class="f">Talked at least<select ${set('minTalk')}>${opt({ 30: '30 seconds', 60: '1 minute', 180: '3 minutes' }, TF.minTalk, 'Any length')}</select></label>${Object.values(TF).some(Boolean) ? '<button class="btn" onclick="TF={userId:\'\',result:\'\',dir:\'\',q:\'\',minTalk:\'\'};rerender()">Clear filters</button>' : ''}</div>`;
  $('#tcT').innerHTML = `<h3>${rows.length === 500 ? 'Latest 500 calls' : plural(rows.length, 'call')} <span class="sub">today</span><span class="r">${can('reports.export') ? csvBtn('tct') : ''}</span></h3>${table('tct', [{ k: 'start', n: 'Time', l: 1, f: v => clk(v) }, { k: 'lead_name', n: 'Patient', l: 1, f: (v, c) => `<b>${esc(v || 'Unknown caller')}</b> <span class="muted num">${esc(c.phone)}</span>` }, { k: 'agent', n: 'Agent', l: 1, f: v => esc(v || '–') }, { k: 'direction', n: 'Direction', l: 1, f: dirTag, csv: v => v === 'in' ? 'Incoming' : 'Outgoing' }, { k: 'result', n: 'Result', l: 1, f: (v, c) => c.end ? resPill(v) : '<span class="rp mid">In progress</span>' }, { k: 'talk_sec', n: 'Talk', f: v => v ? mss(v) : '–' }, { k: 'status_id', n: 'Grade', l: 1, f: v => v ? gradeTag(v) : '–' }, { k: 'port', n: 'SIM', f: v => v ? +v.slice(-2) : '–' }, { k: 'comment', n: 'Note', l: 1, f: v => esc((v || '').slice(0, 45)), tip: v => v }, { k: 'id', n: '', f: (v, c) => c.end ? `<button class="btn sm" onclick="openTrace('${esc(v)}')">Details</button>` : '', csv: v => v }], rows)}`;
};
const TEV = { created: 'Call created', port_selected: 'SIM chosen', agent_leg_ringing: 'Agent’s softphone rings', agent_leg_answered: 'Agent’s softphone connects', agent_leg_failed: 'Agent’s softphone did not answer', customer_dialing: 'Dialling the patient', customer_ringing: 'Patient’s phone rings', customer_answered: 'Patient answers', queued: 'Waiting in the queue', offered: 'Offered to agent', agent_missed: 'Agent did not answer', answered_by_agent: 'Agent answers', bridged: 'Agent and patient are connected', recording_started: 'Recording starts', hold: 'Put on hold', unhold: 'Taken off hold', hangup: 'Call ends', wrapup_saved: 'Wrap-up saved', crm_queued: 'Ready to send to the CRM', abandoned: 'Patient gave up waiting', callback_created: 'Added to missed calls', agent_declined: 'Agent declined', monitor_join: 'Manager on the call', monitor_leave: 'Manager left the call', transfer: 'Transferred', crm_synced: 'Saved in the CRM', crm_failed: 'The CRM did not take it', recording_uploaded: 'Recording stored in the cloud', recording_failed: 'Recording problem', ivr_started: 'Menu plays', ivr_digit: 'Menu choice', amd_result: 'Answering machine check' };
const TEND = { hangup: 'bad', abandoned: 'bad', agent_missed: 'bad', customer_answered: 'good', answered_by_agent: 'good', bridged: 'good' };
window.openTrace = async id => {
  let x; try { x = await api('/api/calls/' + id + '/trace'); } catch (e) { toast('⚠ ' + e.message); return; } const c = x.call, t0 = x.events[0].ts;
  const bar = [['Ring', c.ring_sec, 'var(--s-ring)'], ['Talk', c.talk_sec, 'var(--s-talk)'], ['Hold', c.hold_sec, 'var(--s-hold)'], ['Wrap-up', c.acw_sec, 'var(--s-acw)']].filter(b => b[1]);
  drawer(`<div class="flex"><h2 style="margin:0">${esc(c.lead_name || 'Unknown caller')}</h2>${resPill(c.result)}<span class="sp"></span><button class="btn sm" onclick="closeDrawer()" aria-label="Close">✕</button></div><div class="muted gapb">${c.direction === 'in' ? 'Incoming' : 'Outgoing'} · ${esc(c.phone)} · ${dts(c.start)} · ${esc(c.agent || 'no agent')}</div>
   <div class="card">${bar.length ? `<div class="tbar">${bar.map(b => `<i style="flex:${b[1]};background:${b[2]}" data-tip="${b[0]}: ${mss(b[1])}"></i>`).join('')}</div><div class="legend">${bar.map(b => `<span><span class="dot sq" style="background:${b[2]}"></span>${b[0]} <b>${mss(b[1])}</b></span>`).join('')}</div>` : ''}<dl class="facts gap"><div><dt>SIM used</dt><dd>${c.sim ? `SIM ${c.sim.port} · ${esc(c.sim.number)}` : '–'}</dd></div><div><dt>Who ended it</dt><dd>${esc({ agent: 'Agent', patient: 'Patient', customer: 'Patient', system: 'Network or dialer' }[c.hangup_by] || '–')}</dd></div><div><dt>Grade given</dt><dd>${c.status_id ? gradeTag(c.status_id) + ' ' + esc(gradeText(c.status_id)) : '–'}</dd></div><div><dt>Follow-up</dt><dd>${esc(c.followup ? fuText(c.followup) : '–')}</dd></div>${c.comment ? `<div class="wide"><dt>Agent’s note</dt><dd>${esc(c.comment)}</dd></div>` : ''}${c.result_detail ? `<div class="wide"><dt>Network reason</dt><dd>${esc(c.result_detail)}</dd></div>` : ''}</dl></div>
   <div class="card gap"><h3>Recording</h3>${['none', 'off', 'failed'].includes(x.recording.state) ? `<div class="muted">${{ none: c.result === 'connected' ? 'There is no recording of this call.' : 'Not recorded, because the call was not answered.', off: 'Recording is switched off for this campaign.', failed: 'The recording failed. The Admin has been alerted.' }[x.recording.state]}</div>` : x.recording.state === 'sample' ? `<div class="player"><button class="btn pri" disabled aria-label="Play">${ico('play')}</button><div><i></i></div><span class="num">${mss(x.recording.seconds)}</span></div><div class="muted">Sample calls have no sound.</div>` : `<audio controls preload="none" src="/api/recording/${esc(c.id)}" style="width:100%"></audio>`}</div>
   <div class="card gap"><h3>Step by step</h3><ol class="trc">${x.events.map(e => `<li class="${TEND[e.type] || ''}"><time>+${mss((e.ts - t0) / 1000)}</time><div><b>${TEV[e.type] || esc(e.type)}</b>${e.detail ? `<small>${esc(e.detail)}</small>` : ''}</div></li>`).join('')}</ol></div>`);
};

// ======================= ADMIN: CRM SYNC, RECORDING UPLOADS =======================
let QS = { crm: 'att', rec: 'att' };
const OST = { pending: ['Waiting', 'mid'], sending: ['Sending', 'mid'], synced: ['Sent', 'good'], failed: ['Refused by the CRM', 'bad'], dry_run: ['Dry run', 'off'], blocked: ['Lead not in the CRM', 'bad'] };
const UST = { pending: ['Waiting', 'mid'], converting: ['Converting', 'mid'], uploading: ['Uploading', 'mid'], verifying: ['Checking', 'mid'], done: ['Stored', 'good'], failed: ['Failed', 'bad'] };
async function queueView(box, kind, url, names, doneKey, cols, tiles, text) {
  let rows; try { rows = await api(url); } catch (e) { $('#main').innerHTML = failBox(e); return; }
  if (ROUTE !== box) return; const bad = ['failed', 'blocked'], F = { att: ['Needs attention', r => bad.includes(r.state)], wait: ['In progress', r => !bad.includes(r.state) && r.state !== doneKey && r.state !== 'dry_run'], done: [names[doneKey][0], r => r.state === doneKey], ...(kind === 'crm' && rows.some(r => r.state === 'dry_run') ? { dry: ['Dry run, not sent', r => r.state === 'dry_run'] } : {}) }; if (!F[QS[kind]]) QS[kind] = 'att'; const sel = rows.filter(F[QS[kind]][1]);
  $('#main').innerHTML = `<div class="kpis five">${tiles(rows)}</div><div class="sctabs">${Object.entries(F).map(([k, [n, f]]) => `<button class="${QS[kind] === k ? 'on' : ''}" onclick="QS.${kind}='${k}';rerender()">${n} <em>${rows.filter(f).length}</em></button>`).join('')}</div><div class="card"><h3>${F[QS[kind]][0]} <span class="sub">${text}</span></h3>${sel.length ? table('q' + kind, cols, sel) : '<div class="empty">Nothing here.</div>'}</div>`;
}
VIEWS.crmsync = () => queueView('crmsync', 'crm', '/api/admin/crm-outbox', OST, 'synced', [{ k: 'created_at', n: 'Saved', l: 1, f: v => clk(v) }, { k: 'agent', n: 'Agent', l: 1 }, { k: 'lead_name', n: 'Patient', l: 1 }, { k: 'state', n: 'Status', l: 1, f: v => `<span class="rp ${OST[v][1]}">${OST[v][0]}</span>` }, { k: 'error', n: 'Reason', l: 1, f: v => esc(v || '–') }, { k: 'crm_call_log_id', n: 'CRM log no.', f: v => v || '–' }, { k: 'body', n: 'What is sent', l: 1, f: v => `<details><summary>Show</summary><dl class="facts">${Object.entries(v).map(([k, x]) => `<div><dt>${esc(k)}</dt><dd>${esc(x)}</dd></div>`).join('')}</dl></details>`, csv: v => JSON.stringify(v) }, { k: 'id', n: '', f: (v, r) => ['failed', 'blocked'].includes(r.state) ? `<button class="btn sm" onclick="act('/api/admin/crm-outbox/${v}/resend').then(()=>{toast('Queued again');rerender()})">Send again</button>` : '' }],
  r => kpi('Sent today', r.filter(x => x.state === 'synced').length, 'call logs in the CRM') + kpi('Waiting', r.filter(x => x.state === 'pending').length, 'sent every 5 seconds') + kpi('Needs attention', r.filter(x => ['failed', 'blocked'].includes(x.state)).length, 'will not be sent until fixed', r.some(x => x.state === 'failed') ? 'is-bad' : ''), 'each finished call is sent once');
VIEWS.uploads = () => queueView('uploads', 'rec', '/api/admin/recordings', UST, 'done', [{ k: 'ended_at', n: 'Call ended', l: 1, f: v => clk(v) }, { k: 'agent', n: 'Agent', l: 1 }, { k: 'seconds', n: 'Length', f: mss }, { k: 'bytes', n: 'Size', f: v => !v ? '–' : v > 1e6 ? (v / 1e6).toFixed(1) + ' MB' : Math.round(v / 1e3) + ' KB' }, { k: 'state', n: 'Status', l: 1, f: v => `<span class="rp ${UST[v][1]}">${UST[v][0]}</span>` }, { k: 'attempts', n: 'Tries' }, { k: 'error', n: 'Reason', l: 1, f: v => esc(v || '–') }, { k: 'call_id', n: '', f: (v, r) => r.state === 'failed' ? `<button class="btn sm" onclick="act('/api/admin/recordings/${v}/retry').then(()=>{toast('Queued again');rerender()})">Try again</button>` : '' }],
  r => { const w = r.filter(x => !['done', 'failed'].includes(x.state)); return kpi('Stored in the cloud', r.filter(x => x.state === 'done').length, 'and removed from this server') + kpi('In progress', w.length, w.length ? 'oldest ' + ago(Math.min(...w.map(x => x.ended_at))) : 'nothing waiting') + kpi('Failed', r.filter(x => x.state === 'failed').length, 'kept on this server until stored', r.some(x => x.state === 'failed') ? 'is-bad' : ''); }, 'recordings are converted to MP3, uploaded and checked');

// keep today's numbers moving while the page is open
setInterval(() => { if (['home', 'trace', 'crmsync', 'uploads'].includes(ROUTE) && !document.hidden && !$('#modal') && !$('#drawer') && !/^(INPUT|SELECT|TEXTAREA)$/.test((document.activeElement || {}).tagName) && scrollY < 40) rerender(); }, 30000);
