# Module 5 — Leads

How leads get into the dialer, how duplicates are stopped, the **global dump** (unowned leads), the
**assignment engine** that moves leads into agents' dumps, manual reassignment, lead detail and history, and
**Create Lead** for an unknown inbound caller. The CRM stays the master of lead data; the dialer keeps a working
copy for dialling.

Depends on **Module 1** (scope, CRM tokens). Feeds **Module 2** (what to dial) and **Module 4** (leads KPIs).

---

## 1. Goal and scope
**In scope:** intake (CRM push, CRM pull, morning follow-up import, CSV upload, manual/inbound creation),
normalisation and dedupe, local lead model and history, global dump, rule-based assignment, manual and bulk
reassignment, the agent's "My Data" list, Create Lead with pending CRM sync, write-back of owner changes.
**Out of scope:** editing CRM lead fields other than what a call log changes (grade, follow-up, procedure — via
Module 2's call-log); WhatsApp/SMS (out of scope); never call `POST /campaign-leads` (website only, needs the
site secret).

## 2. User stories
- **Agent:** "My Data" lists my leads: Due now, My callbacks, All open, Closed, with filters (grade, procedure,
  source, city) and search. I open a lead to see its details and full call history, then Call.
- **Agent (inbound, unknown caller):** after the call I fill **Create Lead** (name, gender, city, treatment,
  source, notes) and the call log is saved against the new lead.
- **Manager:** I see my team's leads and the global dump; I move one or many leads between agents or back to the
  dump; I see how many fresh leads each agent got today.
- **Supervisor/Admin:** I set the assignment rules per campaign / lead source (who is eligible, caps, priority
  tiers) and see the global dump size by source.
- **Admin:** I upload a CSV, see a preview with errors and duplicates, then import.
- **CRM:** pushes each new lead to the dialer the moment it is created.

## 3. What exists today and what changes
| Area | Today | Change |
|---|---|---|
| `leads` table | `db.js`: `campaign_id, crm_lead_id, name, phone(10 digits), city, procedure, source, grade, assigned_user_id, status, attempts, next_attempt_at, last_result, last_comment, followup_at, priority, callback_user_id, is_intl` — **one row per campaign**, so a CRM lead can exist in several campaigns | One row per person (unique `e164`); campaign membership becomes a separate table (§4.2) — **or** (lower-risk option) keep rows per campaign but enforce one *open* row per phone. **Recommended: option B (lower risk)**, see §4.1 |
| CRM import | `crm.importFollowups()` — direct MySQL query of the CRM's `leads` for a date; `upgrade.autoImport` at `crm_auto_import_time` 09:45 into "Daily Dump" | Use `GET /leads/today-calling/dump-1` (paged) with each agent's token or a service account; no MySQL |
| CSV | `POST /api/campaigns/:id/leads {csv, assign}` → `importLeads` (round robin) | Preview step, dedupe report, column mapping, assignment by rules |
| Redistribute | `POST /api/campaigns/:id/redistribute`, `/recycle` | Generalise into `POST /api/leads/assign` (single / bulk / to dump) with audit + CRM write-back |
| Browse | `GET /api/leads` (admin/supervisor) | Scoped for managers; agents via `/api/agent/leads` (exists: My Data) |
| Inbound unknown | `engine.onInbound` creates a local lead "Inbound caller" with `status='inbound'` | Mark `crm_state='unknown_caller'`; Create Lead in wrap-up converts it (§8) |
| Manual dial unknown | `manualDial` creates "New contact" lead | Same treatment as inbound unknown |
| Ownership in dialling | `pickLeads(c, n, preferOwners, strict)`; campaign `ownership` = strict · prefer · pool | Unchanged; assignment sets `assigned_user_id` that these rules read |

## 4. Data model

### 4.1 Decision: keep per-campaign rows, one open row per person (option B)
Changing every `leads` query in the engine to a person + membership model is a large refactor. Instead:
- Add `e164 TEXT` and enforce **one open row per phone across all campaigns**:
  `CREATE UNIQUE INDEX ux_leads_open_phone ON leads(e164) WHERE status IN ('new','retry','callback','dialing','preview','inbound');`
- A lead moving to another campaign = update `campaign_id` on the open row (not a new row). Closed rows stay as
  history.
- Option A (person table) can come later if the CRM becomes the only source; note it in the decision log.

