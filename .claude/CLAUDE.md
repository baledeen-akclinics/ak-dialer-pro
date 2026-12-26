# AK Dialer Pro: project context

Read this first. It says what the product is, what is decided and what is still open. The code is the truth for details: check it before relying on a name written here.

## What it is
Dialer software for the AK Clinics calling floor. Agents call patients (leads), take incoming calls, create leads and set follow-ups. Managers watch and join their team's calls. It runs on **Windows PCs** in Chrome or Edge with a MicroSIP softphone. **It is not a mobile app.**

## Roles
Agent → Manager (Team Leader) → Supervisor → Admin, plus QA as a side role that reviews calls.
- `reports_to` on each user builds the tree. Everyone sees themselves and the people below them; admin sees everyone.
- Every route checks a permission (`can`) and the scope (`inScope`, `scopeSql`) on the server, in `server/scope.js`. Hiding a button is never enough.
- Managers, supervisors and admins can listen, whisper and barge.

## Phone setup
- One Dinstar GSM gateway with **21 SIMs: 19 domestic and 2 international** (ports 20 and 21 by default). Not 64.
- Path: browser → Node server → Asterisk (ARI) → gateway SIM → patient. Each SIM port has its own SIP account, `gsm1-p01` to `gsm1-p21`.
- Outgoing: the agent's softphone rings first, then the patient. The least-used free SIM is chosen.
- Incoming: the patient's own agent, then the campaign's priority list, then whoever has waited longest. Unanswered callers go to Missed Calls.
- International SIMs carry only international calls. Only managers can place them from the desk.
- **Numbers from the CRM (owner, later on 2026-12-26):** assume the CRM APIs send the real number with each lead, so no extra API is needed to call. The server keeps it and browsers get it hidden (setting `mask_numbers`). Not yet seen from the CRM: its Telecaller accounts got `98781*****` before.
- **Fallback, not in use:** calling by CRM lead ID, for a lead whose number is still hidden. The dialer shows the hidden number and Call sends only the CRM lead ID. `server/crm-dial.js` gets the number on the server while the call is placed, checks the do-not-call list, hands it to the gateway and forgets it. The CRM API for this does not exist yet: connect it with `crmDial.connect()`. Until then real calls by ID are refused; the simulator allows them.

## Agent states
Shown on the Live Board: Available, Idle, Ringing, On call, On hold, Wrap-up, Break, Offline, Logged out. The team table groups them:
- **On call** = on call or on hold
- **Active** = available, ringing or wrap-up (signed in and working, not talking)
- **Idle** = no activity for 5 minutes (setting `idle_threshold_min`)
- **Break**
- **Offline** = browser closed or logged out

## Leads and campaigns
- `server/leads.js` creates and edits leads and records every change in `lead_history`. Duplicates are matched on the last 10 digits of the phone.
- A lead called by CRM ID has phone `#<CRM lead id>` and the hidden number in `phone_masked`. Never match people on a hidden number: many share the same digits. When such a patient rings us and the CRM lookup recognises them, both leads become one.
- An unknown caller is stored as "Inbound caller" until someone fills in the lead form.
- `crm_lead_id` links a lead to the CRM. A call log without it is held back as "not in the CRM yet".
- The CRM is the master for leads. The CRM APIs to create and update a lead come later (owner's decision); until then those changes stay in the dialer.

## Code map
Node.js 22.5+, no framework, built-in SQLite, plain JavaScript in the browser, no build step.
- `server/index.js`: HTTP routes and the one-second live stream. `server/calling-api.js`: calling screens' endpoints
- `server/engine.js`: agent states, call life cycle, queue, incoming routing, calling sessions
- `server/telephony/`: `asterisk.js` (real calls, beta), `simulator.js`. `server/gsm.js`: SIM choice, limits, health
- `server/crm-dial.js`: calling by CRM lead ID. `server/crm-api.js`: CRM reads. `server/crm.js`: call log queue to the CRM. `server/auth.js`: sign-in and tokens
- `server/upgrade.js`: all database changes, safe to run on every start
- `public/calling.js`, `desk-live.js`: Calling Desk. `live-board.js`: Live Board. `leads.js`: lead form. `app.js`: the rest
- `install/asterisk/`: Asterisk config generator and gateway setup steps

## Commands
`npm test`, `npm run lint`, `npm start` (port 8080), `npm run preview` (port 8090: sample data, switch role without signing in)

## Working rules
- Never invent a CRM endpoint or field. Never put secrets, patient data or full phone numbers in code, logs or commits.
- New features work in the simulator as well as on Asterisk, and come with tests.
- Calling hours, the do-not-call list and SIM limits must hold on every way of placing a call.
- Out of scope: mobile, new WhatsApp or SMS work, and predictive dialling on SIMs (needs the operator's written approval).

## Status and open items (2026-12-26)
Built and tested against the simulator and a mock CRM only. **No record of a real call through the gateway yet.**

Waiting on others:
1. **CRM team:** full numbers in the Today Calling API for Telecaller accounts (assumed, to be checked). Later: create lead, update lead.
2. **Gateway (the owner will send these):** exact Dinstar model, and a server with Asterisk that can reach it. Then the tests in `install/asterisk/README.md`.
3. **Pilot:** 3 to 5 agents for a week with CRM logging in dry run, compared with the CRM, before going live.

Confirmed by the owner on 2026-12-26: the order for incoming calls, the meaning of "Active", and that only managers place international calls.

Known gap: the first time a patient known only by CRM ID rings us, the dialer cannot tell who it is, so the call goes to the priority list. After the CRM lookup on the desk recognises them, their own agent comes first.

## Gateway work in progress
The current state, open questions and next steps are in the file below. Read it before any work on calls or the gateway.

@gateway-handoff.md
