# Feature module plans — index

Development reference for the AK Clinics PC dialer (a fork of AK Dialer Pro 1.8.6, extended, not rewritten).
Each module plan stands alone: a developer can build one module from its file plus the shared rules below.
Background and decisions: `../PC_DIALER_BUILD_BRIEF.md` (the "brief"). Where a plan and the brief disagree,
the later dated decision wins; record the outcome in the brief's §16 decision log.

| # | File | Module | Depends on |
|---|------|--------|------------|
| 1 | `01-authentication-and-hierarchy.md` | Login, logout, sessions, roles, `reports_to` tree, scope rules, user admin, audit | — |
| 2 | `02-calling.md` | Outbound, inbound, call tracing, results, recording → S3, monitor, wrap-up, CRM call-log sync | 1 |
| 3 | `03-live-status.md` | Agent state machine, idle/logged-out rules, live board per scope, timeline | 1, 2 (call states) |
| 4 | `04-performance-reports.md` | KPI definitions, agent card, team roll-ups, campaign dashboard, exports | 1, 2, 3, 5 |
| 5 | `05-leads.md` | Lead intake (CRM push/pull, CSV), dedupe, global dump, assignment engine, Create Lead | 1 |

## Recommended build order
1. **Module 1** first — every other module calls `scopeOf(user)` and the permission helpers it adds.
2. **Module 2** (needs Phase 1 telephony proof on the real gateway, brief §11) and **Module 5** can run in parallel.
3. **Module 3** once Module 2's call states are final (it reuses the same engine states).
4. **Module 4** last — it reads data the other four write.

## Confirmed scope (2026-12-18, product owner)
- GSM gateway: **19 national + 2 international SIMs** (the code still assumes 2 × 32 = 64 ports — fix in Module 2).
- Roles: **Agent → Manager (= Team Leader) → Supervisor → Admin**, plus **QA** as a side role (not in the chain).
- Login with **CRM email + password** (brief §9.3 option 1).
- Flow: CRM leads → agent list → Call → GSM gateway → patient. Progressive is the default auto mode; predictive stays off.
- WhatsApp is **out of scope** (existing WhatsApp code stays but gets no new work; do not break it).

## Shared conventions (all modules)

**Code layout.** Node 22, no framework, `node:sqlite`. New server logic goes in a new file under `server/`
(e.g. `server/auth.js`, `server/scope.js`, `server/assign.js`, `server/recordings.js`, `server/kpi.js`) and is
wired from `server/index.js`. Keep `index.js` routes thin: parse → permission check → call module → respond.
Front end stays plain JS in `public/` (`app.js` views, `NAV` per role).

**Migrations.** Only through `server/upgrade.js`, idempotent, safe on every start. Use the existing `add(table, col)`
helper for new columns. One-off data changes are guarded by a `upg_<name>` setting flag (pattern already used).
Changing a `CHECK` constraint needs a table rebuild (SQLite cannot alter it) — see Module 1 §4.

**API style.** JSON in/out. Success `200 {…}`; errors `{ error: "<message for the user>" }` with
400 validation · 401 not signed in · 403 not allowed / out of scope · 404 not found · 409 state conflict
(e.g. agent not free) · 422 CRM field errors `{ error, fields: {name: [msg]} }` · 429 rate limit.
External API (`/api/ext/*`) uses the CRM envelope `{status, code, message, data}` and `X-Api-Key`.

**Time.** Store epoch milliseconds (UTC). Display and day boundaries in `Asia/Kolkata` (`getSetting('timezone')`).
"Today" = local midnight to now. CRM datetimes are `YYYY-MM-DD HH:MM:SS` local (`engine.localDateTime`).

**Phone numbers.** Store Indian numbers as the last 10 digits (current convention, used by DNC and lookups);
international with country code and `is_intl=1`. Module 5 adds an `e164` column for dedupe. Masking for non-admins
(`mask_numbers` setting) applies to every API response that returns a phone.

**Audit.** `audit(userId, action, detail)` for every security-relevant or manager action. Action names are
kebab-case; each module lists its own.

**Logs.** Never log tokens, passwords, or full phone numbers (last 4 digits only).

**Tests.** `node --test` under `test/`, using `test/helpers.js` (temp data dir, simulator driver). Every module lists
its required tests; CI (`.github/workflows/ci.yml`) must stay green with lint + tests.

**CONFIRM markers.** Items marked **CONFIRM** have a suggested default so work is not blocked. Build with the
default behind a setting; change the setting when the business answers.

## Glossary

**Roles** — `agent`, `manager` (today: `role='agent' AND is_tl=1`), `supervisor`, `admin`, `qa`.
**Scope** — the set of user ids a user may see or act on: themselves + everyone below them in the `reports_to`
tree; admin = all; QA = all agents' calls, read-only, no admin screens.

**Agent states** (engine `S`): `OFF` logged out · `IDLE` available/ready · `RING` a call or preview is offered ·
`TALK` on call · `HOLD` · `ACW` after-call work (wrap-up) · `BREAK` with a reason. Display-only derived state:
**Idle** (= `IDLE` with no activity for `idle_threshold_min`), see Module 3.

**Call results** (Module 2 §6): `connected`, `no_answer`, `busy`, `rejected`, `invalid_number`, `network_failure`,
`dropped`, `abandoned`, `machine`, `cancelled`, `missed` (inbound, per agent ring), `transferred`, `interrupted`
(server restart during talk). CRM sees `connection_status = connected | not_connected`.

**Lead statuses (dialer-side)**: `new`, `retry`, `callback`, `dialing`, `preview`, `closed`, `invalid`, `dnc`,
`max_attempts`, `inbound`. Lead **grade** = CRM `lead_status_id`.

**Global dump** — leads with no owner (`assigned_user_id IS NULL`). **Agent dump** — leads owned by one agent.

## Open questions that affect several modules (brief §15)
Q3 calling window/idle threshold · Q4 "lead cleared"/"advanced" definitions · Q5 hierarchy source of truth ·
Q6 who assigns leads · Q7–Q8 inbound routing and missed-call reassignment · Q9 QA live listen / agent notice ·
Q10 S3 bucket and retention · Q11 CRM endpoints (G-03, G-07, owner update, webhook) · Q12 confirmed: CRM login.
