# AK Clinics PC Dialer — Build Brief and Full Context

> **Who this is for:** an AI coding assistant (or developer) starting work on the AK Clinics PC dialer.
> Read this whole file before writing code. It is the single source of context: business goal, hardware,
> existing code, CRM contract, the three use cases, the build phases and the rules of work.
> Written 2026-12-18. Facts about the code were read from AK Dialer Pro 1.8.6; nothing was run.

---

## 0. How to use this brief

1. Read sections 1–5 for context, 6–8 for what to build, 9–10 for the contracts, 11–13 for how to work.
2. Start with **Phase 0** (section 11). Do not jump to later phases: each phase ends with a test that must pass.
3. Anything marked **PENDING** depends on something the CRM team or the clinic has not delivered yet.
   Build it behind an interface, keep it switched off, and never invent the missing endpoint or field.
4. Anything marked **CONFIRM** is an assumption that the product owner must confirm (section 15).

---

## 1. The product in one page

**AK Clinics** (hair, skin and cosmetic clinics, India) runs a sales floor of Patient Advisors ("agents") who call
leads from Google Ads, Meta Ads and the website, book consultations and follow up. Today they:

- read leads in the in-house **CRM web app**,
- dial by hand on company phones,
- then retype the outcome, notes and follow-up date into the CRM.

Result: lost calling time, missed follow-ups, missed inbound calls nobody calls back, no live view of who is
working, no reliable talk-time data, and no central call recordings.

**We are building a PC-based calling platform** that fixes this, by **forking and changing AK Dialer Pro 1.8.6**,
a self-hosted Node.js dialer the company already has. Agents work in **Chrome/Edge on a desk PC with a USB headset**.
Calls go through the clinic's **GSM gateway SIMs**, switched by **Asterisk** on the clinic's **Dell T40 server**.
The **CRM stays the master copy** of leads, owners, statuses and follow-ups; the dialer reads from it and writes
call results back through its REST API.

The platform must deliver **three use cases**:

- **A. Calling** — click-to-call, automatic calling, inbound routing, live call status, recording to S3,
  listen/whisper/barge, post-call wrap-up synced to the CRM.
- **B. Reporting and live visibility** — live agent status board, agent performance card, campaign dashboard,
  inbound/missed-call reports.
- **C. Lead creation and distribution** — global dump of new leads, assignment to agent dumps by rules,
  create-lead for unknown inbound callers.

---

## 2. Glossary

- **Agent / Patient Advisor:** frontline caller. **TL:** Team Leader (manages one team). **Supervisor / Manager:**
  oversees several TLs. **QA:** quality team, reviews recordings. **Admin:** full access.
- **Lead / Patient:** a prospective customer in the CRM. Has an owner (agent), a status (**grade**, e.g.
  "Grade 1: Not Contacted", "Grade 6C: Potential"), a stage, a lead source and a follow-up date.
- **Lead source / Campaign:** where the lead came from (Google Ads, Meta – Hair Transplant, Website…). There are
  about **21 inbound campaigns** (each tied to a lead source / phone number). In the dialer, a "campaign" is also a
  calling configuration (mode, hours, retries, caller SIMs).
- **Dump:** a pool of leads. **Global dump** = unassigned new leads. **Agent dump** = leads owned by one agent.
  The CRM's **Today Calling — Dump 1** is the agent's daily work list (fresh leads + follow-ups due).
- **Connected call:** the patient answered and talk time > 0 s. **Not connected:** no conversation.
- **Disposition / wrap-up:** the outcome form after a call (grade, summary, follow-up date, treatment…).
- **Wrap-up time / ACW:** after-call work time while filling the form.
- **Progressive dialling:** dial one lead per free agent, after a short preview. **Predictive:** dial more numbers
  than free agents, betting some won't answer (risky on SIMs — see 6.2).
- **Listen / Whisper / Barge:** a superior hears a live call silently / talks only to the agent / joins all parties.
- **SIM port:** one SIM slot on the GSM gateway = one simultaneous call.

---

## 3. Hardware, network and people (current state)

- **Server:** Dell PowerEdge T40 (Xeon E-2224G, 4 cores, 16 GB RAM, SATA disks), already at the clinic.
  AK Dialer Pro ships a `t40` install profile (line cap 80, A-law, HDD-tuned SQLite, nightly MP3 compression,
  storage on a third disk `/srv/akd-storage`).
- **GSM gateway(s):** the business reports **19 SIMs for national calling + 2 SIMs for international calls**.
  AK Dialer Pro's docs assume **2 gateways × 32 ports (64 SIMs)**. **CONFIRM make, model and port count** before
  any telephony work (common makes: Dinstar, Synway, Yeastar, OpenVox). The gateway must let each SIM port register
  to Asterisk as its own SIP account.
