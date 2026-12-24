# Module 1 — Authentication and hierarchy

Login and logout, sessions, the four-level role chain (Agent → Manager → Supervisor → Admin, plus QA), the
`reports_to` tree, one scope rule used by every module, user administration, and the audit trail.
**Build this first.** Every other module depends on `scopeOf()` and `can()` from here.

---

## 1. Goal and scope

**In scope**
- Sign in with **CRM email + password** (brief §9.3 option 1); the dialer keeps each user's CRM tokens server-side.
- A **local break-glass admin** that works when the CRM is down.
- Sessions (cookie), sign-out, idle session expiry, forced sign-out by an admin, auto-logout of the agent seat
  when the browser is gone (exists; keep).
- Roles `agent`, `manager`, `supervisor`, `admin`, `qa`; the `reports_to` tree; scope and permission helpers.
- User admin screens: create/edit/deactivate, set role and manager, import CSV, view the tree.
- Audit trail screen with filters.

**Out of scope**
- SSO/OAuth other than the CRM's Passport login. 2FA (note as a later improvement).
- Agent calling states (Module 3) — this module only signs the *person* in; "Go Ready" is the agent seat.

## 2. User stories
- **Agent:** I sign in with my CRM email and password and land on my Calling Panel. If my CRM password changes,
  my next sign-in uses the new one. If I close the browser, I'm shown as logged out within ~2 minutes.
- **Manager (TL):** I sign in and see my team's live board, calls, recordings and reports — no one else's.
- **Supervisor:** I see every manager under me and all their agents.
- **Admin:** I see everything, manage users and the hierarchy, and can force anyone to sign out.
- **QA:** I can review calls of all agents but I cannot see admin screens or change users.
- **Admin (CRM down):** I can still sign in with the local admin account to keep the floor running.

## 3. What exists today (1.8.6) and what changes

| Area | Today | Change |
|---|---|---|
| Users table | `server/db.js` `users(role CHECK IN ('admin','supervisor','qa','agent'), team, is_tl, crm_user_id, pass_hash, must_change, active)` | Add `manager` role, `email`, `reports_to`, `auth_source`, `last_login_at`; keep `team`, `is_tl` (derived) |
| Login | `POST /api/login` in `server/index.js` (~line 96): local username + scrypt hash; in-memory `loginAttempts` (5 per 5 min) | New `server/auth.js`: CRM login first, local fallback; rate limit persisted in DB |
| Sessions | `sessions(token, user_id, created_at, last_seen)`; cookie `akd`, `HttpOnly; SameSite=Strict; Max-Age=14d`; hourly purge of rows unseen 14 days | Add `expires_at`, `ip`, `user_agent`, `crm_*` token columns (encrypted); idle timeout; sign-out-all |
| Password | `POST /api/password`; `must_change` gate blocks all other API calls (Phase 0) | Only for `auth_source='local'` users; CRM users change their password in the CRM |
| Role checks | `need(u, ...roles)`; ad-hoc `u.is_tl` + `team` checks scattered in `index.js` (stream, reports, timeline, leads) | Replace with `can(u, perm)` + `inScope(u, userId)` from `server/scope.js` |
| TL accounts | Created in `upgrade.js` as `role='agent', is_tl=1`, username `tl.<name>` | Migrate to `role='manager'` (keeps calling ability, see §5.3) |
| Snapshot scope | `snapshotFor(u)` in `index.js`: TL sees own `team`; supervisors/admin see all | Filter by `scopeOf(u)` |
| Monitor scope | `/api/sup/*` allows any supervisor/admin on any agent | `inScope` check (Module 2 §10 uses it) |
| Audit | `audit` table + `GET /api/audit` | Add indexes, filters, CSV; new action names below |

## 4. Data model

