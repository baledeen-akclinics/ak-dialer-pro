# Module 3 — Live status

The real-time picture of the floor: each agent's state (Available, Ringing, On call, On hold, Wrap-up, Break,
Idle, Logged out) with time in state, the live board for each role's scope, the per-agent day timeline, floor
alerts, and an external status feed for the CRM.

Depends on **Module 1** (scope) and on **Module 2's** call states (it reads `engine.calls`). It does not dial.

---

## 1. Goal and scope
**In scope:** the agent state machine (engine), presence (browser online / offline), the derived **Idle** state,
live board UI for manager / supervisor / admin (and the agent's own status bar), timeline, live alerts, live
counters (calls today, talk today), `/api/ext/agents`.
**Out of scope:** historical KPIs and period reports (Module 4) — this module shows *today, now*.
PC activity tracking (ActivityWatch, `server/activity.js`) stays as is and feeds the Idle rule optionally.

## 2. User stories
- **Agent:** My status bar shows my state and a timer. I click Ready / Break (with a reason) / Log out. I'm warned
  before my break overruns.
- **Manager:** I see one card per agent in my team: state, time in state, patient name and direction when on a
  call, calls today, talk time today, campaign. Red flags for long idle, long wrap-up, break overrun, unapproved
  break. I click a card to see the agent's timeline and live call controls (listen/whisper/barge, force ready,
  force break, log out, send a note).
- **Supervisor:** Same for all managers' teams under me, with a team filter and a per-team summary strip.
- **Admin:** Whole floor + SIM/line usage + queue.
- **CRM:** can show each agent's live status in its own UI through an API.

## 3. What exists today and what changes

| Area | Today | Change |
|---|---|---|
| States | `engine.js` `S = OFF, IDLE, RING, TALK, HOLD, ACW, BREAK`; `setState()` closes/opens `agent_events` rows; `a.since`, `a.reason` | Keep. Add derived **Idle** (display) and `offline` presence flag (§5) |
| Presence | SSE connect → `a.online++`; close → `online--`; at 0 a 120 s timer → `engine.autoLogout(a)` | Add SSE heartbeat (server comment every 15 s; client watchdog); lower logout to **60 s** per brief (setting) |
| Breaks | `breaks` setting JSON {reason: minutes}; `pause()` / `ready()`; `pauseAfterCall` | Keep. Add break **approval** flag per reason (0 min = unapproved, existing convention) and overrun warning to the agent |
| Snapshot | `engine.snapshot()` every 1 s via SSE to all clients; `snapshotFor(u)` filters for agents/TLs | Filter by `scopeOf(u)`; send only changed agents (delta) when the floor is large; add per-agent today counters |
| Alerts | `engine.alertsTick()` idle/acw/break/gap/non-work + campaign abandon; `engine.alerts` list in memory | Scope alerts by user; persist acknowledged alerts; configurable thresholds per team (later) |
| Board UI | `public/app.js` `wall` view (Live Wallboard), `userwise` view, agent drawer (`renderAgentDrawer`), `ST` colours | Rebuild the wall as "Live Board" with filters, team strip, cards, and Idle state (§7) |
| Timeline | `GET /api/timeline?userId&from&to` (TL check by team) | Scope via Module 1; add call markers |

## 4. State model

### 4.1 Engine states (unchanged values, documented rules)
| From → To | Trigger | Notes |
|---|---|---|
| OFF → IDLE | agent "Go Ready" (`/api/agent/login`) | needs an open panel (SSE) |
| IDLE → RING | preview offered, outbound agent-first leg ringing, inbound offered | `reason` = preview / dialing / inbound |
| RING → TALK | patient answered / agent answered inbound | |
| RING → IDLE | preview skipped, call failed (after short auto-wrap), inbound missed/declined | |
| TALK ↔ HOLD | hold toggle | |
| TALK/HOLD → ACW | call ended | |
| ACW → IDLE | wrap-up saved, or auto-close after `wrapup_sec` | if `pauseAfterCall` set → BREAK |
| IDLE → BREAK | agent picks a reason; manager force-break | |
| BREAK → IDLE | agent "Ready"; manager force-ready | |
| any (no call) → OFF | logout, auto-logout (browser gone), session expiry, manager force logout | refused with an active call |
Every transition writes one `agent_events` row (exists). Add `by_user_id` column (who forced it; NULL = self/system).

