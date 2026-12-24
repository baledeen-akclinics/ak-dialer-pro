# Module 4 — Performance reports

Exact KPI definitions and the screens built on them: the **agent performance card**, team and hierarchy
roll-ups, comparison tables, the **campaign dashboard**, inbound / missed-call reports, and the existing reports
scoped by hierarchy, all with CSV export.

Depends on **Module 1** (scope), **Module 2** (call results, callbacks), **Module 3** (state segments incl. Idle),
**Module 5** (lead grades, assignments). Build last.

---

## 1. Goal and scope
**In scope:** KPI engine (`server/kpi.js`), period selection, per-agent / per-team / per-campaign / per-source
figures, drill-down from a number to the calls behind it, CSV export, caching, a daily snapshot table for speed.
**Out of scope:** live "now" board (Module 3); CRM-side reports (G-20); QA form design (exists, unchanged).

## 2. User stories
- **Agent:** "My performance" shows my numbers for Today / This week / This month, compared with my team average.
- **Manager:** I compare all agents in my team in one table, sort by any KPI, and click a number to see the calls.
- **Supervisor:** I see each manager's team as a row (roll-up), then drill into a team.
- **Admin:** Whole floor, plus the campaign dashboard and SIM usage.
- **Anyone with export rights:** download exactly what's on screen as CSV.

## 3. What exists today and what changes
| Area | Today (`server/reports.js`) | Change |
|---|---|---|
| Agent metrics | `agentMetrics(u, from, to)`: login/idle/ring/talk/hold/acw/break (approved/unapproved)/non-work from `agent_events`; handled, outConn, inAns, attempts, missed, crmDone, appts (status 6), tokens (status 10), QA avg; occ, prodPct, ATT, AHT, perHour | Move to `server/kpi.js` with the definitions in §5; keep `agentMetrics` as a wrapper so existing views work |
| Reports | `productivity`, `hourly`, `gaps`, `campaigns`, `dispositions`, `qaSummary`, `sims` (gsm), `messages`, `whatsapp`; `cached()` with `report_cache_sec` | Keep all; scope by `scopeSql`; add new ones (§6) |
| Scope | `users(filter)` = all active agents (+team filter); TL team filter in `index.js` | `users(filter, viewer)` → only ids in `scopeOf(viewer)`; managers count as agents when they take calls |
| Conversions | `crm.conversion()` reads the CRM MySQL directly | Switch to CRM API when available (G-20); until then keep read-only DB access behind `crm_mode` |
| Range | `range(q)` → `{from,to}` (today default) | Add `period=today|yesterday|week|month|custom` with IST boundaries; week starts Monday |
| CSV | client-side `csvBtn` per table (`toCSV` server helper exists) | Server CSV endpoint for large exports; same column names as screen |

## 4. Data sources
- `calls` (one row per call; plus `-M` missed rows and `-T` transfer rows from Module 2).
- `agent_events` (state segments, incl. `IDLE` with `reason='idle'` from Module 3, `BREAK` with reason).
- `callbacks` (Module 2), `leads` + `lead_history` (Module 5, grade changes and assignments), `qa_reviews`.
- CRM for appointments / walk-ins / conversions (see §5.6).

## 5. KPI definitions (the contract — copy these into `server/kpi.js` comments)
All counts are for calls with `start` in `[from, to)` and `user_id` in scope, unless stated.
`attempted` excludes system rows (`-M`, `-T`) and `cancelled` calls where the agent leg failed.

### 5.1 Calls
| KPI | Formula |
|---|---|
| Total calls | outbound attempted + inbound offered to the agent (distinct call ids) |
| Outbound attempted | `direction='out' AND result<>'cancelled' AND id NOT LIKE '%-T'` |
| Inbound received | inbound calls that reached the agent (answered by them, or `missed` rows for them) |
| Connected | `result='connected' AND talk_sec>0` (outbound + inbound answered) |
| Not connected | outbound attempted − outbound connected |
| **Connect rate %** | outbound connected ÷ outbound attempted × 100 |
| Result breakdown | count per `result` (no_answer, busy, rejected, invalid_number, network_failure, dropped, abandoned, machine) |
| Unique leads called | `COUNT(DISTINCT lead_id)` of outbound attempted |

### 5.2 Talk and handling time
| KPI | Formula |
|---|---|
| Total talk time | Σ `talk_sec` (hold excluded — `endTalk` already subtracts hold) |
| **Average talk time (ATT)** | total talk ÷ connected |
| Total ring / hold / wrap-up | Σ `ring_sec`, Σ `hold_sec`, Σ `acw_sec` |
| AHT | (talk + hold + acw) ÷ connected |
| Longest call | max `talk_sec` |
| Avg wrap-up | Σ acw ÷ calls with `wrap_end` |
| Wrap-up compliance % | calls with a saved form (`status_id` and `comment` not null) ÷ connected calls |