### 4.1 `users` — rebuild to change the role CHECK
SQLite cannot alter a CHECK constraint. Migration `upg_users_v2` in `upgrade.js`, inside one transaction:
1. `PRAGMA foreign_keys=OFF`; `CREATE TABLE users_new(...)` with the new definition below.
2. `INSERT INTO users_new SELECT …` mapping: `role = CASE WHEN role='agent' AND is_tl=1 THEN 'manager' ELSE role END`.
3. `DROP TABLE users; ALTER TABLE users_new RENAME TO users;` recreate indexes; `PRAGMA foreign_keys=ON`.
4. Set `upg_users_v2=1`. Back up the DB file first with `maint.backup()`.

```sql
CREATE TABLE users(
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,            -- local login name; for CRM users = lower(email)
  email TEXT UNIQUE,                        -- CRM login email (NULL for local-only accounts)
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','supervisor','manager','agent','qa')),
  reports_to INTEGER REFERENCES users(id),  -- manager/supervisor above this user; NULL for admin / top of tree
  team TEXT,                                -- display label; for managers = their team name
  is_tl INTEGER DEFAULT 0,                  -- kept for old code paths; = (role='manager')
  extension TEXT,                           -- softphone extension (PJSIP)
  crm_user_id INTEGER UNIQUE,               -- CRM users.id
  auth_source TEXT NOT NULL DEFAULT 'crm' CHECK(auth_source IN ('crm','local')),
  pass_hash TEXT,                           -- only for auth_source='local'
  must_change INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1,
  wa_number TEXT,                           -- existing column, keep
  last_login_at INTEGER,
  created_at INTEGER, updated_at INTEGER);
CREATE INDEX ix_users_reports ON users(reports_to);
CREATE INDEX ix_users_role ON users(role, active);
```
Copy every column that exists today (check with `PRAGMA table_info(users)` at migration time — `wa_number` and
`is_tl` were added by later upgrades).

### 4.2 `sessions` — add columns (use `add()`)
```
expires_at INTEGER          -- absolute expiry (created_at + session_max_hours)
ip TEXT, user_agent TEXT
crm_access_enc TEXT         -- AES-256-GCM(access_token), key from AKD_SECRET_KEY (env)
crm_refresh_enc TEXT        -- rotates on every refresh (CRM behaviour)
crm_expires_at INTEGER      -- access token expiry (now + expires_in*1000)
```
Tokens are per **user**, not per browser tab: if a user has two sessions, both point to the same CRM token row.
Cleaner: new table `crm_tokens(user_id PRIMARY KEY, access_enc, refresh_enc, expires_at, updated_at)` and leave
`sessions` without token columns. **Use `crm_tokens`.**

### 4.3 `login_attempts` (replaces the in-memory map so a restart does not reset it)
```sql
CREATE TABLE login_attempts(key TEXT PRIMARY KEY, n INTEGER, first_at INTEGER, locked_until INTEGER);
```
`key` = `ip + ':' + lower(login)`. Purge rows older than 1 day in the hourly housekeeping job.

### 4.4 `audit` — indexes
`CREATE INDEX ix_audit_ts ON audit(ts); CREATE INDEX ix_audit_user ON audit(user_id, ts);`

### 4.5 Settings (new, with defaults)
| key | default | meaning |
|---|---|---|
| `auth_mode` | `crm_then_local` | `crm_then_local` · `local_only` (simulator/dev) |
| `session_idle_min` | `720` (12 h) | sign out after this long with no API call |
| `session_max_hours` | `24` | absolute session life; agents sign in daily |
| `crm_role_map` | JSON, see §5.2 | CRM role/permission name → dialer role |
| `hierarchy_source` | `dialer` | `dialer` (admin maintains) · `crm` (sync, when the CRM exposes it) — **CONFIRM** Q5 |
| `break_glass_users` | `admin` | comma list of local accounts allowed when the CRM is down |

Env (secrets, `server/config.js` + `.env.example`): `AKD_SECRET_KEY` (32-byte base64, encrypts CRM tokens),
`AKD_CRM_API_BASE` (exists).

## 5. Server logic

