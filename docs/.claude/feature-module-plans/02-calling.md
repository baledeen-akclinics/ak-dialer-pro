# Module 2 — Calling

Outbound (click-to-call, progressive session), inbound (routing, ring-next, screen pop, queue), missed-call
callbacks, **call tracing** (a per-call event timeline), the hang-up cause → result mapping, recording → AWS S3,
listen / whisper / barge by hierarchy, the post-call wrap-up form, and the CRM call-log write through an outbox.

Depends on **Module 1** (`can()`, `inScope()`, `crmToken()`). Real-gateway work needs the Phase 1 telephony
proof done first (brief §11): every SIM port registered in Asterisk, two-way audio confirmed with MicroSIP.

---

## 1. Goal and scope

**In scope:** everything that happens from "agent clicks Call" or "patient dials a SIM" to "call log is in the CRM
and the recording is in S3".

**Out of scope:** predictive dialling changes (stays **off** until the SIM operator approves in writing — keep the
existing code and the `gsm.js` approval flag, do not extend it); WhatsApp calls (exists, no new work); WebRTC
phone in the browser (later; MicroSIP for now); live status board UI (Module 3); KPIs (Module 4).

## 2. User stories
- **Agent:** I click **Call** on a lead; my MicroSIP rings, I answer, and I hear the patient's phone ringing.
  If they answer we talk; if not, the panel tells me why (busy, no answer, switched off…) and I move on.
- **Agent:** I start a **Progressive session** on my list. Each lead shows for 15 s (Call now / Skip / End
  session), then is dialled. The next lead only comes after my call **and** wrap-up are done.
- **Agent:** When a patient calls in and I'm free, my browser shows a ringing panel with the patient's name,
  grade, source and last notes, with **Answer / Decline**. If I don't answer in 20 s it goes to the next agent.