### 4.2 Display states (what the board shows)
`display = f(engine state, presence, activity)`:
| Display | Rule | Colour token |
|---|---|---|
| **Available** | `IDLE`, online, last activity < `idle_threshold_min` | `--s-idle` (success) |
| **Idle** | `IDLE`, online, **no call and no panel activity** for ≥ `idle_threshold_min` (default 5 — **CONFIRM** Q3) | warning |
| **Ringing** | `RING` (sub-label: Preview / Dialing patient / Incoming) | `--s-ring` |
| **On call** | `TALK` + timer + patient name (masked rules apply) + direction arrow | primary |
| **On hold** | `HOLD` + hold timer | `--s-hold` |
| **Wrap-up** | `ACW` + timer (red after `acw_alert`) | `--s-acw` |
| **Break** | `BREAK` + reason + timer vs allowed minutes; "Unapproved" tag if allowed = 0 | info |
| **Offline** | engine not OFF but `online = 0` (browser closed / network lost) — counts down to auto-logout | gray, striped |
| **Logged out** | `OFF` | gray |

**Panel activity** = any API call or a client `activity` ping (mouse/keyboard within the panel, sent at most every
30 s while there is input; the preview hold code already detects presence — reuse `pvPresence`). Store
`a.lastActivity` in memory; no DB writes for pings. Optionally treat ActivityWatch `afk` as inactivity (setting
`idle_uses_pc_activity=0`).

Store Idle as an `agent_events` segment? **Yes** — write a sub-segment with `state='IDLE'`, `reason='idle'` when
Available turns into Idle, so Module 4 can report idle time separately from available-waiting time. Implement in
`alertsTick()` (runs every second): when the rule first becomes true, call `setState(a, S.IDLE, 'idle')`; first
activity → `setState(a, S.IDLE, null)`.

### 4.3 Presence and heartbeat
- Server sends `: ping\n\n` every 15 s on each SSE stream (keeps proxies from closing it).
- Client: `EventSource` reconnects (retry 3 s — exists). If no message for 10 s the panel shows "Reconnecting…".
- On disconnect with `online=0`: mark **Offline** immediately; after `offline_logout_sec` (default **60**, today
  120 hard-coded in `index.js stream()`) → `engine.autoLogout(a)` (closes an open wrap-up as CRM-missing, sets OFF),
  audit `auto-logout`. A call in TALK is **not** ended by this — the softphone audio is independent; the agent is
  logged out after the call ends if still offline.
- Multiple tabs: `online` is a counter (exists). Module 1's single-session rule limits it to one browser.

## 5. Data model
- `agent_events`: add `by_user_id INTEGER` (who caused the change if not the agent). Index exists `(user_id,start)`;
  add `ix_ev_start(start)` for floor-wide queries.
- `alerts` (new, persisted so managers can acknowledge and Module 4 can count):
```sql
CREATE TABLE alerts(id INTEGER PRIMARY KEY, key TEXT UNIQUE, user_id INTEGER, team_manager_id INTEGER,
  severity TEXT CHECK(severity IN ('info','warn','crit')), kind TEXT, message TEXT,
  ts INTEGER, ack_by INTEGER, ack_at INTEGER);
CREATE INDEX ix_alerts_ts ON alerts(ts);
```
  `kind`: `idle_long`, `acw_long`, `break_overrun`, `break_unapproved`, `no_call_gap`, `nonwork_screen`,
  `tracker_missing`, `offline`, `abandon_rate`, `sim_blocked`, `recording_backlog`, `crm_sync_failed`.
  The in-memory `engine.alerts` stays as the live cache (last 300); write-through to the table.
- Settings: `idle_threshold_min` (5), `offline_logout_sec` (60), existing `idle_alert` (90 s — rename meaning to
  "Available too long without a call"), `acw_alert` (120), `gap_alert` (180), `break_overrun_grace` (60),
  `board_delta_threshold` (40 agents).

## 6. Server logic
- **Today counters** per agent kept in memory and reset at local midnight: `callsToday`, `connectedToday`,
  `talkSecToday`, `breakSecToday`, `loginAt` (first login today). Updated on `endTalk`/`finishUnconnected`/
  `setState`. On server start, rebuild from `calls` and `agent_events` for today (one query each).
- **Snapshot per user** (`snapshotFor`): filter agents and calls by `scopeOf(u)`; QA gets no live board.
  Agents get only their own `me` block (+ team list if manager — managers now have their own role).
- **Delta mode**: keep the last sent snapshot per client; if the scope has > `board_delta_threshold` agents, send
  `{type:'delta', agents:[changed…], removed:[ids]}` and a full snapshot every 30 s. Clients merge by id.
- **Alerts**: `alertsTick` computes as today, plus offline and break warnings; each alert carries
  `team_manager_id` so it is delivered only to the right scope. Warn the **agent** too (toast) for break overrun
  at −2 min and at 0.
- **Manager controls** (exist in `/api/sup/*`): ready, pause, logout, note — now checked with
  `can(u,'live.control')` + `inScope`; each sets `by_user_id` on the event and audits `force-ready|force-pause|
  force-logout|note`.