### 5.1 New file `server/auth.js`
```
login({ login, password, ip, ua }) → { user, token }   // throws AuthError(code, message)
logout(token)
logoutAll(userId, byUserId)                           // admin "force sign out"
sessionUser(req) → user | null                        // moves here from index.js
crmToken(userId) → access_token                       // refreshes if < 60 s left; used by Modules 2 and 5
```

**Login flow**
1. Rate limit: if `login_attempts.locked_until > now` → 429 "Too many attempts — wait N minutes".
   Lock 5 min after 5 failures in 5 min (current behaviour). The CRM also limits 5/min per IP/email — the dialer
   limit must trigger first so users never hit the CRM lock.
2. Find the user: by `email = lower(login)` or `username = lower(login)`.
3. If the user is `auth_source='local'` (or `auth_mode=local_only`) → scrypt check (existing `checkPassword`).
4. Otherwise `POST {crm}/auth/login {email, password}` (timeout 8 s).
   - `status:true` → read `data.user` (`id, name, email, roles/permissions, is_super_admin`).
   - Match a dialer user by `crm_user_id = data.user.id`, else by email. **No match → 403 "Your CRM account is not
     set up in the dialer — ask your admin."** (Do not auto-create users: role and manager must be set by an admin.)
     Option behind setting `auto_provision=0`: create as `agent`, inactive, pending admin approval.
   - Save tokens to `crm_tokens` (encrypted). Update `name`, `email`, `crm_user_id` from the CRM if changed.
   - CRM 401/422 → 401 "Wrong email or password" (count a failure).
   - CRM unreachable/5xx/timeout → if the login is in `break_glass_users` and has a local hash → local check;
     else 503 "CRM is not reachable — try again in a minute or ask your admin".
5. Inactive user → 403 "Account disabled". 
6. Create session: 24-byte random token, `expires_at = now + session_max_hours`. Cookie:
   `akd=<token>; HttpOnly; SameSite=Strict; Path=/; Max-Age=<session_max_hours*3600>` plus `Secure` when served
   over HTTPS (Phase 5; detect via `X-Forwarded-Proto` from Caddy/nginx or setting `cookie_secure=1`).
7. `audit(user, 'signin', {ip, source:'crm'|'local'})`, `last_login_at = now`.

**Session check (`sessionUser`)** — reject if not found, `expires_at < now`, `now - last_seen > session_idle_min`,
or user inactive. Touch `last_seen` at most once a minute (existing behaviour). On deactivate or role change:
delete all the user's sessions (forces a fresh sign-in with the new rights).

**CRM token refresh** — `crmToken(userId)`: if `expires_at - now < 60 s`, `POST /auth/refresh {refresh_token}`;
the CRM **rotates** the refresh token → store the new pair in the same transaction. Use a per-user in-process
mutex (a `Map<userId, Promise>`) so two parallel requests do not both refresh with the same old token.
Refresh fails with 401 → delete `crm_tokens` row, mark the user's sessions `crm_lost=1`; the UI shows
"Sign in again to keep saving to the CRM" (the calling panel keeps working; CRM writes queue in the outbox
until the user signs in again — Module 2 §12).

**Logout** — `POST /api/signout`: delete the session; if it was the user's last session, `POST {crm}/auth/logout`
(best effort) and delete `crm_tokens`. An agent who is on a call cannot sign out (engine `logout` throws
"Finish the current call first") — the UI asks them to finish. If the agent seat is IDLE/BREAK it goes OFF first.

### 5.2 Role mapping (CRM → dialer)
The dialer role is **set by the admin in the dialer** (source of truth for permissions). The CRM role is shown
next to it as a hint, and `crm_role_map` suggests a role when an admin adds a user from the CRM list:
```json
{ "super_admin": "admin", "Admin": "admin", "Floor Supervisor": "supervisor",
  "Team Leader": "manager", "Telecaller": "agent", "Quality": "qa" }
```
**CONFIRM** the CRM role names with the CRM team (Spatie role names, brief §9.1).