### 4.2 `leads` — new columns (`add()`)
```
e164 TEXT                -- '+919812345678'; intl as '+9715…'
crm_state TEXT DEFAULT 'linked'  -- linked | pending_create | create_failed | unknown_caller | local_only
crm_owner_id INTEGER     -- CRM lead_owner_id as last seen
crm_synced_at INTEGER
gender TEXT, email TEXT, notes TEXT
procedure_category_id INTEGER, lead_source_id INTEGER, lead_status_color TEXT
assigned_at INTEGER, assigned_by INTEGER, assign_reason TEXT  -- rule | manual | returning | crm | import
created_by INTEGER, updated_at INTEGER
```
Indexes: `ix_leads_crm(crm_lead_id)`, `ix_leads_dump(assigned_user_id, status, campaign_id)` (covers the global dump
query `assigned_user_id IS NULL`), `ix_leads_followup(assigned_user_id, followup_at)`.
Migration: fill `e164` from `phone` (`'+91' || substr(phone,-10)` for 10-digit, `'+' || phone` for intl). If two open
rows share a number, keep the newest open, set others `status='merged'` and log to `lead_history`.

### 4.3 `lead_history` (new) — every change that matters for reports and audits
```sql
CREATE TABLE lead_history(id INTEGER PRIMARY KEY, lead_id INTEGER, ts INTEGER, user_id INTEGER,
  kind TEXT,          -- created | imported | assigned | unassigned | grade | status | followup | merged | crm_created | crm_sync_error
  old_value TEXT, new_value TEXT, call_id TEXT, detail TEXT);
CREATE INDEX ix_lh_lead ON lead_history(lead_id, ts);
CREATE INDEX ix_lh_kind ON lead_history(kind, ts);
```
`engine.dispose()` writes `grade`/`status`/`followup` rows (Module 4 "leads cleared/advanced" reads them).

### 4.4 Assignment configuration
```sql
CREATE TABLE assign_rules(id INTEGER PRIMARY KEY, campaign_id INTEGER, lead_source TEXT,  -- NULL = any source
  enabled INTEGER DEFAULT 1, returning_to_owner INTEGER DEFAULT 1, require_logged_in_today INTEGER DEFAULT 1,
  daily_cap INTEGER DEFAULT 40, order_by TEXT DEFAULT 'tier,seniority,fewest_open',
  updated_by INTEGER, updated_at INTEGER);
CREATE TABLE agent_assign(user_id INTEGER PRIMARY KEY, tier INTEGER DEFAULT 2,   -- 1 = gets fresh leads first
  seniority_date TEXT, paused INTEGER DEFAULT 0, daily_cap_override INTEGER);
```

### 4.5 Settings
| key | default | note |
|---|---|---|
| `lead_intake_mode` | `pull` | `push` (CRM webhook) · `pull` · `both` |
| `crm_pull_every_min` | `3` | pull interval |
| `assignment_owner` | `dialer` | `dialer` assigns · `crm` (dialer only follows CRM owners) — **CONFIRM** Q6 |
| `default_country` | `IN` | for normalisation |
| `crm_auto_import_time` | `09:45` | exists |
| `ext_api_key_hash` | – | for `/api/ext/*` (scrypt hash, rotatable) |

## 5. Intake

### 5.1 Normalisation (`server/phone.js`)
`normalize(raw, country='IN') → { e164, last10, isIntl, valid }`: strip spaces/dashes/brackets; `+91`/`0091`/`91`
+10 digits/`0`+10 digits → Indian; Indian mobiles must start 6–9; other `+cc` → intl (`GET /countries` gives
dial codes and lengths; cache 24 h). Invalid → reject the row (CSV) or store with `status='invalid'` (API). One test
table of 30+ inputs.

### 5.2 Upsert (`server/leads.js` → `upsertLead(input, source)`)
1. Normalise. DNC → store but `status='dnc'`.
2. Match: by `crm_lead_id` if given, else by open row on `e164`.
3. Found → update CRM-mastered fields (name, city, procedure, source, grade, follow-up, crm_owner) when the input
   is from the CRM; never overwrite a lead that is `dialing`/`preview` (queue the update for after the call).
4. Not found → insert with `assigned_user_id` from the CRM owner (if `assignment_owner=crm` or the owner maps to a
   dialer user) else NULL (→ global dump) and then run the assignment engine (§6).
5. `lead_history(created|imported)`.

