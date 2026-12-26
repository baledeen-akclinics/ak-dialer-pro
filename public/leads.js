/* The lead form (create or edit) and the team table on the Live Board. Rules: server/leads.js, server/scope.js. */
'use strict';
// id null: a new lead. On the desk, an unknown caller's lead has no name yet: filling the form in makes it a real lead.
window.leadForm = async id => {
  let d; try { d = await api(id ? '/api/leads/' + id : '/api/leads/form'); } catch (e) { return toast('⚠ ' + e.message); }
  const l = d.lead || {}, fresh = !l.name, procs = Object.fromEntries(Object.values(procOpts()).concat(l.procedure || []).map(n => [n, n]));
  const known = d.campaigns.some(c => c.id === l.campaign_id), when = h => `${dts(h.ts)} · ${esc(h.who)}`;
  modal(`<h2>${fresh ? 'Create lead' : 'Edit lead details'}</h2><form id="ldf" autocomplete="off" novalidate>
   <div class="row"><label class="f grow">Patient name *<input type="text" name="name" maxlength="80" value="${esc(l.name || '')}"></label><label class="f">Phone${id ? '' : ' *'}<input type="text" name="phone" inputmode="numeric" value="${esc(l.phone || '')}" ${id ? 'disabled' : 'placeholder="10-digit number"'}></label></div>
   <div class="row gap"><label class="f">City<input type="text" name="city" maxlength="60" value="${esc(l.city || '')}"></label><label class="f">Procedure<select name="procedure">${opt(procs, l.procedure || '', 'Not known')}</select></label><label class="f">Came from<input type="text" name="source" maxlength="80" list="ldSrc" value="${esc(l.source || '')}"><datalist id="ldSrc">${d.sources.map(s => `<option value="${esc(s)}">`).join('')}</datalist></label></div>
   <div class="row gap"><label class="f grow">Campaign${id ? '' : ' *'}<select name="campaign_id">${opt(Object.fromEntries(d.campaigns.map(c => [c.id, c.name])), known ? l.campaign_id : '', known ? null : id ? 'No campaign' : 'Choose a campaign')}</select></label></div>
   <label class="f gap">Notes<textarea name="notes" rows="3" maxlength="2000" placeholder="What the next person should know about this patient">${esc(l.notes || '')}</textarea></label>
   <p class="muted">Saved in the dialer only. The CRM is not changed.</p>
   <div class="ctl"><button class="btn pri" id="ldGo">${fresh ? 'Create lead' : 'Save changes'}</button><button type="button" class="btn" onclick="closeModal()">Cancel</button><span id="ldE" class="ferr" role="alert"></span></div></form>
   ${d.history.length ? `<h3 class="gapt">Changes</h3><div class="hist">${d.history.map(h => `<div><b>${esc(h.what)}</b>${h.from != null || h.to != null ? ` <span>${h.from != null ? esc(h.from) + ' → ' : ''}${esc(h.to ?? 'empty')}</span>` : ''}<br><small>${when(h)}</small></div>`).join('')}</div>` : ''}`);
  const f = $('#ldf');
  f.onsubmit = async e => {
    e.preventDefault(); const b = Object.fromEntries(new FormData(f)); if (b.campaign_id === '') delete b.campaign_id;
    const err = !b.name.trim() ? 'Enter the patient’s name.' : !id && !b.phone.trim() ? 'Enter the phone number.' : !id && !b.campaign_id ? 'Choose a campaign.' : ''; $('#ldE').textContent = err; if (err) return;
    $('#ldGo').disabled = true;
    try { await api(id ? '/api/leads/' + id : '/api/leads', { body: b }); } catch (x) { if ($('#ldE')) { $('#ldE').textContent = x.message; $('#ldGo').disabled = false; } return; }
    closeModal(); toast(fresh ? 'Lead created' : 'Lead saved');
    if (ROUTE !== 'desk') return rerender();
    if (DESK.lead && DESK.lead.id === id) {   // show it at once, and carry the name into the wrap-up
      Object.assign(DESK.lead, { name: b.name.trim(), city: b.city, procedure: b.procedure, source: b.source, notes: b.notes });
      const w = $('#wf'); if (w && w.newName && !w.newName.value.trim()) { w.newName.value = b.name.trim(); w.dispatchEvent(new Event('input')); } deskRender();
    }
  };
  f.name.focus();
};

// ---------- Live Board: the teams below the viewer, one level at a time ----------
const LBG = { on_call: ['On call', ['on_call', 'on_hold']], active: ['Active', ['available', 'ringing', 'wrap_up']], idle: ['Idle', ['idle']], break: ['Break', ['break']], offline: ['Offline', ['offline', 'logged_out']] };
const LBT = { roots: null, at: null };   // at: the person whose people are shown; null = the top
const lbFind = (id, list = LBT.roots || [], up = []) => { for (const n of list) { if (n.id === id) return { node: n, up }; const r = lbFind(id, n.children, up.concat(n)); if (r) return r; } return null; };
const lbIds = n => [n.id, ...n.children.flatMap(lbIds)];
// everybody the board shows now, or null for all
window.lbTeamIds = () => { const f = LBT.at && lbFind(LBT.at); return f ? new Set(lbIds(f.node)) : null; };
window.lbGo = id => { LBT.at = id; LBKEY = ''; LIVE.wall(); };
window.lbLoadTeams = async () => { try { LBT.roots = await api('/api/users/tree'); } catch (e) { return; } if (LBT.at && !lbFind(LBT.at)) LBT.at = null; LBKEY = ''; LIVE.wall(); };
window.lbTeams = agents => {
  if (!LBT.roots) return ''; const f = LBT.at && lbFind(LBT.at), top = LBT.roots.length === 1 ? LBT.roots[0] : null, here = f ? f.node : top;
  const below = (here ? here.children : LBT.roots).filter(n => n.children.length), list = below.length ? below : here ? [here] : [];
  const by = Object.fromEntries(agents.map(a => [a.id, a.display]));
  const row = n => { const st = lbIds(n).map(i => by[i]).filter(Boolean), open = n !== here;
    return `<tr><td class="l">${open ? `<button class="btn sm" onclick="lbGo(${n.id})">${esc(n.name)}</button>` : `<b>${esc(n.name)}</b>`} <span class="muted">${esc(ROLE_NAME[n.role])}${n.team ? ' · ' + esc(n.team) : ''}</span></td>${Object.values(LBG).map(([, s]) => `<td>${st.filter(x => s.includes(x)).length}</td>`).join('')}<td>${st.length}</td></tr>`; };
  const path = f ? f.up.concat(f.node) : [];
  const crumbs = path.length ? `<div class="flex gapb"><button class="btn sm" onclick="lbGo(null)">Everyone</button>${path.filter(n => n !== top).map(n => `<span class="muted">›</span>${n === here ? `<b>${esc(n.name)}</b>` : `<button class="btn sm" onclick="lbGo(${n.id})">${esc(n.name)}</button>`}`).join('')}</div>` : '';
  return `<h3>Teams <span class="sub">Active = signed in and working, not on a call</span></h3>${crumbs}<div class="tw"><table><thead><tr><th class="l">Team</th>${Object.values(LBG).map(([n]) => `<th>${n}</th>`).join('')}<th>People</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>`;
};
