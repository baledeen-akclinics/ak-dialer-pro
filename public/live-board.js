/* Live Board (Module 3): every agent below the viewer, with state, time in state, today's numbers and alerts. */
'use strict';
const DS = { available: ['Available', '#2e8b3d'], idle: ['Idle', 'var(--s-idle)'], ringing: ['Ringing', 'var(--s-ring)'], on_call: ['On call', 'var(--s-talk)'], on_hold: ['On hold', 'var(--s-hold)'], wrap_up: ['Wrap-up', 'var(--s-acw)'], break: ['Break', 'var(--s-break)'], offline: ['Offline', '#8b90a3'], logged_out: ['Logged out', 'var(--s-off)'] };
let LBF = { state: '', team: '', camp: '', q: '', sort: 'state' }, LBKEY = '', LBA = false;
const lbSub = a => a.display === 'ringing' ? (a.reason === 'preview' ? 'Looking at the next patient' : a.call && a.call.dir === 'in' ? 'Incoming call' : 'Calling a patient') : a.display === 'break' ? a.reason : a.display === 'offline' ? 'Browser closed, signing out' : a.display === 'idle' ? 'No activity' : a.call ? a.call.leadName || 'Unknown caller' : a.session ? 'In a calling session' : '';
VIEWS.wall = () => {
  LBKEY = ''; WIW.t = 0; const teams = [...new Set((SNAP && SNAP.agents || []).map(a => a.team).filter(Boolean))].sort(), set = k => `onchange="LBF.${k}=this.value;LBKEY='';LIVE.wall()"`;
  $('#main').innerHTML = `<div class="card gapb" id="lbT" hidden></div><div class="lbs" id="lbS"></div>
   <div class="filters">${teams.length > 1 ? `<label class="f">Team<select ${set('team')}>${opt(Object.fromEntries(teams.map(t => [t, t])), LBF.team, 'All teams')}</select></label>` : ''}<label class="f">Campaign<select ${set('camp')}>${opt(Object.fromEntries((SNAP && SNAP.campaigns || []).map(c => [c.id, c.name])), LBF.camp, 'All campaigns')}</select></label><label class="f">Agent<input type="text" value="${esc(LBF.q)}" placeholder="Search by name" oninput="LBF.q=this.value;LBKEY='';LIVE.wall()"></label><label class="f">Sort by<select ${set('sort')}>${opt({ state: 'State', time: 'Longest in state', name: 'Name', calls: 'Calls today' }, LBF.sort)}</select></label></div>
   <div class="lbg"><div class="card"><h3>Agents <span class="sub" id="lbN"></span></h3><div class="lbc" id="lbC"></div></div><div class="card"><h3>Alerts <span class="sub" id="lbAN"></span><span class="r"><button class="btn sm" onclick="LBA=!LBA;LBKEY='';LIVE.wall()" id="lbAB"></button></span></h3><div class="alerts" id="lbA"></div></div></div>
   <div class="card gap"><h3>Waiting and wrap-up time today</h3><div id="wIW" class="muted">Loading…</div></div>`;
  LIVE.wall(); lbLoadTeams();
};
LIVE.wall = () => {
  if (ROUTE !== 'wall' || !SNAP || !SNAP.agents) return; if (!$('#lbC')) return VIEWS.wall(); wallIdleWrap();
  const t = SNAP.t, ids = lbTeamIds(), all = SNAP.agents.filter(a => (!ids || ids.has(a.id)) && (!LBF.team || a.team === LBF.team) && (!LBF.camp || String(a.campaignId) === LBF.camp) && a.name.toLowerCase().includes(LBF.q.toLowerCase())), ord = Object.keys(DS), rank = { on_call: 0, on_hold: 1, ringing: 2, wrap_up: 3, idle: 4, offline: 5, available: 6, break: 7, logged_out: 8 };
  const list = all.filter(a => !LBF.state || a.display === LBF.state), q = SNAP.calls.filter(c => c.state === 'queued'), g = SNAP.gsm, out = a => a.display === 'logged_out';
  const by = { state: (a, b) => rank[a.display] - rank[b.display] || a.since - b.since, time: (a, b) => out(a) - out(b) || a.since - b.since, name: (a, b) => a.name.localeCompare(b.name), calls: (a, b) => b.today.calls - a.today.calls }; list.sort(by[LBF.sort]);
  const alerts = SNAP.alerts.filter(x => LBA || !x.ackBy), hot = new Set(SNAP.alerts.filter(x => !x.ackBy && x.sev === 'crit' && t - x.ts < 120000).map(x => x.userId));
  const key = JSON.stringify([LBF, LBA, list.map(a => [a.id, a.display, a.reason, a.call && a.call.id, a.today.calls, a.today.connected, hot.has(a.id), a.session]), alerts.map(x => [x.id, x.ackBy]), q.length, g && [g.busy, g.available, g.blocked]]);
  const teams = lbTeams(SNAP.agents), T = $('#lbT'); if (T.dataset.h !== teams) { T.dataset.h = teams; T.innerHTML = teams; T.hidden = !teams; }
  if (key !== LBKEY) {
    LBKEY = key;
    $('#lbS').innerHTML = ord.map(k => `<button class="${LBF.state === k ? 'on' : ''}" aria-pressed="${LBF.state === k}" onclick="LBF.state=LBF.state==='${k}'?'':'${k}';LBKEY='';LIVE.wall()"><span><i class="dot" style="background:${DS[k][1]}"></i>${DS[k][0]}</span><b>${all.filter(a => a.display === k).length}</b></button>`).join('') + `<div class="${q.length ? 'att' : ''}"><span>In queue</span><b>${q.length}</b></div>${g ? `<div><span>SIMs free</span><b>${g.available}</b><small>of ${g.enabled}</small></div>` : ''}`;
    $('#lbN').textContent = LBF.state ? `${list.length} ${DS[LBF.state][0].toLowerCase()}, press again to show all` : `${all.filter(a => !out(a)).length} of ${all.length} signed in`;
    $('#lbC').innerHTML = list.length ? list.map(a => `<button class="${a.display} ${hot.has(a.id) ? 'hot' : ''}" style="--c:${DS[a.display][1]}" onclick="openAgent(${a.id})"><span class="n"><b>${esc(a.name)}</b><em data-lb="${a.since}">${out(a) ? '' : mss((t - a.since) / 1000)}</em></span><span class="s">${DS[a.display][0]}${a.call && ['on_call', 'on_hold', 'wrap_up'].includes(a.display) ? (a.call.dir === 'in' ? ' · incoming' : ' · outgoing') : ''}</span><span class="d">${esc(lbSub(a)) || '&nbsp;'}</span><span class="k">${plural(a.today.calls, 'call')} · ${a.today.connected} connected · ${dur(a.today.talk)}</span></button>`).join('') : `<div class="empty">${SNAP.agents.length ? 'No agents match.' : 'Nobody in your team has an agent account yet.'}</div>`;
    $('#lbAN').textContent = `${SNAP.alerts.filter(x => !x.ackBy).length} open today`; $('#lbAB').textContent = LBA ? 'Hide seen' : 'Show seen';
    $('#lbA').innerHTML = alerts.slice(0, 60).map(x => `<div class="alert ${x.ackBy ? '' : x.sev}"><div><b>${esc(x.name || 'Server')}</b><div class="muted">${esc(x.msg)}</div>${x.ackBy ? `<small class="muted">Seen by ${esc(x.ackBy)}</small>` : ''}</div><div class="ar"><span class="at">${hm(x.ts)}</span>${x.ackBy ? '' : `<button class="btn sm" onclick="lbAck(${x.id})">Seen</button>`}</div></div>`).join('') || '<div class="muted">No open alerts.</div>';
  } else document.querySelectorAll('[data-lb]').forEach(e => { if (e.textContent) e.textContent = mss((t - e.dataset.lb) / 1000); });
};
window.lbAck = id => { act('/api/alerts/' + id + '/ack').then(() => { const x = SNAP.alerts.find(y => y.id === id); if (x) x.ackBy = ME.name; LBKEY = ''; LIVE.wall(); }, () => {}); };
for (const r of ['manager', 'supervisor', 'admin']) { const n = NAV[r].find(x => x[0] === 'wall'); if (n) n[1] = 'Live Board'; } PTITLE.wall = 'Live Board';

// ---------- every signed-in page: tell the server the agent is at the PC, and say so when the connection is lost ----------
(() => {
  let input = 0, sent = 0, last = Date.now(), first = true;
  for (const e of ['mousemove', 'keydown', 'mousedown', 'wheel']) document.addEventListener(e, () => { input = Date.now(); }, { passive: true });
  const before = window.live; window.live = () => { last = Date.now(); first = false; before(); };
  const bar = document.createElement('div'); bar.id = 'lost'; bar.setAttribute('role', 'alert'); bar.textContent = 'Connection to the dialer lost. Reconnecting…'; bar.hidden = true; document.body.append(bar);
  setInterval(() => { const t = Date.now(); bar.hidden = first || !ME || !document.querySelector('#nav') || t - last < 10000; if (ME && isCaller(ME) && SNAP && SNAP.me && SNAP.me.state !== 'OFF' && input > sent && t - sent > 30000) { sent = t; api('/api/agent/activity-ping', { body: {} }).catch(() => {}); } }, 1000);
})();