### 5.3 Hierarchy rules
- `reports_to` must point to a user with a **higher** rank: agent → manager or supervisor; manager → supervisor
  or admin; supervisor → admin; admin → NULL. QA → supervisor or admin (for org chart only; QA scope is special).
- No cycles (walk up the chain on save; reject if the user appears).
- Deactivating a manager with active reports → 409 "Move their N agents first" (UI offers bulk move).
- Managers keep the ability to take calls (today TLs are agents with `is_tl=1` and can dial, including
  international). So the engine must load managers as callable seats: `engine.loadAgents()` already loads every
  active role; the agent panel must be available to `manager`. International calling permission moves from
  `is_tl` to the permission `call.intl` (granted to manager by default).
- `team` for an agent = their manager's team name (set automatically when `reports_to` changes; editable label).

### 5.4 New file `server/scope.js`
```js
// cache: Map<userId, Set<userId>> rebuilt when users change (bump a version counter on every users write)
scopeOf(user)          // → Set of user ids the user may see (incl. self). admin → all active+inactive ids.
                        //   qa → all agents + managers (read-only use)
inScope(user, userId)  // → boolean
scopeSql(user, col)    // → { sql: `${col} IN (…)` | '1=1', params: [] } for report queries
can(user, perm)        // → boolean, from ROLE_PERMS below
subtree(userId)        // → array of descendants (BFS over reports_to), used by scopeOf
```
Scope for supervisor = all descendants (managers and their agents, plus agents reporting directly).
Scope for manager = their direct and indirect reports. Agent = self.

**Permission matrix (`ROLE_PERMS`)**

| permission | agent | manager | supervisor | admin | qa |
|---|:-:|:-:|:-:|:-:|:-:|
| `call.make` (seat, dial, dispose) | ✓ | ✓ | – | – | – |
| `call.intl` | – | ✓ | – | ✓¹ | – |
| `live.view` (board of scope) | self | ✓ | ✓ | ✓ | – |
| `live.control` (force ready/pause/logout, note) | – | ✓ | ✓ | ✓ | – |
| `monitor.listen` | – | ✓ | ✓ | ✓ | **CONFIRM** Q9 (default ✗) |
| `monitor.whisper` / `monitor.barge` | – | ✓ | ✓ | ✓ | – |
| `recording.play` | own | scope | scope | all | all |
| `recording.download` | – | – | – | ✓ | ✓ |
| `reports.view` | self | scope | scope | all | QA reports + calls |
| `reports.export` | – | ✓ | ✓ | ✓ | ✓ |
| `leads.view` | own | scope | scope | all | – |
| `leads.assign` | – | scope | scope | all | – |
| `campaigns.edit` | – | – | ✓ | ✓ | – |
| `users.manage` | – | – | – | ✓ | – |
| `users.view` | – | scope | scope | all | – |
| `settings.edit`, `gsm.edit`, `system.*` | – | – | – | ✓ | – |
| `audit.view` | – | – | scope | all | – |
| `qa.review` | – | – | ✓ | ✓ | ✓ |

¹ admin may dial international only if they also have an extension. **Every route handler** checks one
permission and, when it takes a `userId`/`callId`/`leadId`, the matching scope (call → `calls.user_id`,
lead → `leads.assigned_user_id`).

### 5.5 Seat auto-logout (keep, document)
SSE disconnect → 120 s timer → `engine.autoLogout(a)` (closes open ACW as "CRM missing", sets OFF), audit
`auto-logout`. Module 3 owns the state side; this module only makes sure a **session** expiry also triggers
`engine.logout` when the seat is not on a call.

## 6. API