### 5.3 Inbound (per agent and per campaign)
| KPI | Formula |
|---|---|
| Inbound offered (campaign) | inbound calls created for the campaign |
| Answered | inbound with `connect` not null |
| Missed (agent) | `missed` rows for the agent |
| Abandoned (campaign) | `result='abandoned'` inbound |
| Answer rate % | answered ÷ offered × 100 |
| Avg wait | Σ `queue_sec` ÷ answered |
| Avg ring to agent | Σ (answer − offered) from `call_events` ÷ answered |
| Service level % | answered within `sl_sec` (setting, default 20 s) ÷ offered |

### 5.4 Leads (**CONFIRM** Q4 — defaults below, configurable as grade sets in settings)
| KPI | Formula |
|---|---|
| Leads worked | distinct leads with ≥ 1 call by the agent in the period |
| **Leads cleared** | leads that **left the agent's active dump** in the period: grade moved into a *closing set* (`lead_cleared_grades`, default = lost grades 13,14,15,16,17,20 + converted grade 10) **or** lead status → `closed/invalid/dnc` by the agent's action. Counted once per lead per period. |
| Leads advanced | leads whose grade moved to a higher stage per `grade_rank` setting (ordered list of CRM grade ids, default `1,2,3,4,5,8,6,9,10`), from `lead_history` |
| Follow-ups due | leads owned with `followup_at` in the period |
| Follow-ups done | of those, with a connected **or** attempted call on/after the due time and before period end |
| Follow-up compliance % | done ÷ due |
| Fresh leads contacted ≤ 5 min | new leads (Module 5 `assigned_at`) whose first call attempt was within `speed_to_lead_min` (default 5) — **CONFIRM** if wanted |

### 5.5 Callbacks (from `callbacks`)
Completed (closed `reached` in period) · still open (status pending/attempted, owner in scope) · age of the oldest
open (now − first_missed_at) · average time to first attempt.

### 5.6 Business (from the CRM; **CONFIRM** definitions, gap G-10)
Appointments booked (grade 6 set by the agent, local) · walk-ins · onboarded/converted (grade 10 / token received)
· high-value (`expected_patient_budget ≥ high_value_min`, default ₹1,00,000). Local figures come from the agent's
own wrap-ups; CRM-confirmed figures (walk-ins, payments) from `crm.conversion()` today, CRM API later. Show both
with labels "Dialer" and "CRM".

### 5.7 Time (from `agent_events`, clipped to the period — existing `segs()`)
| KPI | Formula |
|---|---|
| Logged-in time | Σ all segments not OFF |
| Available | Σ `IDLE` with `reason` ≠ `idle` |
| Idle | Σ `IDLE` with `reason='idle'` |
| On-call | Σ `RING`+`TALK`+`HOLD` |
| Wrap-up | Σ `ACW` |
| Break approved / unapproved | existing split by allowed minutes per reason |
| **Occupancy %** | (on-call + wrap-up) ÷ (on-call + wrap-up + available + idle) × 100 |
| Utilisation % | (on-call + wrap-up) ÷ logged-in × 100 |
| First login / last logout | min start / max end |
| Calls per logged-in hour | total calls ÷ logged-in hours (only when logged in > 10 min) |

### 5.8 Quality
QA average score, reviews count, fatal count (exists).