## 7. API
| Method path | Who | Response |
|---|---|---|
| `GET /api/stream` (SSE) | any | role-shaped snapshot (exists) + deltas + `alerts` for scope |
| `GET /api/live/board?team=&campaign=&state=` | `live.view` | one-off JSON of the same data (for tests/export) |
| `GET /api/live/summary` | `live.view` | counts per display state, per team; queue size; lines in use / cap; SIMs free |
| `GET /api/timeline?userId&from&to` | `reports.view` + scope | segments + call markers `{start,end,result,dir}` |
| `POST /api/agent/activity-ping` | agent/manager | `{}` — updates `lastActivity` (no DB write) |
| `POST /api/agent/login` · `/ready` · `/pause {reason}` · `/logout` | `call.make` | exist |
| `POST /api/sup/ready|pause|logout|note {userId, …}` | `live.control` + scope | exist, re-guarded |
| `GET /api/alerts?from&to&ack=` · `POST /api/alerts/:id/ack` | `live.view` + scope | |
| `GET /api/ext/agents` | API key | `[{crm_user_id, name, state, display_state, since, on_call:{direction, crm_lead_id}|null}]` |

## 8. UI
- **Agent status bar** (existing `#pState`): state chip + timer, Ready / Break ▾ (reasons with allowed minutes) /
  Log out; break countdown; "Reconnecting…" banner; manager notes (exist).
- **Live Board** (replaces `wall`; nav item "Live Board" for manager, supervisor, admin):
  - Top strip: counts per display state (click = filter), queue waiting, longest wait, lines in use / cap, SIMs
    free, abandon % per active campaign.
  - Filters: team (supervisor/admin), campaign, display state, search by name. Sort: state, time in state, name.
  - Card per agent: name, team, state chip with colour, timer, sub-line (patient name + ⬆/⬇ direction on call;
    break reason; campaign), today counters (calls · connected · talk h:mm), alert icon.
  - Grid/list toggle; list view = table (for 60+ agents).
  - Card click → drawer (existing `renderAgentDrawer`): today's timeline bar (existing `timeline()` helper), last
    10 calls with trace links (Module 2), live call controls (Listen / Whisper / Barge / Leave), Force Ready /
    Break / Logout, Send note.
  - Alerts panel (right): newest first, severity colour, Ack button.
  - Team view for supervisor: one row per manager with team counts.
- Legend uses the `ST` map in `app.js` extended with `IDLE_LONG` (Idle) and `OFFLINE`.
- Empty state: "No agents in your team are signed in". Error: SSE lost banner.
- Accessibility: colour plus text label on every chip (never colour only).

## 9. Performance
60–80 agents, 1 s ticks. Snapshot cost must stay < 5 ms: no DB queries inside `snapshot()` except cached ones
(today `snapshotFor` queries the lead and notes per agent client — keep those for the agent's own block only).
Delta mode above 40 agents. Measure with the simulator bots (`sim_bots=1`) at 80 agents.

## 10. Tests (`test/agent-state.test.js` extend, `test/live.test.js` new)
- Every transition in §4.1, including refused logout during a call and `pauseAfterCall`.
- Idle rule: IDLE + no activity for threshold → `agent_events` gets an `idle` segment; activity ends it.
- Presence: SSE close → Offline → after `offline_logout_sec` → OFF; reconnect before → no logout; TALK is never
  cut.
- Today counters rebuild after a restart equal the live counters.
- Scope: manager's stream contains only their team; QA gets 403 on the board.
- Alerts are delivered only to the right manager; ack persists.
- `/api/ext/agents` requires the key and returns the documented shape.

## 11. Manual test
Simulator with 60 bots + 2 real browsers: verify each display state appears with the right colour and timer;
close an agent's browser → Offline then Logged out at 60 s; idle 5 min → Idle; force break from the manager's
drawer → agent sees it; manager in team A cannot see team B.

## 12. Definition of done
Board shows the correct state for every agent within 2 s of the change; logged-out within ~60 s of a closed
browser; each role sees exactly its scope; idle and break time appear as separate segments for Module 4.

## 13. Open questions
Q3 idle threshold (default 5 min) · **CONFIRM** offline-to-logout time (brief says ~60 s; code has 120 s) ·
**CONFIRM** which break reasons are "approved" and their minutes (today's defaults in `db.js` `breaks`) ·
Should managers be able to set thresholds per team? (default: no, global settings) · G-13 live status inside the
CRM (optional; `/api/ext/agents` covers it).

## 14. Progress
**2026-12-24: built with Module 2, checked on the simulator only.**
- **Built:** Idle and Offline, 60 s sign-out, today's numbers (read from the records, cached 5 s), stored alerts with "Seen", who forced a state change (`by_user_id`), break warnings, lost-connection banner, Live Board (`public/live-board.js`), `/api/live/board|summary`, `/api/alerts`, `/api/ext/agents` (off without a key).
- **Different from the plan:** alerts carry the agent, and the viewer's scope decides who sees them, so `team_manager_id` is not stored.
- **Not built:** delta updates for large floors, grid/list switch, call markers on the time line, last 10 calls in the side panel, one-row-per-manager view, thresholds per team.