| Method + path | Who | Request | Response / errors |
|---|---|---|---|
| `POST /api/login` | public | `{login, password}` (accept old `username` key too) | `200 {user:{id,name,role,team,reports_to,must_change}}` + cookie · 401 · 403 not set up / disabled · 429 · 503 CRM down |
| `POST /api/signout` | any | – | `200`, clears cookie |
| `GET /api/me` | any | – | existing payload + `role`, `perms: [..]`, `scopeCount`, `crmLinked: bool`, `manager: {id,name}` |
| `POST /api/password` | local users | `{old, new}` | 400 if CRM user ("Change your password in the CRM") |
| `GET /api/users` | `users.view` | `?role=&active=&q=` | users in scope (no `pass_hash`) |
| `POST /api/users` | `users.manage` | `{id?, email, name, role, reports_to, team, extension, crm_user_id, auth_source, active, password?}` | 400 validation · 409 cycle / rank / extension taken |
| `POST /api/users/:id/move` | `users.manage` | `{reports_to}` | moves one user |
| `POST /api/users/bulk-move` | `users.manage` | `{ids:[..], reports_to}` | `{moved:n}` |
| `POST /api/users/:id/signout-all` | `users.manage` | – | ends all sessions; audit `force-signout` |
| `POST /api/users/:id/reset-password` | `users.manage` | – | local users only (exists) |
| `POST /api/users/import` | `users.manage` | CSV `email,name,role,manager_email,team,extension,crm_user_id` | per-row result (exists; extend columns) |
| `GET /api/users/tree` | `users.view` | – | nested tree of scope `{id,name,role,state,children:[..]}` |
| `GET /api/users/crm-lookup?q=` | `users.manage` | – | CRM users matching (via admin's CRM token: `GET /users?q=` — **PENDING** endpoint, else manual entry) |
| `GET /api/audit` | `audit.view` | `?from&to&userId&action&q&format=csv` | rows in scope, newest first, paged 200 |

All other existing routes: replace `need(u, …)` with `can(u, perm)` + scope checks (inventory in §9).

## 7. UI (`public/`)
- **Login screen** (`showLogin` in `app.js`): field label "CRM email" (accepts username for local accounts),
  password, error line; message for 503 "CRM not reachable"; no "forgot password" (link text: "Forgot your password?
  Reset it in the CRM").
- **Top bar**: name, role badge, manager name, a red dot + tooltip when `crmLinked=false`.
- **Nav per role** (`NAV` in `app.js`): add `manager` = agent screens (Calling Panel, My Data, My Calls, My QA)
  **plus** Team Live Board, Team Calls & Recordings, Team Reports, Team Leads. Remove the current
  "agent with is_tl" special-casing in `boot()`.
- **Users screen** (admin): table with role, manager, team, extension, CRM link status, last sign-in, active;
  edit drawer with a "Reports to" picker limited to valid ranks; bulk move; "Sign out everywhere".
- **Org tree** view (admin, supervisor, manager): collapsible tree, each node with live state dot (from Module 3).
- **Audit** screen: filters (date, user, action), CSV.
- Empty/loading/error states: "No users in your team yet", spinner on load, toast on save errors with the server
  message.

## 8. Audit actions
`signin`, `signin-failed`, `signout`, `force-signout`, `session-expired`, `crm-token-lost`, `password-changed`,
`password-reset`, `user-created`, `user-updated` (detail: changed fields, never the password), `user-moved`,
`user-deactivated`, `role-changed`, `users-imported`, `auto-logout` (exists), `startup-recovery` (exists).

## 9. Migration checklist for existing code (`server/index.js`)
Search for `need(`, `is_tl`, `u.role ===`, `tlTeam` and replace each with `can`/`inScope`:
- `snapshotFor` (live stream): filter `snap.agents`, `snap.calls` by `scopeOf(u)`.
- `/api/sup/*`: `can(u,'live.control')` + `inScope(u, b.userId)`; monitor: `can(u,'monitor.'+mode)` +
  `inScope(u, call.userId)`.
- `/api/campaigns*`: `campaigns.edit`. `/api/users*`: as §6. `/api/leads*`: Module 5.
- `/api/timeline`, `/api/reports/*`, `/api/userwise`: `reports.view` + `scopeSql`.
- `/api/calls`, `/api/recording/:id`: `recording.play` + scope on `calls.user_id`.
- `/api/settings`, `/api/gsm*`, `/api/system*`, `/api/backup`: `settings.edit` / `gsm.edit` / `system.*`.
- Engine `intlDial` checks `is_tl` → check `can(user,'call.intl')`.

## 10. Tests (`test/auth.test.js`, `test/scope.test.js`)
- Local login success/failure; lock after 5 failures; lock survives a restart (DB table).
- CRM login with a stubbed CRM (`http.createServer` in the test): success maps `crm_user_id`; unknown CRM user → 403;
  CRM 401 → 401; CRM down → break-glass admin works, agent gets 503.
- Token refresh: rotation stores the new refresh token; two parallel `crmToken()` calls make one refresh request.
- Session idle and absolute expiry; deactivation kills sessions; role change kills sessions.
- Migration `upg_users_v2` on a copy of a 1.8.6 DB: TLs become `manager`, all columns preserved, runs twice safely.
- Hierarchy: rank rule, cycle rejected, deactivate-with-reports → 409.
- Scope: agent sees self; manager sees team only; supervisor sees subtree; admin all; QA read-only.
- Route guard table test: for each route in a list, each role gets the expected status (200/403).
- Cookie has `HttpOnly`, `SameSite=Strict`; `Secure` when `cookie_secure=1`.
- No token or password in `audit.detail` or console output (grep the captured logs).

## 11. Manual test script
1. Fresh install, simulator: local admin signs in, creates supervisor S, manager M (reports to S), agents A1, A2 (to M), A3 (to S).
2. Sign in as M: live board shows A1, A2 only; reports show A1, A2; cannot open Users.
3. Sign in as S: sees M, A1, A2, A3. As A1: only own panel.
4. Point `AKD_CRM_API_BASE` at staging; link A1's `crm_user_id`; A1 signs in with CRM email.
5. Stop network to the CRM: A1 gets "CRM not reachable"; admin still signs in locally.
6. Admin deactivates A2 while signed in → A2's next request is 401.

## 12. Definition of done
- All users sign in with CRM credentials except the break-glass admin; no default passwords anywhere.
- Every API route uses `can()`/scope; the route guard test covers all routes and passes.
- Manager, supervisor, admin each see exactly their scope (checked by the manual script).
- Migration tested on a real 1.8.6 database copy.

## 13. Open questions
- **Q5 (CONFIRM):** hierarchy maintained in the dialer (default) or synced from the CRM?
- **CONFIRM:** CRM role names for the suggestion map; is there a CRM endpoint to list users (for the "add from CRM" picker)?
- **Q9:** QA live listen allowed? (default no).
- **CONFIRM:** session length — one working day (24 h absolute, 12 h idle) is the default.
- Should agents be able to sign in on two PCs at once? Default **no**: a new sign-in for an agent ends their
  other sessions (prevents two panels driving one seat). Setting `single_session_roles=agent,manager`.

## 14. Built 2026-12-24 — differences from this plan
- Extra permissions: `campaigns.view`, `gsm.view`, `system.view`, `system.manage`, `dnc.edit`, `dnc.remove`, `messages.track`. The list is in `server/scope.js`.
- Extra route `GET /api/people` (names only) for filters; `/api/users` needs `users.view`.
- On upgrade, managers are linked to a supervisor only when there is exactly one; otherwise the Users page lists who reports to nobody.
- Upgraded accounts stay `auth_source=local` until the admin switches them to CRM sign-in.
- A session that expires during a call stays open until the call and wrap-up end. Sign-out during a call is refused (409).
- `AKD_CRM_API_BASE` must be https.
- Not built, waiting for the CRM team: picking a user from the CRM, creating users automatically, CRM role suggestions, hierarchy from the CRM.
- Still to do from §11 and §12: sign-in against staging, and the upgrade on a real 1.8.6 database copy.
