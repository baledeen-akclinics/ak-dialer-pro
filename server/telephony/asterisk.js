// Asterisk ARI telephony driver — places real calls through your SIP trunk.
// Status: BETA. It must be commissioned by a telecom engineer on your Asterisk 20/22 server
// (see install/asterisk/README.md). Until then keep the Simulator driver selected in Settings.
'use strict';
const { getSetting, db } = require('../db');
const crmDial = require('../crm-dial');
const { trace } = require('../trace');

const causes = require('./causes');
const AUTO_ANSWER = { 'PJSIP_HEADER(add,Call-Info)': '<sip:dialer>;answer-after=0', 'PJSIP_HEADER(add,Alert-Info)': 'auto-answer' };   // MicroSIP picks up by itself

class AsteriskDriver {
  constructor() { this.name = 'asterisk'; this.ch = new Map(); this.byChan = new Map(); this.connected = false; this.lastError = ''; }
  attach(engine) { this.e = engine; this.connect(); }
  cfg() { return { url: getSetting('ari_url').replace(/\/$/, ''), user: getSetting('ari_user'), pass: getSetting('ari_pass'), app: getSetting('ari_app') || 'akdialer', trunk: getSetting('sip_trunk'), prefix: getSetting('agent_endpoint_prefix') || 'PJSIP/' }; }
  status() { return { driver: 'asterisk', connected: this.connected, error: this.lastError, url: this.cfg().url }; }
  async api(method, path, body) {
    const c = this.cfg();
    const r = await fetch(c.url + '/ari' + path, { method, headers: { Authorization: 'Basic ' + Buffer.from(c.user + ':' + c.pass).toString('base64'), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok && r.status !== 404) { const t = await r.text(); throw new Error(`ARI ${method} ${path} → ${r.status} ${t}`); }
    return r.status === 204 ? null : r.json().catch(() => null);
  }
  connect() {
    const c = this.cfg();
    const wsUrl = c.url.replace(/^http/, 'ws') + `/ari/events?app=${encodeURIComponent(c.app)}&api_key=${encodeURIComponent(c.user + ':' + c.pass)}`;
    try { this.ws = new WebSocket(wsUrl); } catch (e) { this.lastError = e.message; return setTimeout(() => this.connect(), 5000); }
    this.ws.onopen = () => { this.connected = true; this.lastError = ''; console.log('[ari] connected'); };
    this.ws.onclose = () => { this.connected = false; setTimeout(() => this.connect(), 3000); };
    this.ws.onerror = (e) => { this.lastError = 'Cannot reach ARI at ' + c.url; };
    this.ws.onmessage = (m) => { try { this.onEvent(JSON.parse(m.data)); } catch (e) { console.error('[ari] event error', e.message); } };
  }
  rec(callId) { let r = this.ch.get(callId); if (!r) { r = { callId }; this.ch.set(callId, r); } return r; }
  async onEvent(ev) {
    const chan = ev.channel || {}; const args = ev.args || [];
    switch (ev.type) {
      case 'ChannelStateChange':
        if (chan.state === 'Ringing' && this.byChan.get(chan.id)) this.e.onRinging(this.byChan.get(chan.id));
        break;
      case 'StasisStart': {
        const kind = args[0];
        if (kind === 'out') {               // customer answered (after AMD in dialplan)
          const callId = args[1], amd = (args[2] || 'HUMAN').toUpperCase(); const r = this.rec(callId); r.cust = chan.id; this.byChan.set(chan.id, callId);
          if (r.agentChan) this.api('DELETE', `/channels/${r.agentChan}/ring`).catch(() => {});   // agent first: stop the ringing tone, both are joined at once
          this.e.onAnswered(callId, { machine: amd === 'MACHINE' });
          if (amd !== 'MACHINE' && !r.agentChan) this.api('POST', `/channels/${chan.id}/moh`).catch(() => {});
        } else if (kind === 'in') {         // inbound from DID
          await this.api('POST', `/channels/${chan.id}/answer`);
          await this.api('POST', `/channels/${chan.id}/play?media=sound:akd-recording-notice`).catch(() => {});
          this.api('POST', `/channels/${chan.id}/moh`).catch(() => {});
          const id = this.e.onInbound({ callId: chan.id, phone: args[1] || (/^gsm\d+-p\d+$/.test(args[2] || '') ? 'anonymous' : (chan.caller || {}).number), did: args[2] || '' });
          const r = this.rec(id); r.cust = chan.id; this.byChan.set(chan.id, id);
        } else if (kind === 'agent') {      // agent's softphone answered
          const id = args[1], call = this.e.calls.get(id); if (!call || call.end) { this.api('DELETE', `/channels/${chan.id}`).catch(() => {}); break; }   // cancelled while it rang
          const r = this.rec(id); r.agentChan = chan.id; this.byChan.set(chan.id, id + '#agent');
          if (r.first) {                  // agent first: the agent waits in the bridge hearing a ringing tone while the patient is dialled
            const o = r.first; r.first = null; clearTimeout(r.agentTimer);
            const b = await this.api('POST', '/bridges?type=mixing'); r.bridge = b.id; await this.api('POST', `/bridges/${b.id}/addChannel?channel=${chan.id}`);
            this.api('POST', `/channels/${chan.id}/ring`).catch(() => {}); this.e.onAgentLeg(id, true); await this.originate(o); break;
          }
          if (r.bridge) await this.api('POST', `/bridges/${r.bridge}/addChannel?channel=${chan.id}`);
        } else if (kind === 'sup') {        // supervisor phone for listen / whisper / barge
          const r = this.ch.get(args[1]), m = r && r.mon && r.mon.get(args[2]); if (!m) { this.api('DELETE', `/channels/${chan.id}`).catch(() => {}); break; }   // left, or the call ended, before they picked up
          m.chan = chan.id; this.byChan.set(chan.id, args[1] + '#sup' + args[2]);
          await this.api('POST', `/bridges/${m.mode === 'barge' ? r.bridge : m.bridge}/addChannel?channel=${chan.id}`);
        } else if (kind === 'snoop') {
          const r = this.ch.get(args[1]), m = r && r.mon && r.mon.get(args[2]);
          if (m && m.snoop === chan.id) await this.api('POST', `/bridges/${m.bridge}/addChannel?channel=${chan.id}`); else this.api('DELETE', `/channels/${chan.id}`).catch(() => {});
        }
        break;
      }
      case 'ChannelDtmfReceived': {      // a key pressed in the IVR menu
        const id = this.byChan.get(chan.id); const r = id ? this.ch.get(id) : null;
        if (r && r.ivr && !r.ivr.done && r.ivr.digits.includes(String(ev.digit))) this.ivrDone(id, String(ev.digit));
        break;
      }
      case 'PlaybackFinished': {          // menu finished playing: now wait a few seconds for the key
        const pb = ev.playback || {}; for (const [id, r] of this.ch) if (r.ivr && !r.ivr.done && r.ivr.pb === pb.id) { clearTimeout(r.ivr.t); r.ivr.t = setTimeout(() => this.ivrDone(id, null), r.ivr.timeout * 1000); }
        break;
      }
      case 'ChannelDestroyed': {
        const id = this.byChan.get(chan.id); if (!id) break; this.byChan.delete(chan.id);
        const [callId, leg] = id.split('#'), rr = this.ch.get(callId);
        if (leg && leg.startsWith('sup')) { const sid = leg.slice(3), m = rr && rr.mon && rr.mon.get(sid); if (m && m.chan === chan.id) { m.chan = null; this.e.unmonitor(callId, { id: +sid, name: m.name }).catch(() => {}); } break; }   // they hung up their own phone
        if (leg === 'agentring') { clearTimeout(rr && rr.agentTimer); if (rr && rr.first) this.agentLegFailed(callId); break; }
        if (leg === 'agent') {            // the agent closed the softphone: the call must not go on without them
          if (rr && rr.agentChan === chan.id && this.e.calls.get(callId) && !this.e.calls.get(callId).end) { rr.agentChan = null; const a = this.e.agents.get(this.e.calls.get(callId).userId); if (a && a.callId === callId) this.e.hangup(a.id); }
          break;
        }
        const c = this.e.calls.get(id);
        if (!c) break;
        const f = causes.unanswered(ev.cause); if (!c.answer) this.e.onFailed(id, f.result, f); else this.e.onRemoteHangup(id, { cause: ev.cause });
        this.cleanup(id);
        break;
      }
    }
  }
  // IVR menu on an inbound call: stop the hold music, play the greeting, report the key pressed (or none) to the engine
  ivr(callId, o) {
    setImmediate(async () => {
      const r = this.rec(callId); if (!r.cust) return this.e.onIvr(callId, null);
      r.ivr = { digits: o.digits.map(String), timeout: Math.max(2, +o.timeout || 6), done: false, pb: 'ivr-' + callId };
      const media = String(o.greeting || 'akd-ivr-welcome').startsWith('/') ? 'sound:' + o.greeting : 'sound:' + o.greeting;
      await this.api('DELETE', `/channels/${r.cust}/moh`).catch(() => {});
      try { await this.api('POST', `/channels/${r.cust}/play/${r.ivr.pb}?media=${encodeURIComponent(media)}`); r.ivr.t = setTimeout(() => this.ivrDone(callId, null), 40000); }
      catch (e) { this.lastError = 'IVR greeting could not be played: ' + e.message; this.ivrDone(callId, null); }
    });
  }
  ivrDone(callId, digit) {
    const r = this.ch.get(callId); if (!r || !r.ivr || r.ivr.done) return; r.ivr.done = true; clearTimeout(r.ivr.t);
    this.api('DELETE', `/playbacks/${r.ivr.pb}`).catch(() => {});
    if (r.cust) this.api('POST', `/channels/${r.cust}/moh`).catch(() => {});
    this.e.onIvr(callId, digit);
  }
  // registration state of every SIP endpoint (GSM gateway ports register as gsm1-p01 …): online / offline / unknown
  async endpointStates() {
    const list = await this.api('GET', '/endpoints/PJSIP'); const out = {};
    for (const e of list || []) out[e.resource] = e.state || 'unknown';
    return out;
  }
  // ring the agent's softphone, and dial the patient only when it has answered
  async originateAgentFirst(o, agent) {
    const c = this.cfg(), r = this.rec(o.callId), sec = +getSetting('agent_leg_timeout_sec') || 15, chan = o.callId + '-agent'; r.first = o; r.agentRing = chan;
    this.byChan.set(chan, o.callId + '#agentring');
    r.agentTimer = setTimeout(() => this.agentLegFailed(o.callId), (sec + 3) * 1000);   // in case the network never reports the end
    try { await this.api('POST', `/channels?channelId=${chan}&endpoint=${encodeURIComponent(c.prefix + agent.extension)}&app=${c.app}&appArgs=${encodeURIComponent('agent,' + o.callId)}&timeout=${sec}`, { variables: AUTO_ANSWER }); }
    catch (e) { this.lastError = e.message; setTimeout(() => this.agentLegFailed(o.callId), 10); }
  }
  agentLegFailed(callId) { const r = this.ch.get(callId); if (!r || !r.first) return; r.first = null; clearTimeout(r.agentTimer); this.e.onAgentLeg(callId, false); this.cleanup(callId); }
  async originate({ callId, phone, callerId, timeout, amd, endpoint, intl, crmLeadId, userId }) {
    if (crmLeadId) {   // called by CRM id: the number is known only here, while the call is being placed
      try { phone = await crmDial.numberFor(crmLeadId, userId); }
      catch (e) { this.e.onNoNumber(callId, e.code); this.cleanup(callId); return; }
      const live = this.e.calls.get(callId); if (!live || live.end) return;   // cancelled while the CRM was answering
    }
    const c = this.cfg(); const digits = String(phone).replace(/\D/g, '');
    const num = intl ? (getSetting('intl_dial_prefix') ?? '00') + digits : digits.slice(-10);   // international: 00 + country code + number
    // GSM gateway port: each SIM is its own PJSIP endpoint registered by the gateway
    const target = endpoint ? `PJSIP/${intl ? '' : (getSetting('gsm_dial_prefix') || '')}${num}@${endpoint}` : `PJSIP/${getSetting('dial_prefix') ?? ''}${num}@${c.trunk}`;
    this.byChan.set(callId, callId); this.rec(callId).cust = callId;
    try {
      await this.api('POST', `/channels?channelId=${callId}&endpoint=${encodeURIComponent(target)}&timeout=${timeout || 28}` +
        (callerId ? `&callerId=${encodeURIComponent(callerId)}` : '') +
        (amd ? `&context=akdialer-out&extension=s&priority=1` : `&app=${c.app}&appArgs=${encodeURIComponent('out,' + callId + ',HUMAN')}`),
        { variables: { AKD_CALL: callId } });
    } catch (e) { this.lastError = e.message.replace(/\d{8,}/g, '…'); setTimeout(() => { this.e.onFailed(callId, 'network_failure', { detail: 'The gateway refused the call', by: 'system' }); this.cleanup(callId); }, 10); }
  }
  async bridge(callId, agent, opts = {}) {
    const c = this.cfg(); const r = this.rec(callId);
    try {
      if (r.bridge && r.agentChan && !opts.transfer) await this.api('POST', `/bridges/${r.bridge}/addChannel?channel=${r.cust}`);   // agent first: the agent is already waiting in the bridge
      if (!r.bridge) { const b = await this.api('POST', '/bridges?type=mixing'); r.bridge = b.id; await this.api('POST', `/bridges/${b.id}/addChannel?channel=${r.cust}`); }
      if (r.cust) this.api('DELETE', `/channels/${r.cust}/moh`).catch(() => {});
      if (opts.transfer && r.agentChan) { const old = r.agentChan; r.agentChan = null; await this.api('DELETE', `/channels/${old}`).catch(() => {}); }   // the previous agent's leg
      if (!r.agentChan) await this.api('POST', `/channels?endpoint=${encodeURIComponent(c.prefix + agent.extension)}&app=${c.app}&appArgs=${encodeURIComponent('agent,' + callId)}&timeout=15`,
        { variables: AUTO_ANSWER });
      // record once per call: a transfer keeps the same recording running, so the first part is never overwritten
      if (opts.record !== false && getSetting('recording_enabled') !== '0' && !r.recording) {
        r.recording = true;
        try { await this.api('POST', `/bridges/${r.bridge}/record?name=${callId}&format=wav&ifExists=append&beep=false`); db.prepare('UPDATE calls SET recording=? WHERE id=?').run(callId + '.wav', callId); trace(callId, 'recording_started'); }
        catch (e) { r.recording = false; this.lastError = 'Recording failed: ' + e.message; console.error('[ari] recording failed for', callId, '-', e.message); db.prepare('UPDATE calls SET recording=? WHERE id=?').run('failed', callId); trace(callId, 'recording_failed', 'See Settings, Telephony'); if (this.e) this.e.alert('rec-fail:' + Math.floor(Date.now() / 600000), { id: 0, name: 'Server' }, 'warn', 'A call could not be recorded — check that Asterisk is running and the recordings folder has free space and can be written to'); }
      } else if (opts.record === false) db.prepare("UPDATE calls SET recording=COALESCE(recording,'off') WHERE id=?").run(callId);
    } catch (e) { this.lastError = e.message; }
  }
  async hangup(callId, reason) {
    const r = this.ch.get(callId); if (!r) return; clearTimeout(r.agentTimer);
    try {
      if (r.first) { r.first = null; await this.api('DELETE', `/channels/${r.agentRing}`).catch(() => {}); }   // cancelled while the softphone was still ringing
      if (['abandon', 'callback'].includes(reason) && r.cust) { await this.api('DELETE', `/channels/${r.cust}/moh`).catch(() => {}); await this.api('POST', `/channels/${r.cust}/play?media=sound:${reason === 'callback' ? 'akd-callback-message' : 'akd-sorry-all-agents-busy'}`).catch(() => {}); setTimeout(() => this.api('DELETE', `/channels/${r.cust}`).catch(() => {}), 6000); }
      else if (r.cust) await this.api('DELETE', `/channels/${r.cust}?reason=normal`);
      if (r.agentChan) await this.api('DELETE', `/channels/${r.agentChan}`).catch(() => {});
    } catch (e) {}
    this.cleanup(callId);
  }
  async hold(callId, on) { const r = this.ch.get(callId); if (!r || !r.cust) return; await this.api(on ? 'POST' : 'DELETE', `/channels/${r.cust}/moh`).catch(() => {}); }
  // Listen / whisper: the manager's phone and a copy of the call's sound share a small bridge. Barge: the phone joins the
  // call itself. Changing the mode moves the phone between them, so it does not ring again.
  async monitor(callId, sup, mode) {
    const c = this.cfg(), r = this.ch.get(callId); if (!r || !r.bridge) throw new Error('That call has ended');
    if (!sup.extension) throw new Error('Your account has no phone extension. Ask your admin');
    r.mon = r.mon || new Map(); const sid = String(sup.id); let m = r.mon.get(sid); const old = m && m.mode;
    if (!m) { m = { name: sup.name }; r.mon.set(sid, m); }
    try {
      m.mode = mode; if (old === mode) return { ok: true, mode };
      if (m.snoop) { const s = m.snoop; m.snoop = null; await this.api('DELETE', `/channels/${s}`).catch(() => {}); }
      if (mode !== 'barge') {
        if (!m.bridge) m.bridge = (await this.api('POST', '/bridges?type=mixing')).id;
        m.snoop = `${callId}-snoop${sid}-${Date.now().toString(36)}`;
        await this.api('POST', `/channels/${mode === 'whisper' ? r.agentChan : r.cust}/snoop?app=${c.app}&snoopId=${m.snoop}&appArgs=${encodeURIComponent('snoop,' + callId + ',' + sid)}&spy=both&whisper=${mode === 'whisper' ? 'out' : 'none'}`);
      }
      if (m.chan) {
        const from = old === 'barge' ? r.bridge : m.bridge, to = mode === 'barge' ? r.bridge : m.bridge;
        if (from !== to) { await this.api('POST', `/bridges/${from}/removeChannel?channel=${m.chan}`).catch(() => {}); await this.api('POST', `/bridges/${to}/addChannel?channel=${m.chan}`); }
        return { ok: true, mode };
      }
      if (!old) await this.api('POST', `/channels?endpoint=${encodeURIComponent(c.prefix + sup.extension)}&app=${c.app}&appArgs=${encodeURIComponent('sup,' + callId + ',' + sid)}&timeout=20`);
      return { ok: true, mode, note: 'Your phone (ext ' + sup.extension + ') will ring. Answer it to join.' };
    } catch (e) { if (!old) await this.unmonitor(callId, sup); throw e; }
  }
  async unmonitor(callId, sup) {
    const r = this.ch.get(callId), m = r && r.mon && r.mon.get(String(sup.id)); if (!m) return; r.mon.delete(String(sup.id)); await this.dropMonitor(m);
  }
  async dropMonitor(m) { for (const id of [m.chan, m.snoop]) if (id) { this.byChan.delete(id); await this.api('DELETE', `/channels/${id}`).catch(() => {}); } if (m.bridge) await this.api('DELETE', `/bridges/${m.bridge}`).catch(() => {}); }
  // the recording may be on another computer (the Asterisk server): fetch it through ARI. Returns null when it is not there.
  async fetchRecording(callId) {
    const c = this.cfg(); const r = await fetch(`${c.url}/ari/recordings/stored/${callId}/file`, { headers: { Authorization: 'Basic ' + Buffer.from(c.user + ':' + c.pass).toString('base64') }, signal: AbortSignal.timeout(120000) });
    if (r.status === 404) return null; if (!r.ok) throw new Error('Asterisk could not send the recording (' + r.status + ')'); return Buffer.from(await r.arrayBuffer());
  }
  deleteRecording(callId) { return this.api('DELETE', `/recordings/stored/${callId}`); }
  cleanup(callId) {
    const r = this.ch.get(callId); if (!r) return; clearTimeout(r.agentTimer); this.ch.delete(callId);
    if (r.mon) for (const m of r.mon.values()) this.dropMonitor(m).catch(() => {});
    if (r.agentChan) { this.byChan.delete(r.agentChan); this.api('DELETE', `/channels/${r.agentChan}`).catch(() => {}); }
    if (r.bridge) this.api('DELETE', `/bridges/${r.bridge}`).catch(() => {});
  }
}
module.exports = { AsteriskDriver };