- **Capacity rule:** one SIM = one call at a time. With 19 SIMs the floor can never have more than 19 simultaneous
  national calls, inbound and outbound combined.
- **Agents:** about 19–30 on the floor (the dialer is sized for 60), 7 Team Leaders, supervisors, QA, admin.
- **CRM:** Laravel + Passport web app. Staging API `https://staging.akclinics.com/api/v1/`, prod URL **PENDING**.
- **Cloud:** AWS S3 (region `ap-south-1`, Mumbai) for recordings — **CONFIRM account and bucket**.

---

## 4. Related work (so you don't duplicate or break it)

- **Platform: Windows PC.** This project is computer software used by agents on Windows desk PCs, and it is built with
  PC methodologies: the agent panel, softphone (MicroSIP), USB headset, installers and testing all target Windows PCs.
  It is not a mobile app; do not plan or write any phone-app code here.
- Useful specs in the reference folder `C:\Users\visha\StudioProjects\ak-one` (read-only for you; use only the
  business, CRM and design documents listed here):
  - `README.md` — business requirements, roles, KPIs, flows, business rules.
  - `.claude/backend/CRM_API_v1.md` — the **authoritative live CRM API contract** and Gap Register.
  - `.claude/backend/README_Backend.md` — the *proposed* (not yet built) CRM endpoints.
  - `.claude/roadmap/FUTURE_CONTACT_CENTRE.md` — IVR, queues, routing, barge (the scope this PC dialer covers).
  - `.claude/design/design-tokens.json` — colours, radii, font (use for the PC panel too).
- Earlier explainer artifacts (claude.ai): "CRM gateway dialer plan" and "GSM dialer build plan".

---

## 5. The existing AK Dialer Pro 1.8.6 code (your starting point)

Location: `AK_Dialer_Pro_v1.8.6/ak-dialer-pro` (same code as GitHub `baledeen-akclinics/ak-dialer-pro`,
2 upload commits, no history, no tests, `package.json` licence `UNLICENSED`).

### 5.1 Stack
- **Node.js ≥ 22.5**, no web framework (plain `http` server), **built-in `node:sqlite`** (`DatabaseSync`),
  one DB file `data/akdialer.db` (WAL mode). Only optional dependency: `mysql2`.
- Front end: vanilla JS + one HTML page (`public/index.html`, `app.js`, `msg.js`, `userwise.js`, `activity.js`,
  `style.css`, Inter font files). Live updates by **Server-Sent Events** (`/api/stream`).
- About 3,500 lines in total. Data dir from `AKD_DATA` env (default `./data`), with `recordings/` and `backups/`.

### 5.2 Server modules (`server/`)
- `index.js` (~540 lines): HTTP router, about 40 routes under `/api/*` — login/signout/me/password, agent actions
  (`/api/agent/*`), supervisor actions (`/api/sup/*`, incl. `/api/sup/monitor`), campaigns, leads, users, DNC,
  calls, QA, settings, GSM, telephony, timeline, audit, backup, hooks (`/api/hooks/wati`, `/api/hooks/sms`),
  stream, health. Session token auth; role checks with `need(u, 'admin', 'supervisor', …)`.
- `engine.js` (~630 lines): the dialer brain. Agent states `OFF, IDLE, RING, TALK, HOLD, ACW, BREAK`.
  Modes: `preview`, `progressive`, `predictive` (adaptive pacing, 3% abandon cap with brake), `inbound` (ACD queue,
  IVR options, top-10 priority agents per source), `manual`, `whatsapp` (virtual call timing), `intl` (TL-only
  international SIMs with daily limit). `dialLead()` picks the route (`trunk`, `gsm`, `gsm_then_trunk`).
- `telephony/asterisk.js` (~150 lines, **marked beta**): ARI driver over REST + WebSocket (`/ari/events`).
  Outbound: originates the **customer leg first** on a SIM/trunk, plays a recording notice + music on hold on
  answer, then creates a mixing bridge and originates the agent leg with auto-answer headers. Records the bridge as
  `<callId>.wav`. Monitor: `snoop` channel (spy both, whisper out) for listen/whisper, `addChannel` for barge.
- `telephony/simulator.js`: default driver — fake calls and bot agents for training/demo.
- `gsm.js`: SIM port pool, `pickPort()`, per-SIM daily/hourly limits, auto-block of failing SIMs, dedicated SIMs
  per agent, international SIM flags, operator-approval flag for predictive on GSM.