### 5.3 Sources
1. **CRM push (preferred, PENDING webhook):** `POST /api/ext/leads` with `X-Api-Key`
   `{crm_lead_id, name, phone, source, procedure, owner_crm_user_id?, grade?, followup_date?}` → idempotent on
   `crm_lead_id` → `{status:true, data:{lead_id, assigned_user_id}}`. Rate limit 20/s.
2. **CRM pull (PENDING "since" query):** every `crm_pull_every_min`, `GET /leads/today-calling/dump-1?created_at_from=<last>&per_page=100`
   paging through; remember the max `created_at` seen. Until a proper "since" exists, use `created_at_from` = today
   and dedupe.
3. **Morning follow-ups:** at `crm_auto_import_time`, for each agent with a `crm_user_id`: `GET
   /leads/today-calling/dump-1?lead_owner_id=<id>&followup_date_from=<today>&followup_date_to=<today>` → upsert into
   the "Daily Dump" campaign, owner = that agent. Replace `crm.importFollowups` (MySQL).
4. **CSV upload (admin, supervisor):** two steps — `POST /api/leads/import/preview {csv, campaignId}` returns rows with
   `ok | duplicate(open lead id, owner) | invalid(reason) | dnc`; `POST /api/leads/import/commit {token, assign:
   'rules'|'dump'|'round_robin'|userId}`. Columns: `name, phone, city, procedure, source, grade, owner_email,
   followup, crm_lead_id`. Max 20 000 rows; one transaction per 1 000 rows.
5. **Inbound / manual unknown numbers:** created by the engine (exists); `crm_state='unknown_caller'`,
   `assigned_user_id` = the agent who took the call.

All intake runs `upsertLead` → one code path, one dedupe rule.

## 6. Global dump and assignment engine (`server/assign.js`)

### 6.1 Global dump
`leads WHERE assigned_user_id IS NULL AND status IN ('new','retry')` (+ open unassigned callbacks from Module 2).
Pool campaigns dial straight from it (`ownership='pool'`); strict/prefer campaigns need an owner.

### 6.2 Rules (run on every new unowned lead, and every 5 min for anything still in the dump)
If `assignment_owner='crm'` → do nothing except follow CRM owner changes (pull updates `assigned_user_id`).
Else, for the lead's campaign + source rule:
1. **Returning patient:** the phone had a closed lead with an owner who is still active and in the campaign →
   that owner (`assign_reason='returning'`).
2. **Eligible agents:** active, `role in (agent, manager)`, member of the campaign, not `paused` in
   `agent_assign`, logged in today (if `require_logged_in_today`), fresh leads assigned today < cap.
3. **Order:** `tier` ASC → `seniority_date` ASC → fewest open leads → round-robin pointer (stored per rule) as the
   final tie-break.
4. None eligible → stays in the dump; manager alert "N leads waiting, no eligible agent" (Module 3 alerts).
Run in one transaction with `UPDATE … WHERE id=? AND assigned_user_id IS NULL` (no double assignment).
`lead_history(assigned)` with the reason.

### 6.3 Manual (re)assignment
`POST /api/leads/assign {leadIds:[…], toUserId | toDump:true, reason}` — permission `leads.assign`, every lead and
the target user in the caller's scope; leads in `dialing/preview` are skipped with a message. Bulk up to 5 000.
Also: "Move all open leads of agent X" (leaving / long leave) → by rules or to one agent.
Audit `leads-assign` with counts; `lead_history` per lead.

### 6.4 Write-back to the CRM
Owner change → `crm_owner_outbox` (same pattern as the call-log outbox) → CRM owner-update endpoint
(**PENDING**, none in Swagger). Until it exists: `state='blocked'` and a daily CSV export "owner changes to apply in
the CRM" for the admin. If the CRM assigns owners itself (Q6), the dialer must not reassign — `assignment_owner=crm`.

## 7. Lead detail and My Data
- `GET /api/leads/:id` (scope: own for agents; scope for managers) → lead + `lead_history` + local calls + CRM call
  logs (`GET /leads/lookup/{lead}/call-logs`, cached 10 min) merged by time.
- My Data (`/api/agent/leads`, exists): tabs Due now (`followup_at <= now` or `next_attempt_at <= now`), My callbacks
  (Module 2 callbacks + `callback_user_id`), All open, Closed (last 30 days); filters and search (name, last 4
  digits); counts per tab.
