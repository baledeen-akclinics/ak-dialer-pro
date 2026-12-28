# Gateway integration: where we are (2026-12-28)

Summary of the owner's chat with Claude up to this date, so a new chat can continue. Update it when something changes.

## Now
The gateway was looked at over AnyDesk on 2026-12-28 and nothing on it was changed. We are waiting for a Linux machine at the office. **No real call has been made yet**: everything was tested on the simulator and a mock CRM.

- Team document (plan, diagram, tables to fill in): https://claude.ai/artifact/A6CMVzvNKYgiHUmkAYBMnb . Private until the owner shares it. Read the answers there.
- A message for the team is written; the owner sends it.
- Code: branch `module-2-calling`, last code commit `895b1cb`, pushed to GitHub. 150 tests passed on 2026-12-26.
- `.claude/gsm/` holds the owner's Dinstar API notes and a script with a password field, and `details/` the owner's gateway screenshots (they show SIM and device IDs). It is not in git: keep it out, and never commit a real password.

## How it works
- Browser to dialer server: web API and a live stream (server-sent events).
- Dialer server to Asterisk: ARI, an HTTP API for commands and a WebSocket for events. Both run on one Linux machine; ARI listens on 127.0.0.1:8088.
- MicroSIP and the gateway connect to Asterisk by SIP (port 5060, A-law). Each SIM has its own account.
- The gateway's own API gives SIM status, SMS, USSD and call records. It cannot place or answer calls, so Asterisk is needed.

## Decided by the owner
- Assume the CRM sends the full number with each lead: no separate number lookup. Not yet seen from the live CRM, which earlier sent agents `98781*****`.
- Create-lead and update-lead APIs come later.

## Gateway facts (from screenshots, 2026-12-28)
- Reports itself as DWG2000G Business, software 20240206, 32 slots, every module GSM (2G) only. Fixed IP 192.168.29.135, mask 255.255.255.0, router 192.168.29.1.
- Slots are counted from 0 on the gateway and from 1 in the dialer: gateway slot 7 is `gsm1-p08`.
- On the mobile network: only slots 7 and 18. Detected but not on the network: 1-3, 12, 17, 19-28. Slot 11 is not on the network and shows no SIM ID. Slot 0 is powered off. The other 13 are empty.
- That is 17 SIMs, perhaps 18, against the 21 expected. The 17 readable ones look like Airtel by their network code, so not Jio. Why 15 are off the network, and which 2 are international, is not known.
- SIMs reach up to slot 28, so before all SIMs go live the dialer needs 32 ports instead of 21, empty ones switched off, and the right international ports (default 20 and 21).
- An old ViciDial is set up: Trunk-0 to 192.168.29.134:5060, with routes both ways for Port Group 1, which holds slot 18 only. That address did not answer on 2026-12-28. The office has not yet confirmed that it is retired.
- No port has a SIP account. The SIP server and outbound proxy point to an old address, 192.168.18.200.
- Already as we need: *Do Not Answer GSM Incoming Call for Hotline* = Yes, *Answer Mode* = Answered. To change: *From Mode when Caller ID Is Available* is Tel/Tel (need Tel/User), PCMU is before PCMA, *Use Same Local UDP Port* is Yes (need No for many SIMs). The gateway's API is off. SIP and media changes need a gateway restart.
- The owner saved a settings backup (58 KB). It is not in this project.
- To prove in the first test: a call leaves from the SIM the dialer chose, and an incoming call shows the patient's number.

## Still needed
For the first test call: (1) a Linux machine (Ubuntu Server 24.04) on the gateway's network, (2) the office's word that ViciDial is retired, (3) the number of the slot 7 SIM and an active outgoing plan on it. Use our own mobile numbers; the CRM is not needed.

Before the pilot: the SIM list above completed, MicroSIP and headsets on agents' PCs, operators' confirmation that this use is allowed, and the CRM team's confirmation of the four APIs with full numbers.

## Next: test plan
Proposed on 2026-12-28 after the owner asked to test from their own PC. Nothing is installed yet. The office PC (192.168.29.8, Windows 10, 2 GB memory) is too small to run Asterisk but can run MicroSIP.
- **A. Owner's PC only:** Asterisk in WSL, the dialer with a separate test database, and MicroSIP. Practice calls between softphones, no SIM.
- **B. Office Linux machine:** Ubuntu and Asterisk, joined to the owner's PC by a private VPN. Never open Asterisk or the gateway to the internet.
- **C. Gateway:** slot 7 first, because it is outside the ViciDial group; slot 18 is the spare. One call to our own mobile and one from it. Then the other SIMs, the checks in `install/asterisk/README.md`, and the pilot.

Running the dialer on the owner's PC is for testing only: recordings stay on the Linux machine. For daily use the dialer runs at the office. Ask the owner before any change on the gateway, and make changes outside working hours if it is in use.

## Offered, not started
A step-by-step gateway guide for our firmware, and live SIM status on the GSM page through the gateway's API.