- `crm.js`: **writes directly into the CRM MySQL** (`lead_call_logs`, `leads`, `lead_status_logs`) with dry-run /
  live modes; `importFollowups()` imports a day's follow-ups (auto at `crm_auto_import_time`, default 09:45);
  conversion report reads New-CRM appointments and Old-CRM bills.
- `reports.js`: productivity, hourly, call-to-call gaps, campaigns, grades, CRM write-back, QA; CSV export.
- `messaging.js`: SMS (GSM/DLT) and WhatsApp (WATI) templates — **switched off by default; out of scope here**.
- `activity.js`, `waactivity.js`: ActivityWatch PC usage + WhatsApp counter — optional, out of scope here.
- `maintenance.js` (nightly jobs, recording retention 180 days), `upgrade.js` (schema migrations, seed data),
  `db.js` (schema, settings, password hashing with scrypt).

### 5.3 SQLite schema (abridged)
- `users(id, username, email, name, role ∈ admin|supervisor|manager|agent|qa, reports_to, team, extension, crm_user_id,
  auth_source ∈ crm|local, pass_hash, must_change, active, wa_number, last_login_at, …)`. Team Leaders are `role=manager`;
  `is_tl` is kept only for old code and equals `role=manager`. `crm_tokens` holds each user's encrypted CRM tokens.
- `campaigns(type ∈ predictive|progressive|preview|inbound, status, max_ratio, target_abandon, ring_timeout,
  max_attempts, retry_minutes, start_time, end_time, caller_id, wrapup_sec, amd, recording, inbound_did, crm_sync…)`
- `campaign_agents(campaign_id, user_id)`
- `leads(id, campaign_id, crm_lead_id, name, phone, city, procedure, source, grade, assigned_user_id, status,
  attempts, next_attempt_at, last_result, last_comment, followup_at, priority, callback_user_id, …)`
- `calls(id TEXT, campaign_id, lead_id, user_id, direction, phone, start, answer, connect, end, wrap_end, ring_sec,
  talk_sec, hold_sec, acw_sec, queue_sec, result, status_id, comment, followup, crm_state, recording, hangup_by, extra JSON)`
- `agent_events(user_id, state, start, end, reason, call_id, campaign_id)` — the source for all time reports.
- `qa_reviews`, `dnc`, `crm_log`, `settings(key,value)`, `audit`, `notes`, `sessions`.

### 5.4 Known problems to fix
1. **Live calling unproven:** Asterisk driver is beta; product runs in Simulator mode out of the box.
2. **Direct CRM database writes** — must be replaced by the CRM REST API (section 9).
3. **Own user list with default passwords printed in the README** (`admin/Admin@2026`, `agent01–30/Agent@2026`, …).
4. **No tests, no lint, no CI**; settings (incl. ARI password `change-me`) live in SQLite, not env.
5. **Port config assumes 64 SIMs**; must match the real gateway.
6. **Listen/barge limited to supervisor/admin**, not hierarchy-scoped.
7. **Licence/authorship unknown** — get written permission from the company to modify and own the code.

---

## 6. Use case A — Calling

### 6.1 Target call architecture
```
[Agent PC: Chrome panel + softphone + headset]
        │ HTTPS + SSE                         │ SIP/RTP (LAN)
        ▼                                     ▼
[Dialer Server (Node, T40)] ──ARI──► [Asterisk 22 (T40)] ──SIP──► [GSM gateway] ──SIM──► Patient
        │ REST (service account)              │ WAV recordings
        ▼                                     ▼
[AK Clinics CRM API]                 [Recording job → MP3 → AWS S3]
```
- Softphone: **MicroSIP** (free Windows SIP app) in phase 2; a **WebRTC phone inside the panel** (e.g. SIP.js or
  JsSIP + Asterisk `res_pjsip` WSS) is a later improvement so agents use one window.
- Each SIM port = one PJSIP endpoint in Asterisk (`gsm1-p01 …`). International SIMs flagged `intl`.

### 6.2 Outbound — click-to-call and automatic calling
**User stories**
- As an agent, I click **Call** on a lead and within a few seconds I'm talking to the patient.
- As an agent, I start a **Progressive session** on my filtered list: each lead is previewed for N seconds
  (default 15) with **Call now / Skip / End session**, then dialled; the next one comes only after my call
  *and* wrap-up are done.
- As a TL, I can set the order leads are dialled in for a campaign.

**Requirements**
- Click-to-call from the panel; also `POST /api/ext/call {crm_lead_id, agent_crm_user_id}` (API key) so the CRM
  can add a Call button later.