- Manager "Team Leads": same list for any agent in scope + the global dump tab, with checkboxes for bulk assign.
- Phone shown masked per `mask_numbers`; Call button uses the lead id, never the shown number.

## 8. Create Lead (unknown inbound or manual caller)
- Wrap-up form (Module 2 §11) shows a **Create Lead** block when the call's lead has `crm_state='unknown_caller'`:
  phone (pre-filled, read-only, normalised), name (required), gender, city, treatment (`GET /procedure-categories`),
  lead source (default = inbound campaign's source; list from `GET /lead-sources` — PENDING G-07, until then a local
  list in settings `lead_sources_local`), notes.
- Save → update the local lead (`crm_state='pending_create'`), then the call-log outbox row for this call is
  `blocked` until the lead exists in the CRM.
- Worker: when the CRM `POST /leads` exists (G-07), create it with the agent's token → store `crm_lead_id`,
  `crm_state='linked'` → unblock the call-log outbox row. 422 → `create_failed` with field errors on the admin
  "Pending CRM sync" list. Duplicate in the CRM (409 or lookup hit) → link to the existing CRM lead instead.
- Before creating: `GET /leads/lookup?phone=` — if the CRM already knows the number, link, don't create.
- "Pending CRM sync" list (admin/supervisor): leads with `pending_create|create_failed`, age, agent, retry/fix.

## 9. API summary
| Method path | Who |
|---|---|
| `GET /api/agent/leads?tab=&q=&grade=&procedure=&source=` | agent/manager (own) |
| `GET /api/leads?ownerId=&dump=1&campaignId=&status=&q=&page=` | `leads.view` + scope |
| `GET /api/leads/:id` | scope |
| `POST /api/leads/assign` | `leads.assign` + scope |
| `POST /api/leads/import/preview` · `/import/commit` | supervisor, admin |
| `GET/POST /api/assign/rules` · `GET/POST /api/assign/agents` | supervisor, admin |
| `POST /api/assign/run {campaignId}` | supervisor, admin (manual trigger) |
| `GET /api/leads/pending-crm` · `POST /api/leads/:id/crm-retry` | supervisor, admin |
| `POST /api/agent/create-lead {callId, name, gender, city, procedureCategoryId, leadSource, notes}` | `call.make` (own call) |
| `POST /api/ext/leads` | API key |
| `POST /api/admin/ext-key/rotate` | admin — shows the new key once |
Existing `/api/campaigns/:id/leads|redistribute|recycle` stay, re-implemented on `upsertLead`/`assign`.

## 10. Tests (`test/leads.test.js`, `test/phone.test.js`, `test/assign.test.js`)
- Phone normalisation table (Indian formats, intl, invalid, landline).
- Upsert: same `crm_lead_id` twice → one row; same phone from CSV and CRM → one open row; update skipped while
  dialing, applied after.
- Unique open index: second open row for a phone is impossible.
- Migration merges duplicate open rows and keeps the newest.
- Assignment: returning owner; tier → seniority → fewest open; cap respected; not logged in today skipped;
  no eligible → stays in dump; two parallel runs never double-assign.
- Manual assign: out-of-scope target or lead → 403; dialing leads skipped.
- Create Lead: blocks call-log until linked; lookup hit links instead of creating; 422 → create_failed.
- `/api/ext/leads`: key required; idempotent; returns the envelope.

## 11. Manual test
CSV of 200 rows with 20 duplicates and 10 bad numbers → preview shows them; commit by rules across 5 agents with
tiers; agent sees their new leads in My Data; manager moves 10 to another agent and 5 to the dump; unknown inbound
call → Create Lead → appears in Pending CRM sync (until G-07).

## 12. Definition of done
All intake paths go through `upsertLead`; no duplicate open leads for a phone; assignment rules configurable and
tested; managers reassign within scope with audit; Create Lead works locally and syncs automatically once G-07 lands;
no MySQL access to the CRM left for leads.

## 13. Open questions
Q6 (does the CRM auto-assign? if yes, `assignment_owner=crm`) · Q11 (CRM: create lead G-07, lead sources,
owner update endpoint, new-lead webhook or "since" query, prod URL) · **CONFIRM** assignment rules (tiers, caps,
logged-in-today requirement) · **CONFIRM** whether a returning patient goes back to the old owner even in another
team · G-03 unmasked phone numbers for the service account.
