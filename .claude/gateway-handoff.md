# Gateway integration: where we are (2026-12-27)

Summary of the owner's chat with Claude up to this date, so a new chat can continue. Update it when something changes.

## Now
We are waiting for the team's answers and for access to the office PC that reaches the gateway. **No real call has been made yet**: everything was tested on the simulator and a mock CRM.

- Team document (plan, diagram, tables to fill in): https://claude.ai/artifact/A6CMVzvNKYgiHUmkAYBMnb . Private until the owner shares it. Read the answers there.
- A message for the team is written; the owner sends it.
- Code: branch `module-2-calling`, last code commit `895b1cb`, pushed to GitHub. 150 tests passed on 2026-12-26.
- `.claude/gsm/` holds the owner's Dinstar API notes and a script with a password field. It is not in git: keep it out, and never commit a real password.

## How it works
- Browser to dialer server: web API and a live stream (server-sent events).
- Dialer server to Asterisk: ARI, an HTTP API for commands and a WebSocket for events. Both run on one Linux machine; ARI listens on 127.0.0.1:8088.
- MicroSIP and the gateway connect to Asterisk by SIP (port 5060, A-law). Each SIM has its own account.
- The gateway's own API gives SIM status, SMS, USSD and call records. It cannot place or answer calls, so Asterisk is needed.

## Decided by the owner
- Assume the CRM sends the full number with each lead: no separate number lookup. Not yet seen from the live CRM, which earlier sent agents `98781*****`.
- Create-lead and update-lead APIs come later.

## Gateway facts
- Believed to be a Dinstar UC2000-VG-32G, 21 of 32 slots used. Model and firmware still to be confirmed.
- The data sheet lists it as 2G only. Jio has no 2G, so Jio SIMs are not expected to work; other SIMs need 2G signal at the office.
- Factory IP 192.168.11.1. To hear the current one, call one of its SIMs and dial `*158#`.
- The gateway counts slots from 0, the dialer from 1.
- Settings to change are in section 2 of the team document and in `install/asterisk/README.md`. Names come from a public manual and may differ on our firmware.
- To prove in the first test: a call leaves from the SIM the dialer chose (separate local SIP port per SIM), and an incoming call shows the patient's number (From Mode Tel/User).

## Still needed
For the first test call: (1) a Linux machine (Ubuntu Server 24.04), (2) the gateway's IP address, (3) someone who can log in to the gateway, (4) one working non-Jio SIM. Use our own mobile numbers; the CRM is not needed.

Before the pilot: provider and slot of all 21 SIMs, which 2 are international, fixed IPs on one office network, MicroSIP and headsets on agents' PCs, operators' confirmation that this use is allowed, and the CRM team's confirmation of the four APIs with full numbers.

## Next: AnyDesk to the office PC
The owner asked whether AnyDesk access is enough. Yes for most of it, if that PC is on the gateway's network and the owner has the gateway admin login. Claude cannot see the AnyDesk screen: the owner follows steps, or Claude Code runs on that PC if the office allows it.
1. Ask IT: is the gateway in use for calls now, who gives the login (privately), are there admin rights on the PC, and its Windows version, memory and disk.
2. First session, look only: model, firmware, IP, slots, signal, providers. Save a settings backup. Change nothing.
3. Second session: Asterisk, one SIM, one MicroSIP, then a call to our own mobile, both ways. A Linux virtual machine on a Windows PC may do for this test; daily use needs its own Linux machine.
4. Then all 21 SIMs, the other checks in `install/asterisk/README.md`, and the pilot.

If the gateway is in use, change settings only outside working hours, with someone at the office.

## Offered, not started
A step-by-step gateway guide for our firmware, and live SIM status on the GSM page through the gateway's API.