- **Agent-first originate for manual and progressive** (ring the agent's softphone, then dial the patient) so a
  patient never answers into silence; keep customer-first only for predictive. (The current driver is customer-first
  for all modes — change it.)
- Lead order per campaign: `followup_due_first` (default), `priority`, `oldest_first`, `rotation` (spread across
  agents). Respect `max_attempts`, `retry_minutes`, DNC, calling hours.
- **Predictive stays OFF** until the SIM operator gives written approval (operators block SIMs used by auto-dialers;
  `gsm.js` already has an approval flag). Progressive is the default mode.
- Masked phone numbers can't be dialled — the CRM service account needs `leads.view-phone` (gap G-03).

**Safety rules (must have tests)**
- Never dial for an agent who is RING/TALK/HOLD/ACW/BREAK/OFF or paused.
- Never dial outside calling hours (**CONFIRM**: 09:30–19:30 IST Mon–Sat; CRM follow-ups must be 10:00–19:00).
- Never dial a DNC number; one active call per SIM; per-SIM daily/hourly limits; auto-block a failing SIM.
- Remaining queued calls at shift end roll over to the next morning.

### 6.3 Live call status
Map Asterisk hang-up causes / ARI events to one `result` per call, shown live on the agent's screen and wallboard
and stored on `calls.result`:
- `connected` (answered, talk > 0) · `no_answer` (rang out, cause 19/18) · `busy` (17) · `rejected` (21)
- `invalid_number` (1, 28) · `network_failure` (34, 38, 41, 42 / gateway errors) · `dropped` (hung up during talk by network)
- `abandoned` (predictive/inbound: patient waiting, no agent) · `machine` (AMD) · `cancelled` (agent cancelled)
- Also store `hangup_by` (agent / patient / system) and `ring_sec`, `talk_sec`, `hold_sec`, `acw_sec`.
- For the CRM, collapse to `connection_status = connected | not_connected`.
- **Acceptance:** a test table (cause → result) in `test/` and a manual test of each result on the real gateway.

### 6.4 Inbound calls
**User stories**
- As an agent who is free, I get a **browser notification + ringing panel with Answer / Decline** and a screen pop
  (name, grade, source, last notes) when a patient calls.
- If I'm busy or don't answer in time, the call moves to the next free agent — the patient is never dropped silently.
- As a TL, I see every missed or abandoned call and who owns its callback.

**Requirements**
- Identify the inbound campaign by the SIM/number dialled (each SIM or DID mapped to a lead source, already in
  1.8.6). Optional IVR menu per campaign (exists).
- Routing: owner agent first if free (**CONFIRM**), then the campaign's top-10 priority agents in order, then any
  free agent in the campaign; ring each for `ring_next_sec` (default 20, setting); **auto-answer OFF for inbound**.
- Queue with music on hold while all agents are busy; max wait setting; play a "we'll call you back" message on timeout.
- Screen pop via `GET /leads/lookup?phone=` (CRM). Unknown numbers → "New caller" with Create Lead in wrap-up (8.3).
- **Missed-call callback:** every missed, abandoned or declined inbound call creates a callback item
  `{owner, phone, lead, campaign, first_missed_at, missed_count, attempts, status Pending→Attempted→Connected→Closed,
  close_reason}`. It enters the owner's auto-call queue with priority; closes automatically if the patient calls
  again and connects. TL can reassign or close with a reason; auto-reassign after X hours / owner offline (**CONFIRM**).
- Capture per inbound call: caller number, campaign/source, agent, queue wait, ring time, talk time, outcome
  (answered / missed / abandoned / declined), recording.

### 6.5 Recording to S3
- Record every connected call (inbound and outbound) from bridge start; play a short recording notice to the
  patient (exists: `sound:akd-recording-notice`).
- Background job (new module `server/recordings.js`): WAV → MP3 (`ffmpeg`, mono 32 kbps), upload with
  `@aws-sdk/client-s3` to `s3://<bucket>/recordings/yyyy/mm/dd/<callId>.mp3` with SSE encryption, verify with
  `HeadObject` (size + checksum), then set `calls.recording_s3_key`, then delete the local file. Retry with backoff;
  keep a queue table `recording_uploads(call_id, state, attempts, last_error)`.
- Playback: server returns a **5-minute pre-signed GET URL** only to allowed roles (agent: own calls; TL: own team;
  supervisor: their teams; QA/admin: all). No download button for agents. Log every playback in `audit`.
- Retention via an S3 lifecycle rule (**CONFIRM** days; current local default 180). IAM user may only
  `PutObject/GetObject/HeadObject` on that bucket prefix.
- Later (PENDING G-11): send the recording reference to the CRM call log.

### 6.6 Listen / Whisper / Barge
- Keep the existing ARI snoop/bridge implementation. Change permission: **TL → own team, supervisor/manager →
  agents under them (via `reports_to`), admin → all**. QA: listen only (**CONFIRM**).
- The superior's softphone rings to join; panel shows Listen / Whisper / Barge / Leave buttons on each live call.
- Every monitor action is audited. Agents are not notified (**CONFIRM** policy).

### 6.7 Post-call wrap-up form
- Opens automatically when the call ends; agent state = ACW; auto-close after the campaign's `wrapup_sec` or
  2 minutes offline (exists).
- Fields (map 1:1 to `POST /leads/{lead}/call-logs`): grade (`lead_status`, from `GET /leads/lead-statuses`,
  coloured), `call_summary` (required), `followup_date` (10:00–19:00, ≤ the grade's `max_followup_days`, disabled if
  `followup_locked_to_appointment`), treatment (`procedure_category_id` from `GET /procedure-categories`), and for
  grade 6C + connected: `tentative_procedure_date`, `expected_patient_budget`, `expected_procedure_date`.
  Optional: `cost_given_to_lead`, `is_kd_case`, `potential`, `is_interested` (enum values PENDING G-10).
- Show CRM 422 field errors inline. Save locally first, then sync (section 9.4).

---

## 7. Use case B — Reporting and live visibility

### 7.1 Hierarchy and scope (new)
- Add `users.reports_to` (user id) and keep `team`, `is_tl`. Scope rule: a user sees themselves + everyone below
  them in the tree; admin sees all; QA sees calls of all agents but no admin screens.
- Source of truth: **CONFIRM** whether the hierarchy lives in the CRM (then sync it) or is maintained in the dialer.

### 7.2 Live status board
- One card/row per agent: state (**Available, Ringing, On call + timer + patient name + direction, On hold,
  Wrap-up, Break + reason, Idle, Logged out**), time in state, calls today, talk time today, current campaign.
- **Idle** = logged in, available, no call and no panel activity for `idle_threshold_min` (**CONFIRM** 5 min).
- **Logged out** within ~60 s of the browser closing or the network dropping (SSE heartbeat; exists in 1.8 fixes).
- Colours from design tokens: available = success, on call = primary, idle = warning, break = info, logged out = gray.
- Filters: team, campaign, state. Click an agent → their timeline (`/api/timeline` exists) and live call controls.

### 7.3 Agent performance card
Periods: Today / This week / This month / Custom. Per agent, team roll-up, and comparison table.
- **Calls:** total, outbound, inbound, connected, not connected, connect rate = connected ÷ attempted × 100.
- **Talk:** total talk time, average talk time = total ÷ connected, total ring, hold and wrap-up time.
- **Inbound:** received, answered, missed, abandoned, answer rate, average ring/wait time.
- **Leads:** leads called (unique), **leads cleared**, **leads advanced to a next stage/grade** (**CONFIRM** which
  grade changes count), follow-ups due vs done.
- **Callbacks:** completed, still open, age of the oldest.
- **Business:** onboarded / converted, high-value (**CONFIRM** definitions, gap G-10), appointments, walk-ins (from
  CRM; the 1.8.6 conversion report reads CRM DB today — switch to API when available, else keep read-only).
- **Time:** logged-in time, available, on-call, idle, break (approved / unapproved), occupancy %.
- Built from `calls` + `agent_events` (+ CRM for conversions). Cache per `report_cache_sec`. CSV export by role.

### 7.4 Campaign dashboard
Per campaign / lead source, live and by date range: leads in dump, leads left today, dialled, connected, connect
rate, abandon rate, average wait (inbound), agents logged in / on call, appointments, conversions, SIM usage.

### 7.5 Existing reports to keep
Hourly, call-to-call gaps, grades, QA scores, SIM-wise, audit — all with CSV export, hierarchy-scoped.

---

## 8. Use case C — Lead creation and distribution

### 8.1 Global dump
- Every new lead without an owner goes to the **global dump** (a dialer view over `leads` with
  `assigned_user_id IS NULL`). Sources:
  1. **CRM push** (preferred): CRM calls `POST /api/ext/leads` (API key, idempotent on `crm_lead_id`) when a lead is
     created. **PENDING** — needs the CRM team to add a webhook.
  2. **Pull fallback:** poll the CRM every few minutes. **PENDING** — no "new leads since" endpoint exists yet;
     Dump 1 only returns leads visible to the account.
  3. Morning import of follow-ups (exists, but via DB — move to `GET /leads/today-calling/dump-1`).
  4. CSV upload by admin (exists).
- Dedupe by normalised phone (E.164, `+91` default, rules from `GET /countries`).

### 8.2 Assignment to agent dumps
- Rule engine (new `server/assign.js`), per campaign/lead source, run on every new lead:
  1. Returning patient → previous owner if active.
  2. Eligible agents = active, logged in today, in the campaign, under daily cap.
  3. Order by agent **priority tier**, then **seniority**, then **fewest open leads** (round-robin tie-break).
  (**CONFIRM** the rules and whether the CRM already auto-assigns — if the CRM assigns owners itself, the dialer
  must follow the CRM and not reassign.)
- Manual: TL/supervisor screen to move single or bulk leads between global dump and agent dumps, with audit.
- The new owner must be written back to the CRM — **PENDING** (no owner-update endpoint in Swagger).

### 8.3 Create lead for a new inbound caller
- When an unknown number calls and the agent talks, the wrap-up form shows **Create Lead**: phone (pre-filled,
  normalised), name, gender, city, treatment (procedure category), lead source (default = inbound campaign's source),
  notes. Then the call log is saved against the new lead.
- CRM `POST /leads` + `GET /lead-sources` are **PENDING (gap G-07)**. Until then: store as a local lead with
  `crm_state='pending_create'`, show it in a "Pending CRM sync" list, and sync automatically once the endpoint exists.
- Never call `POST /campaign-leads` (website-only, needs the site secret).

---

## 9. CRM API contract (authoritative: `.claude/backend/CRM_API_v1.md` in the reference folder, section 4)

### 9.1 Transport
- Base: `https://staging.akclinics.com/api/v1/` (prod PENDING). Envelope on every response:
  `{ "status": true, "code": 200, "message": "…", "data": {…} }`; errors `status:false`; 422 →
  `data.errors {field:[msg]}`. IDs are integers. Permission-gated (Spatie names), `is_super_admin` = full access.
- Auth (Laravel Passport): `POST /auth/login {email,password}` → `access_token, refresh_token, expires_in (3600),
  user`; `POST /auth/refresh {refresh_token}` (**rotates** — store the new one); `POST /auth/logout`; `GET /auth/me`.
  Login rate limit 5/min per IP/email.

### 9.2 Endpoints you may call
- `GET /leads/today-calling/dump-1` — paged (`per_page ≤ 100`), filters `lead_owner_id, lead_status_id,
  procedure_category_id, call_status, sort_by, followup_date_from/to, created_at_from/to, phone, q`.
- `GET /leads/lookup?phone=` (≥ 8 digits) and `GET /leads/lookup/{lead}/call-logs`.
- `GET /leads/lead-statuses` — grades with `color, is_lost, max_followup_days, followup_locked_to_appointment`.
- `POST /leads/{lead}/call-logs` — save the call outcome (fields in 6.7). Returns `call_log_id` and the updated lead.
- `GET /countries`, `GET /procedure-categories` (public).

### 9.3 Identity model (decision needed, recommend option 1)
1. **Users log in to the dialer with their CRM email/password** (dialer calls `/auth/login`, keeps the agent's
   token server-side, maps `user.id` → `users.crm_user_id`, roles/permissions → dialer role). Call logs are then
   written as the real agent. Remove the local default accounts.
2. Or one **service account** for all CRM writes (simpler, but every call log shows the same author).

### 9.4 Sync rules
- **Write locally first, then sync.** Each call gets a stable `calls.id`; a `crm_sync` outbox table holds pending
  writes; retry with backoff; never send the same call twice (mark `crm_state=synced` with `call_log_id`).
- Replace every direct MySQL statement in `crm.js` with API calls; keep a **dry-run** mode that logs the request
  body instead of sending it (useful for the week-long comparison in Phase 3).
- Redact phone numbers and tokens in logs.

### 9.5 Gaps that block parts of this plan (ask the CRM team)
G-03 unmasked phone for dialling · G-07 create lead + lead sources · owner update / assignment endpoint ·
new-lead webhook or "since" query · G-09/G-18 call events for calls without a lead (missed/unknown) with an
idempotency key · G-10 enum values and KPI definitions · G-11 recording reference on a call log ·
G-13 live status in the CRM (optional) · G-20 reports in the CRM (optional) · G-21 QA scorecards (optional — the
dialer already has QA).

---

## 10. New dialer-side API (for the CRM and other systems)

All under `/api/ext/*`, authenticated by `X-Api-Key` (stored hashed in settings, rotatable), JSON in/out,
same envelope style as the CRM:
- `POST /api/ext/leads` — new lead from CRM `{crm_lead_id, name, phone, source, procedure, owner_crm_user_id?}`;
  idempotent on `crm_lead_id`.
- `POST /api/ext/call` — click-to-call from CRM `{crm_lead_id, agent_crm_user_id}` → `{call_id}` or 409 if the
  agent isn't free.
- `GET /api/ext/agents` — live state of each agent (for a CRM widget).
- `GET /api/ext/calls/{id}` — call result, durations, recording availability.

---

## 11. Build phases (each ends with a Definition of Done)

**Phase 0 — Repo, laptop and cleanup (2–3 days)**
- New git repo from the 1.8.6 code (company permission first). Branch per phase; small commits.
- Laptop: Node.js 22 LTS, Git, VS Code (ESLint, SQLite Viewer, REST Client), Bruno or Postman, WSL2 + Ubuntu 24.04
  with Asterisk 22 for local tests, MicroSIP, USB headset, DB Browser for SQLite, AWS CLI, ffmpeg.
- Move secrets/config to `.env` (`AKD_DATA`, ARI credentials, CRM base URL, AWS keys, API key); add `.gitignore`.
- Remove default passwords from code and README (force first-login password change at minimum).
- Add `node --test` with a first test suite (dialling safety rules, state machine), ESLint, a GitHub Actions job.
- **DoD:** `npm test` passes; app starts in Simulator mode; no secrets in the repo.

**Phase 1 — Telephony proof on the real gateway (~1 week, with a telecom engineer)**
- Record gateway make/model/firmware; register each SIM port to Asterisk (PJSIP); mark the 2 international SIMs;
  set A-law; close SIP/ARI ports to the internet (LAN only, firewall).
- Generate Asterisk config with `install/asterisk/generate-config.js` updated to the real port count.
- **DoD:** with MicroSIP, one outbound call to a test mobile and one inbound call to a SIM number both work with
  two-way audio; then the same calls work via ARI from the dialer with recording.

**Phase 2 — Use case A: Calling (2–3 weeks)**
- Agent-first originate; click-to-call; progressive session with preview; lead-order setting; hang-up cause mapping;
  inbound ring-next with notifications and auto-answer off; missed-call callbacks; recording → S3; scoped monitor.
- **DoD:** on the real gateway with 2 agents: 20 outbound and 10 inbound calls, every result type seen at least
  once, recordings in S3 and deleted locally, TL barges into a team call, all safety-rule tests pass.

**Phase 3 — CRM link (1–2 weeks)**
- CRM login + token refresh; Dump 1 as the agent list; lookup screen pop; wrap-up → `POST /leads/{lead}/call-logs`
  via the outbox; remove all direct MySQL writes.
- **DoD:** one week in dry-run with a daily comparison against what agents entered by hand; then live with zero
  duplicates and zero lost call logs.

**Phase 4 — Use cases B and C (2 weeks)**
- `reports_to` hierarchy; live board; performance card; campaign dashboard; inbound and missed-call ageing reports;
  global dump; assignment engine; manual reassign; Create Lead (pending-sync until G-07 lands).
- **DoD:** TL/supervisor/admin each see exactly their scope; KPI numbers match a hand count on a test day.

**Phase 5 — Pilot and hardening (1–2 weeks)**
- 3–5 agents, progressive only, one week. HTTPS (Caddy or nginx with an internal certificate), nightly SQLite
  backup to S3, alerts for SIM/gateway offline and recording-upload backlog, runbook for the support person.
- **DoD:** a full pilot week with no lost calls or logs; then roll out to the floor team by team.

Rough total: 9–11 weeks. These are estimates, not commitments.

---

## 12. Non-functional requirements
- **Reliability:** a dialer crash must not drop live calls silently; restart recovers state (1.8 has crash
  recovery — keep and test it). Health endpoint monitored.
- **Performance:** panel updates < 1 s; click-to-call to agent ring < 3 s; T40 profile limits respected.
- **Security:** HTTPS only; sessions expire; role + hierarchy checks on every endpoint (server-side, not just UI);
  API keys hashed; SIP/ARI never exposed to the internet; audit log for logins, monitor, playback, reassignments,
  settings changes.
- **Privacy:** patient phone numbers masked in UI for roles without need; never in logs; recordings encrypted at rest
  and accessible only via short-lived signed URLs.
- **Compliance (India):** calling hours, DNC list, recording notice, operator rules for SIM-based bulk calling;
  predictive dialling only with written operator approval.

## 13. Rules of work for the AI
1. Read a module fully before changing it; keep the existing style (plain Node, no framework, single SQLite file)
   unless the product owner agrees to change it.
2. Never invent a CRM endpoint, field or enum; build behind an interface marked PENDING.
3. Every feature must work in **Simulator** mode (for tests and training) and on **Asterisk**.
4. Write tests for rules (dialling safety, routing, assignment, KPI formulas, cause mapping) before wiring the UI.
5. Schema changes go through `server/upgrade.js` migrations; never edit a production DB by hand.
6. No secrets or patient data in code, logs, commits or screenshots.
7. Use design tokens: font Inter; primary `#009EF7`, success `#50CD89`, info `#7239EA`, warning `#FFC700`,
   danger `#F1416C`; radius control 8, card 10, large 16 (full set in `.claude/design/design-tokens.json`).
8. Keep out of scope unless asked: SMS/WhatsApp, ActivityWatch tracking, Old-CRM billing, AI transcription.
9. At the end of each phase, update this brief's "Decision log" (section 16) and list what changed.

## 14. Risks
- **SIM blocking** by operators for high-volume automated calls → progressive only, per-SIM limits, approval first.
- **Unknown gateway model** may not support per-port SIP registration → confirm in Phase 1 before coding further.
- **CRM gaps** (create lead, owner update, webhooks) may delay use case C → pending-sync design, chase early.
- **Single server** (T40) is a single point of failure → backups, a spare config, documented restore.
- **Beta Asterisk driver** → Phase 1 proof before any feature work.
- **Code ownership** unclear (UNLICENSED) → written permission.

## 15. Open questions (answer before or during Phase 1)
1. Gateway make, model, firmware and port count — 19 + 2 SIMs, or 64 ports?
2. Is the floor already on AK Dialer Pro with real calls, or still Simulator?
3. Calling window (09:30–19:30?) and days; idle threshold (5 min?); wrap-up limit.
4. Which grade changes count as "lead cleared" and "advanced"; definition of "onboarded" and "high-value".
5. Hierarchy: who reports to whom; is it stored in the CRM?
6. Does the CRM already auto-assign new leads? Should the dialer assign, or only follow CRM owners?
7. Inbound routing order: owner first, then top-10, then anyone? Ring time per agent? Max queue wait?
8. Missed-call reassignment: after how many hours / which events, and to whom?
9. Can QA listen live? Are agents told when they are monitored?
10. AWS account and bucket; recording retention period.
11. Will the CRM team build: create lead, lead sources, owner update, new-lead webhook, prod URL?
12. Login: CRM credentials per agent (recommended) or one service account?
13. Company permission to modify and own the AK Dialer Pro code.

## 16. Decision log
- 2026-12-18 — PC dialer built on a fork of AK Dialer Pro 1.8.6; CRM stays master.
- 2026-12-24 — Product owner confirmed the platform: **computer software for Windows PCs**, built with PC methodologies.
- 2026-12-18 — Progressive is the default automatic mode; predictive only with operator approval.
- 2026-12-18 — Recordings go to AWS S3 (ap-south-1) and are deleted locally after a verified upload.
- 2026-12-18 — Product owner confirmed: **19 national + 2 international SIMs**; roles Agent → Manager (= Team Leader) →
  Supervisor → Admin, plus QA; **extend 1.8.6** (no rewrite); agents use **browser + MicroSIP** (WebRTC later);
  login with **CRM email/password** (option 1 in 9.3). WhatsApp is out of scope.
- 2026-12-18 — **Phase 0 done** (branch `phase-0-cleanup`):
  - `server/config.js` loads `.env`; `AKD_TELEPHONY_DRIVER`, `AKD_ARI_*`, `AKD_CRM_API_BASE` override Settings.
    `.env.example` and `.gitignore` added. The `change-me` ARI default is gone, and the server warns at start if the ARI password is empty or `change-me`.
  - No passwords in code or README. First-start accounts share `AKD_INITIAL_PASSWORD`, or a random password written to
    `<data>/initial-password.txt`. Every account has `must_change=1`, and the server refuses all other API calls until it is changed.
    A one-time upgrade flags existing accounts still on the old defaults.
  - Tests: `npm test` runs `node --test`, 42 tests covering dialling safety, the agent state machine, the GSM SIM pool and config/security.
    ESLint 9 runs as `npm run lint` with 0 errors. GitHub Actions CI runs lint and tests on Node 22.
  - Still open from Phase 0: written company permission for the code (Q13). The PDF manuals in `docs/` (not checked) may still show the old default passwords.
- 2026-12-24 — **Module 1 built** (branch `module-1-auth-hierarchy`): `server/auth.js` (CRM and local sign-in, sessions, encrypted CRM
  tokens), `server/scope.js` (`can`, `scopeOf`, `scopeSql`), `server/users.js` (users, moves, import, tree), migration `upg_users_v2`.
  Every route checks a permission and the scope. Not yet tried against the real CRM or on a copy of the live 1.8.6 database.
  - **CRM team to act:** `/auth/login` allows 5 tries a minute per IP, and all dialer sign-ins come from one server IP.
    A shift start will hit that limit, so the dialer server's IP needs a higher one.