- **Agent:** After every call the wrap-up form opens; I pick the grade, write a summary, set the follow-up, save.
- **Manager:** I see every missed or abandoned inbound call of my team and who owns its callback; I can reassign.
- **Manager / Supervisor:** On any live call in my scope I can Listen, Whisper (agent hears me, patient doesn't)
  or Barge (three-way).
- **Manager / QA:** I open a call and see its full trace (every step with timestamps, SIM used, who hung up) and
  play the recording.
- **Admin:** I can see the recording upload queue and SIM health; failed uploads retry by themselves.

## 3. What exists today and what changes

| Area | Today (file → function) | Change |
|---|---|---|
| Originate | `engine.dialLead` → `driver.originate` (ARI `POST /channels` to the **customer** first; agent leg added in `bridge()` after answer with auto-answer headers) | **Agent-first** for manual + progressive + preview (§5.1). Customer-first stays only for predictive |
| Port choice | `gsm.pickPort()`; `gsm_gateways` default = 2 × 32 ports | Set to real gateway: 21 ports (19 national, 2 intl) via GSM page; update default and `install/asterisk/generate-config.js` |
| Modes | `campaigns.type` = predictive · progressive · preview · inbound; `preview_sec` | Progressive session = `preview` type with `preview_sec` (default 15) + explicit session start/stop (§5.2) |
| Lead order | `pickLeads()` fixed: `callback first, priority, attempts, id` | Setting per campaign `lead_order` (§5.3) |
| Results | `asterisk.js` `CAUSE` map (17 busy, 18/19/21 no_answer, 1/3/28 invalid, 34/38/127 congestion) | Full map per brief §6.3 incl. `rejected`, `network_failure`, `dropped`, `hangup_by` (§6) |
| Inbound | `onInbound` → `inboundCampaign(did)` → queue → `pickAgentFor` (priority list, then owner, then longest idle) → `agent_ring` → 20 s → `rejectOrMissInbound` (writes a separate `-M` call row) | Owner-first order (CONFIRM), `ring_next_sec` setting, max wait + callback message, browser notification, callback items (§7, §8) |
| Recording | `bridge()` → ARI `bridges/{id}/record name=<callId> wav`; `maintenance.js` nightly WAV→MP3, local retention 180 d; `/api/recording/:id` serves the local file (download allowed) | New `server/recordings.js`: MP3 → S3, verify, delete local; pre-signed playback; no agent downloads (§9) |
| Monitor | `/api/sup/monitor` (any supervisor/admin) → `driver.monitor` (snoop + supervisor phone) | Scope + permission from Module 1; audit; QA listen per CONFIRM (§10) |
| Wrap-up | `engine.dispose(userId, res)`: requires grade, comment ≥ 5, follow-up unless LOST grade | Field set from CRM `GET /leads/lead-statuses` rules (§11) |
| CRM write | `crm.js` → direct MySQL `INSERT lead_call_logs` / `UPDATE leads`; `crm_mode` off/dry_run/live; `crm_log` | **Replace** with CRM REST `POST /leads/{lead}/call-logs` via an outbox (§12) |
| Call trace | `calls` row + `agent_events`; `calls.extra` JSON | New `call_events` table (§6.3) |

## 4. Data model

### 4.1 `calls` — new columns (`add()` in `upgrade.js`)
```
result_detail TEXT        -- raw cause: 'Q.850 17 User busy' / 'gateway 503'
hangup_cause INTEGER      -- Q.850 code from ARI ChannelDestroyed.cause
originate_mode TEXT       -- 'agent_first' | 'customer_first'
agent_ring_sec INTEGER    -- time for the agent's softphone to answer (agent-first)
queue_wait_sec INTEGER    -- inbound: queued until offered to an agent (rename-free: keep queue_sec, add this only if needed)
attempt_no INTEGER        -- lead.attempts at dial time
callback_id INTEGER       -- link when the call works a missed-call callback
recording_s3_key TEXT     -- set after verified upload
recording_state TEXT      -- none | local | uploading | uploaded | failed | off
crm_call_log_id INTEGER   -- from CRM response
session_id INTEGER        -- progressive session that produced the call
```
Keep `port` (SIM endpoint), `hangup_by` (values become `agent` | `patient` | `system`; today `customer` is used — map
`customer`→`patient` in the migration), `ring_sec`, `talk_sec`, `hold_sec`, `acw_sec`, `queue_sec`.
Indexes: `ix_calls_result(result, start)`, `ix_calls_dir(direction, start)`.

**Missed inbound rows:** today `rejectOrMissInbound` inserts an extra row `<callId>-M<n>` per agent who didn't
answer. Keep that (Module 4 counts "missed per agent" from it) but also write a `call_events` row
`agent_missed`. Do the same for transfer (`-T` row exists).

### 4.2 `call_events` — the call trace (new)
```sql
CREATE TABLE call_events(
  id INTEGER PRIMARY KEY, call_id TEXT NOT NULL, ts INTEGER NOT NULL,
  type TEXT NOT NULL,       -- see list below
  user_id INTEGER,          -- agent / supervisor involved
  port TEXT,                -- SIM endpoint when relevant
  detail TEXT);             -- small JSON: {cause, digit, mode, error, …}
CREATE INDEX ix_cev_call ON call_events(call_id, ts);
```
Event types (written by the engine and the driver through one helper `trace(callId, type, detail)`):
`created`, `port_selected`, `agent_leg_ringing`, `agent_leg_answered`, `agent_leg_failed`, `customer_dialing`,
`customer_ringing`, `customer_answered`, `amd_result`, `ivr_started`, `ivr_digit`, `queued`, `offered`
(inbound to agent), `agent_missed`, `agent_declined`, `answered_by_agent`, `bridged`, `recording_started`,
`recording_failed`, `hold`, `unhold`, `transfer`, `monitor_join` (mode, by), `monitor_leave`, `hangup`
(by, cause), `wrapup_saved`, `crm_queued`, `crm_synced`, `crm_failed`, `recording_uploaded`, `abandoned`,
`callback_created`. Retention: same as recordings (default 180 days), purged in the nightly job.

### 4.3 `callbacks` — missed-call callback items (new)
```sql
CREATE TABLE callbacks(
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL, lead_id INTEGER, campaign_id INTEGER,
  owner_user_id INTEGER, status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','attempted','connected','closed')),
  first_missed_at INTEGER, last_missed_at INTEGER, missed_count INTEGER DEFAULT 1,
  attempts INTEGER DEFAULT 0, last_attempt_at INTEGER, due_at INTEGER,
  close_reason TEXT, closed_by INTEGER, closed_at INTEGER, source_call_id TEXT);
CREATE UNIQUE INDEX ux_cb_open ON callbacks(phone) WHERE status IN ('pending','attempted');
CREATE INDEX ix_cb_owner ON callbacks(owner_user_id, status, due_at);
```

### 4.4 `call_sessions` — progressive sessions (new)
```sql
CREATE TABLE call_sessions(id INTEGER PRIMARY KEY, user_id INTEGER, campaign_id INTEGER, filter TEXT,
  started_at INTEGER, ended_at INTEGER, end_reason TEXT, offered INTEGER DEFAULT 0, dialled INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0, connected INTEGER DEFAULT 0);
```

### 4.5 `crm_outbox` (new; replaces direct writes)
```sql
CREATE TABLE crm_outbox(
  id INTEGER PRIMARY KEY, call_id TEXT UNIQUE,   -- one call log per dialer call, never twice
  crm_lead_id INTEGER, author_user_id INTEGER, body TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','synced','failed','dry_run','blocked')),
  attempts INTEGER DEFAULT 0, next_try_at INTEGER DEFAULT 0, last_error TEXT, fields_error TEXT,
  crm_call_log_id INTEGER, created_at INTEGER, synced_at INTEGER);
CREATE INDEX ix_outbox_due ON crm_outbox(state, next_try_at);
```

### 4.6 `recording_uploads` (new)
```sql
CREATE TABLE recording_uploads(call_id TEXT PRIMARY KEY, local_path TEXT, state TEXT DEFAULT 'pending'
  CHECK(state IN ('pending','converting','uploading','verifying','done','failed')),
  attempts INTEGER DEFAULT 0, next_try_at INTEGER DEFAULT 0, bytes INTEGER, sha256 TEXT, s3_key TEXT, last_error TEXT, updated_at INTEGER);
```

### 4.7 `campaigns` — new columns
`lead_order TEXT DEFAULT 'followup_due_first'` · `ring_next_sec INTEGER DEFAULT 20` ·
`max_queue_wait_sec INTEGER DEFAULT 120` · `inbound_owner_first INTEGER DEFAULT 1` ·
`callback_reassign_hours INTEGER DEFAULT 4` · `preview_sec` (exists; default 15 for progressive sessions).

### 4.8 Settings
| key | default | note |
|---|---|---|
| `calling_days` | `1,2,3,4,5,6` (Mon–Sat) | **CONFIRM** Q3 |
| `calling_start` / `calling_end` | `09:30` / `19:30` | global window; campaign window must sit inside it |
| `followup_min` / `followup_max` | `10:00` / `19:00` | CRM rule for follow-up time |
| `agent_leg_timeout_sec` | `15` | agent must answer the softphone in this time |
| `s3_bucket`, `s3_region`, `s3_prefix` | –, `ap-south-1`, `recordings/` | secrets in env: `AKD_AWS_ACCESS_KEY_ID`, `AKD_AWS_SECRET_ACCESS_KEY` |
| `recording_upload` | `0` | turn on after the bucket exists |
| `recording_presign_sec` | `300` | playback URL life |
| `crm_mode` | `dry_run` | `off` · `dry_run` · `live` (exists, now drives the outbox) |
| `qa_can_listen` | `0` | **CONFIRM** Q9 |
| `notify_monitored_agent` | `0` | **CONFIRM** Q9 |

## 5. Outbound

### 5.1 Agent-first originate (manual, preview/progressive)
Sequence (Asterisk driver; the simulator mimics it with timers):
1. Safety checks (§5.4). Pick a SIM port (`gsm.pickPort`). `newCall()` with `originate_mode='agent_first'`.
   Agent state → `RING` (reason `dialing`). `trace(created)`, `trace(port_selected)`.
2. ARI `POST /channels?endpoint=PJSIP/<ext>&app=akdialer&appArgs=agent,<callId>&timeout=<agent_leg_timeout_sec>`
   with auto-answer headers (MicroSIP honours `Call-Info: answer-after=0`). `trace(agent_leg_ringing)`.
3. `StasisStart agent` → create mixing bridge, add agent channel, start **ringback** to the agent
   (`POST /channels/{agent}/ring` or play `tone:ring`). `trace(agent_leg_answered)`.
4. ARI originate the customer `PJSIP/<num>@<gsm port>` into the app with `appArgs=out,<callId>,HUMAN`
   (no AMD on agent-first). `trace(customer_dialing)`; `ChannelStateChange Ringing` → `customer_ringing`.
5. Customer `StasisStart out` → add to the bridge, stop ringback, start recording, play the recording notice to
   the customer only if the setting says so (today the notice plays on inbound only — **CONFIRM** for outbound;
   default: play `akd-recording-notice` to the customer leg before bridging, ~3 s). Engine `connect()` →
   `TALK`. `trace(customer_answered)`, `trace(bridged)`.
6. Failure paths: agent leg not answered in time → cancel, result `cancelled`, `detail: agent_no_answer`,
   lead **not** counted as an attempt (decrement like `cancelDial`), agent → `IDLE` and toast "Your softphone
   didn't answer — check MicroSIP". Customer leg fails → result from the cause map (§6), agent hears a short
   tone, agent leg hung up, agent → short auto-wrap (existing `finishUnconnected` → `afterCall`).
7. Engine changes: split `driver.originate` into `originateAgentFirst(c, agent)` and the current customer-first;
   `dialLead(…, mode)` chooses by mode. `bridge()` must not create a second agent leg when `r.agentChan` already
   exists (today it drops and re-dials the agent — that logic is for transfers; keep it behind `opts.transfer`).

### 5.2 Progressive session
- `POST /api/agent/session/start {campaignId, filter}` → creates `call_sessions` row, sets `a.session`. Filter =
  same keys as the My Data list (due now / callbacks / grade / procedure / source).
- While the session is active and the agent is `IDLE`: `offerPreview(a, c)` using the session filter →
  `RING` reason `preview` with the countdown (existing `previewAge`, holds while the agent types or is away —
  keep `previewHold`).
- Buttons: **Call now** (`preview-call`), **Skip** with reason (`preview-skip`: later / wrong / dnc / handled),
  **End session** (`session/stop`). Auto-dial at `preview_sec` (0 = only manual).
- Next lead only after `dispose()` (call + wrap-up done) — this is already true because `offerPreview` needs `IDLE`.
- Session ends on: stop, break, logout, no more leads (`end_reason='empty'`), outside calling hours.
  Counters update on each offer/dial/skip/connect.
- Bots (simulator) keep working with the same API.

### 5.3 Lead order (`campaigns.lead_order`)
`pickLeads()` builds `ORDER BY` from the setting:
- `followup_due_first` (default): `status='callback' DESC, followup_at IS NULL, followup_at, priority, attempts, id`
- `priority`: `priority, followup_at, attempts, id`
- `oldest_first`: `created_at, id`
- `rotation`: for pool campaigns, pick per agent in turn (round-robin by `assigned_user_id`) so one agent's leads
  are not all dialled first.
Always: `status IN ('new','retry','callback')`, `next_attempt_at <= now`, not DNC, not intl, attempts < max.
Pending callbacks (`callbacks` table) for the agent go **before** all of these (§8).

### 5.4 Safety rules (each one a test in `test/dialling-safety.test.js`; some exist)
1. Never dial for an agent in `RING/TALK/HOLD/ACW/BREAK/OFF`, with a `pauseAfterCall`, or without a live browser
   (`a.online > 0`), or without an extension.
2. Never dial outside `calling_days` × the stricter of (global window, campaign window). Simulator may ignore via
   `ignore_window_in_sim` (exists).
3. Never dial a DNC number (exists: `dncHas`), an `invalid` lead, or a lead at `max_attempts`.
4. One active call per SIM port (`gsm.busy`); per-SIM daily/hourly caps and min gap (exist); auto-block a SIM after
   N consecutive failures (exists: `fail_streak`).
5. International numbers only via `intl` ports and only by users with `call.intl`.
6. Never two calls for one lead at once (`status='dialing'` guard + unique check on live calls).
7. Masked numbers never reach the dialler (if CRM returns a masked number → refuse with "Number hidden by CRM",
   gap G-03).
8. Shift end: leads queued but not dialled stay `retry` with `next_attempt_at` = next day's start (roll-over).

### 5.5 Click-to-call from the CRM
`POST /api/ext/call {crm_lead_id, agent_crm_user_id}` (`X-Api-Key`): find/create local lead (Module 5 import),
find agent by `crm_user_id`, require agent `IDLE` and online → `manualDial` → `{data:{call_id}}`; agent not free →
409; lead DNC → 422.

## 6. Call results and tracing

### 6.1 Cause → result map (new `server/telephony/causes.js`, shared by driver and tests)
| Situation | Q.850 / event | `result` | `hangup_by` |
|---|---|---|---|
| Answered, talk > 0 | – | `connected` | from who hung up first |
| Rang out | 18, 19 | `no_answer` | system |
| Busy | 17 | `busy` | patient |
| Rejected by callee | 21 | `rejected` | patient |
| Unallocated / invalid / bad format | 1, 3, 28 | `invalid_number` | system |
| Network / gateway | 34, 38, 41, 42, 127, ARI originate error, SIP 5xx | `network_failure` | system |
| Network dropped during talk (not by either party; cause ≠ 16) | ≠16 while bridged | `dropped` | system |
| Patient waited, no agent (predictive/inbound) | queue timeout / caller hung up | `abandoned` | patient / system |
| Answering machine (predictive AMD) | AMD=MACHINE | `machine` | system |
| Agent cancelled before answer / agent leg failed | – | `cancelled` | agent |
| Inbound offered to an agent who didn't answer | ring timeout / decline | `missed` (per-agent row) | – |
| Server restarted mid-call | recovery | `interrupted` (talk) / `dropped` | system |
`switched off / not reachable` arrives from Indian networks usually as 18/19/20 or 27 with an announcement; map
20 → `no_answer` with `result_detail='unreachable'`. Rename existing values in a migration: `invalid` →
`invalid_number`, `congestion` → `network_failure`, `customer` → `patient`. Update `scheduleRetry`
(`invalid_number` closes the lead; `busy` retries in 20 min; `network_failure` retries in 10 min on a **different**
SIM).
**CRM collapse:** `connection_status = result==='connected' ? 'connected' : 'not_connected'`.

### 6.2 Who hung up
ARI `ChannelHangupRequest` arrives for the channel that requested the hangup; record which leg (agent/customer)
first. Agent pressed Hang up in the panel → `agent`. Dispose while talking → `agent`.

### 6.3 Call trace screen
- `GET /api/calls/:id/trace` (scope: `recording.play` rule) → `{call, events:[…], agentEvents:[…], recording}`.
- UI: drawer on any call row (My Calls, Calls & Recordings, live board): vertical timeline with timestamps
  (relative +mm:ss), SIM port + SIM number, durations (ring, talk, hold, wrap), result + detail, CRM sync state
  with the CRM call-log id, recording player.
- Also a **Calls search** for managers+: by phone (last 4 digits search allowed when masked), lead, agent, date,
  result, direction, SIM, min talk (extend existing `GET /api/calls`).

## 7. Inbound

### 7.1 Routing order (per inbound campaign; campaign chosen by SIM/DID — exists `inboundCampaign`)
1. If `inbound_owner_first=1` and the caller is a known lead whose owner is free and online → owner. **CONFIRM** Q7.
2. The campaign's `priority_agents` (up to 10, in order) who are free.
3. Any free agent in the campaign, longest idle first.
Ring each for `ring_next_sec` (today hard-coded 20000 ms in `tick()` — make it the campaign setting).
**Auto-answer off for inbound** (today `a.autoAnswer` exists; force false for `dir='in'`).
Agent who misses or declines: `missed` row, `trace(agent_missed|agent_declined)`, **skip that agent for this call**
(today `rejectOrMissInbound` puts the call back at the head of the queue and the same agent could be picked again —
keep a `c.triedAgents` set).

### 7.2 Queue
- Music on hold while queued (exists). Every 30 s optional "you are in the queue" prompt (setting, default off).
- After `max_queue_wait_sec`: play `akd-callback-message` ("We'll call you back shortly") and hang up → result
  `abandoned` with `detail: queue_timeout` → create callback (§8).
- Caller hangs up while queued/IVR/agent ringing → `abandoned` → create callback.

### 7.3 Screen pop
- When offered: SSE `call` block for that agent includes lead name, grade (with colour), source, procedure,
  last 3 notes (local history; CRM `GET /leads/lookup?phone=` + `/leads/lookup/{lead}/call-logs` when linked,
  cached 10 min).
- Unknown number → "New caller" card; wrap-up shows **Create Lead** (Module 5 §8).
- Browser: `Notification` API ("Incoming call — Rohit K. (Grade 5)") + a ring sound; ask for permission at sign-in.
  Panel shows Answer / Decline; keyboard: Enter = answer.

## 8. Missed-call callbacks
- Create or update (unique open per phone) on: inbound `abandoned`, queue timeout, every agent declined/missed and
  the caller hung up. `owner` = lead owner if active, else the campaign's first priority agent, else unassigned
  (manager's queue). `due_at = now`.
- Auto-close when the same number calls in and connects (`connected`), or an outbound call to it connects
  (`status='connected'`, `close_reason='reached'`).
- Feeding the dialler: in progressive sessions and manual "My callbacks" list, callbacks come first;
  `attempts++` and `status='attempted'` on each try; `callback_id` on the call.
- Reassign: if the owner is offline for `callback_reassign_hours` or `pending` older than that → reassign to the
  next priority agent (or manager queue) and audit. **CONFIRM** Q8.
- Manager screen "Missed & callbacks" (scope): open items with age, owner, missed_count, attempts; actions
  Reassign, Close with reason (`reached_other_way`, `wrong_number`, `spam`, `duplicate`, `other`).
- API: `GET /api/callbacks?status=&owner=` · `POST /api/callbacks/:id/assign {userId}` ·
  `POST /api/callbacks/:id/close {reason}` (permission `leads.assign` + scope on owner).

## 9. Recording → S3 (new `server/recordings.js`)
- **Capture:** keep `bridges/{id}/record` (WAV). Record every connected call (inbound and outbound) unless the
  campaign has `recording=0`. On `endTalk`, insert `recording_uploads(call_id, local_path, 'pending')`.
- **Worker** (every 15 s, one at a time, low priority with `nice`):
  1. `converting`: `ffmpeg -i in.wav -ac 1 -b:a 32k out.mp3` (brief says mono 32 kbps; the nightly job today
     uses `lame` at 16 kbps — replace it). Compute size + SHA-256.
  2. `uploading`: `@aws-sdk/client-s3` `PutObject` to `s3://<bucket>/<prefix>yyyy/mm/dd/<callId>.mp3`,
     `ServerSideEncryption: 'AES256'`, `ContentType: audio/mpeg`, `ChecksumSHA256`.
  3. `verifying`: `HeadObject` → size and checksum match.
  4. `done`: set `calls.recording_s3_key`, `recording_state='uploaded'`, delete local WAV and MP3, `trace(recording_uploaded)`.
  Failure → `attempts++`, backoff `min(2^attempts min, 60 min)`, `failed` after 10 → alert on the board.
- **Playback:** `GET /api/recording/:callId` → if S3 key: `{url}` pre-signed GET valid `recording_presign_sec`,
  else stream the local file (not yet uploaded). Permission per Module 1 (agent: own calls only; manager/supervisor:
  scope; QA/admin: all). **No download for agents** (no `download=1`, `Content-Disposition: inline`).
  Every play → `audit(recording-play)`.
- **Retention:** S3 lifecycle rule (days **CONFIRM** Q10; default 180). Nightly job stops deleting S3-backed rows'
  local files (they're gone) and only cleans files that never uploaded past retention.
- IAM policy: `s3:PutObject`, `s3:GetObject`, `s3:HeadObject` on `arn:aws:s3:::<bucket>/<prefix>*` only.
- Admin screen: queue counts by state, oldest pending age, retry button for failed.

## 10. Listen / Whisper / Barge
- Keep `driver.monitor()` (snoop for listen/whisper; bridge add for barge). Add **Leave** (`DELETE` the supervisor
  channel) and **Switch mode** without redialling (re-snoop).
- Permission: `monitor.listen|whisper|barge` + `inScope(user, call.userId)`. QA listen only if `qa_can_listen=1`.
- The monitoring user must have an extension; their softphone rings (timeout 20 s).
- Panel: live board call card shows buttons; a "Monitoring" bar for the supervisor with the agent name and timer.
- Every action: `audit(monitor-listen|whisper|barge|leave)`, `trace(monitor_join|monitor_leave)`.
- Agent notification off by default (`notify_monitored_agent`, **CONFIRM** Q9).
- Simulator: accept and trace, no audio.

## 11. Wrap-up form
- Opens when the call ends (`ACW`). Auto-closes after the campaign's `wrapup_sec`, or after 2 min offline (exists)
  → call marked `crm_state='missing'`, shows in the agent's "Pending wrap-ups" list for later completion.
- Fields (1:1 with `POST /leads/{lead}/call-logs`):
  `lead_status_id` (grade list from `GET /leads/lead-statuses`, cached 1 h, coloured), `call_summary` (required, ≥ 5
  chars), `followup_date` (between `followup_min`–`followup_max`, ≤ grade's `max_followup_days`; disabled if
  `followup_locked_to_appointment`; not required for `is_lost` grades), `procedure_category_id`
  (`GET /procedure-categories`), and for grade **6C** + connected: `tentative_procedure_date`,
  `expected_patient_budget`, `expected_procedure_date`. Optional: `cost_given_to_lead`, `is_kd_case`,
  `potential`, `is_interested` (enum values PENDING G-10).
- Not-connected calls: no form; the system writes an automatic log (exists as `autolog`): `connection_status=
  not_connected`, summary "Not connected – <result> (auto-logged by dialer)", follow-up = max(existing, now+2 h)
  within the follow-up window. **CONFIRM** whether the CRM wants not-connected logs at all.
- Validation on the server (`engine.dispose`) mirrors the CRM rules so most 422s never happen; CRM 422 errors
  come back via the outbox and are shown on the call row ("Fix and resend").
- DNC checkbox on lost grades (exists).

## 12. CRM call-log sync (outbox)
- On `disposed`/`autolog`: build body, insert `crm_outbox(call_id UNIQUE)` — a second insert for the same call is a
  no-op. Lead without `crm_lead_id` → `blocked` until Module 5 creates it in the CRM.
- Worker every 5 s: take `pending` with `next_try_at<=now`; `crm_mode=dry_run` → store body, `state='dry_run'`;
  `live` → `POST /leads/{crm_lead_id}/call-logs` with **the agent's own token** (`crmToken(author)`); if the agent
  has no valid token → keep pending and retry (the agent's next sign-in unblocks it) — after 24 h fall back to a
  service account if configured (setting `crm_service_account`, **CONFIRM**).
- 200 → `synced`, store `call_log_id`, update local lead from the response (grade, follow-up). 422 → `failed` with
  `fields_error` (needs a human). 401 → refresh once then retry. 5xx/timeouts → backoff (30 s, 1, 2, 5, 15, 60 min).
- Remove all direct MySQL writes from `crm.js` (`statements`, `run`); keep the file for the API client
  (`server/crm.js` → `crmApi(method, path, body, userId)` with envelope handling and phone/token redaction).
- Admin "CRM sync" screen: counts by state, failed rows with errors, resend, dry-run diff export (for the Phase 3
  week-long comparison).

## 13. API summary (new/changed)
| Method path | Who | Notes |
|---|---|---|
| `POST /api/agent/dial {leadId|phone}` | `call.make` | agent-first; 409 if not IDLE |
| `POST /api/agent/session/start {campaignId, filter}` · `/session/stop` | `call.make` | progressive |
| `POST /api/agent/preview-call` · `/preview-skip {reason}` · `/preview-hold` | `call.make` | exist |
| `POST /api/agent/answer` · `/decline` | `call.make` | decline is new |
| `POST /api/agent/hold` · `/hangup` · `/transfer {toUserId}` · `/dispose {…}` | `call.make` | exist |
| `GET /api/agent/wrapup-form?callId=` | `call.make` | grade list + rules for the form |
| `GET /api/agent/pending-wrapups` | `call.make` | calls with `crm_state='missing'` |
| `GET /api/calls?…` · `GET /api/calls/:id/trace` | scope | search + trace |
| `GET /api/recording/:callId` | scope | presigned URL or local stream |
| `GET/POST /api/callbacks…` | scope | §8 |
| `POST /api/sup/monitor {callId, mode}` · `/monitor/leave` | `monitor.*` + scope | |
| `GET /api/admin/crm-outbox` · `POST /api/admin/crm-outbox/:id/resend` | admin | |
| `GET /api/admin/recordings` · `POST …/:callId/retry` | admin | |
| `POST /api/ext/call` | API key | §5.5 |
| `GET /api/ext/calls/:id` | API key | result, durations, `recording_available` |

SSE (agent): `call` gains `result`, `resultDetail`, `ringing: 'agent'|'patient'`, `offered` (inbound pop data),
`session` counters.

## 14. Tests
- `test/causes.test.js`: the full cause → result table (§6.1) incl. renamed values.
- `test/dialling-safety.test.js`: all rules in §5.4 (extend the existing file).
- Agent-first sequence with the simulator: agent leg timeout → `cancelled`, attempt not counted; customer busy →
  `busy`, retry +20 min; connected → TALK; recording upload row created.
- Progressive session: next lead offered only after dispose; skip reasons set lead state; session ends when empty.
- Lead order variants return the expected first lead.
- Inbound: owner-first, priority order, ring-next skips agents who missed; queue timeout → abandoned + callback;
  repeat call connects → callback closed.
- Outbox: unique per call; dry-run stores body; 422 → failed with fields; 5xx → backoff; token refresh path;
  no direct MySQL import left in `crm.js` (static check).
- Recordings worker with a fake S3 client: verify mismatch → retry; success deletes local files.
- Monitor permission matrix by role and scope.
- Trace: a full connected call produces the expected ordered event types.

## 15. Manual test script (real gateway, Phase 2 DoD)
2 agents on MicroSIP, 1 manager. 20 outbound + 10 inbound calls covering: connected, no answer, busy, rejected,
switched off, invalid number, network failure (pull a SIM), agent softphone not answering, patient hangs up in
queue, queue timeout, decline → next agent, transfer, hold, listen, whisper, barge, wrap-up with each grade type,
6C extra fields, not-connected auto log. Check: each result appears once or more; traces correct; recordings in
S3 and gone locally; playback works for agent (own) and manager (team) and is refused for another team; CRM
dry-run bodies match what agents entered.

## 16. Definition of done
Brief Phase 2 DoD + Phase 3 DoD for the outbox: every result type seen, recordings verified in S3 and deleted
locally, TL barges into a team call, all safety tests pass, one week dry-run with zero duplicates, then live.

## 17. Open questions
Q3 calling window and days · Q7 inbound owner-first, ring time, max wait · Q8 callback reassignment rule ·
Q9 QA listen, agent notice · Q10 S3 bucket/retention · G-03 unmasked phone for dialling · G-09/G-18 call logs for
calls without a lead (missed/unknown) · G-10 enum values · G-11 recording reference on call logs ·
**CONFIRM:** recording notice on outbound calls; whether not-connected calls are logged to the CRM; service
account fallback for CRM writes.

## 18. Progress
**2026-12-24: built, checked on the simulator only.**
- **Server:** `engine.js` (agent-first dialling, sessions, wrap-up rules, owner-first incoming), `trace.js`, `callbacks.js`, `crm.js` (queue), `recordings.js` + `s3.js`, `telephony/causes.js`, `calling-api.js`.
- **Screens:** `public/calling.js`, driven by the live stream through `public/desk-live.js`. `npm run preview` shows them on sample data without signing in.
- **Tests:** `test/calling.test.js`, `test/sync.test.js`, role matrix in `test/api.test.js`.
- **Defaults used for open questions:** the patient's own agent rings 20 s, then the next free agent; Mon to Sat 09:30 to 19:30; QA does not listen live.
- **Not built:** follow-up limit check against `max_followup_days`; automatic close of a forgotten wrap-up; click-to-call API for the CRM; editing a rejected CRM entry before resending it.
- **Never tested:** a real gateway or Asterisk, the staging CRM (sign-in and call-log), a real S3 bucket, upgrading a copy of the live 1.8.6 database.