### 5.9 Roll-up rules
Team/hierarchy totals **sum counts and seconds**, then recompute ratios from the sums (never average the
agents' percentages). Averages (ATT, AHT) are weighted by their denominator (exists in `total()`).

## 6. Screens and reports

### 6.1 Agent performance card
Period tabs: Today · Yesterday · This week · This month · Custom. Sections as §5.1–5.8, each figure with the
team average beside it and a ▲▼ versus the previous equal period. Every count is a link → drill-down call list
(Module 2 call search with the same filter, opens trace). Agent sees only self; managers+ can open any agent in scope.

### 6.2 Team comparison table
One row per agent in scope (+ total row): calls, connected, connect %, ATT, talk, leads cleared, advanced,
follow-up %, callbacks open, logged-in, idle, break unapproved, occupancy, QA. Sortable, column picker saved per
user (localStorage), CSV.

### 6.3 Hierarchy roll-up
Supervisor/admin: one row per manager (team) with the same columns summed; expand → agents. Admin: one row per
supervisor at the top level.

### 6.4 Campaign / lead-source dashboard
Per campaign and per lead source, live (today) and by range: leads in dump, leads left today, dialled, connected,
connect %, abandon % (predictive/inbound), avg wait (inbound), agents logged in / on call (live, from Module 3),
appointments, conversions, SIM usage (calls per port). Extend existing `reports.campaigns`.

### 6.5 Inbound and missed-call report
Per day/hour and per campaign: offered, answered, missed, abandoned, answer rate, service level, avg wait; open
callbacks by age bucket (< 1 h, 1–4 h, 4–24 h, > 24 h) and owner.

### 6.6 Kept reports (scope-filtered)
Hourly, call-to-call gaps, dispositions/grades, QA scores, SIM-wise, audit (Module 1), CRM sync (Module 2).

## 7. Performance and caching
- Live queries with indexes `calls(user_id,start)`, `calls(campaign_id,start)`, `agent_events(user_id,start)` (exist).
- `report_cache_sec` cache (exists) keyed by report + params + **viewer scope hash**.
- New `kpi_daily` table filled at 00:15 IST for the previous day (and recomputed if late wrap-ups change it,
  up to 3 days back):
```sql
CREATE TABLE kpi_daily(day TEXT, user_id INTEGER, campaign_id INTEGER DEFAULT 0, metrics TEXT /* JSON of §5 counts and seconds */,
  computed_at INTEGER, PRIMARY KEY(day, user_id, campaign_id));
```
  Week/month = today live + `kpi_daily` for past days. Only counts and seconds are stored; ratios are computed at
  read time (so roll-ups stay correct).
- Target: team table for 70 agents × 1 month < 1 s.

## 8. API
| Method path | Who | Notes |
|---|---|---|
| `GET /api/kpi/agent/:id?period=&from=&to=` | self or scope | card data + team average + previous period |
| `GET /api/kpi/team?period=&managerId=&campaignId=` | `reports.view` | rows + total |
| `GET /api/kpi/rollup?period=&level=manager|supervisor` | supervisor, admin | |
| `GET /api/kpi/campaigns?period=` | manager+ | §6.4 |
| `GET /api/kpi/inbound?period=&campaignId=&groupBy=hour|day` | manager+ | §6.5 |
| `GET /api/kpi/drill?metric=&userId=&period=` | scope | call ids + rows for a figure |
| `GET /api/reports/:name?…&format=csv` | `reports.export` for csv | existing reports, scope-filtered |
All responses include `{from, to, tz, generatedAt, definitionsVersion}`.

## 9. UI
- Nav: "My Performance" (agent, manager), "Team Performance" (manager+), "Campaigns" dashboard (manager+),
  "Inbound & Missed" (manager+), "Reports" (existing list).
- Number formatting: durations `h:mm:ss`, percentages one decimal, Indian digit grouping (`en-IN`).
- Each KPI header has a tooltip with its formula (from a shared `KPI_HELP` map, same text as §5).
- Charts (optional, phase 2 of this module): calls by hour, connect % trend by day — follow the dataviz rules of the
  design system; tables first.
- Empty state: "No calls in this period". Loading skeletons. Error toast with retry.

## 10. Tests (`test/kpi.test.js`)
Build a fixture day (simulator-independent) with known calls and segments, and assert each KPI in §5 exactly:
connect rate excludes cancelled/system rows; ATT uses connected only; occupancy formula; idle vs available split;
leads cleared counts a lead once; advanced uses `grade_rank`; follow-up done logic; roll-up recomputes ratios;
scope (manager sees only team rows; totals only over scope); IST boundaries (a call at 23:59 IST belongs to that
day); `kpi_daily` + live today equals a full live computation for the same week.

## 11. Manual check (Phase 4 DoD)
On a test day, hand-count for 2 agents: calls, connected, talk, leads cleared, follow-ups done, break time; numbers
must match the card exactly. Manager/supervisor/admin each see exactly their scope.

## 12. Definition of done
Every KPI in §5 implemented with a test; card, team table, roll-up, campaign dashboard and inbound report live;
CSV matches the screen; hand count matches; month view loads < 1 s for the full floor.

## 13. Open questions
Q4 (lead cleared / advanced / onboarded / high-value definitions — defaults set above) · G-10 enum values · G-20
CRM reports (if the CRM will own business KPIs) · **CONFIRM** service-level target (20 s) and speed-to-lead (5 min)
· Should agents see other agents' names in comparisons? (default: no — agents see only their own figures vs the
team average).
