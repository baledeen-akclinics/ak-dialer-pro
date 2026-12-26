# Live telephony with Asterisk (for your telecom engineer)

AK Dialer Pro runs in **Simulator** mode until this is done. The Asterisk driver is **beta**:
commission and test it on your own lines before switching the floor over.

1. `sudo bash install/install-ubuntu.sh --with-asterisk` installs Asterisk and writes
   `/etc/asterisk/pjsip.conf`, `extensions.conf`, `ari.conf`, `http.conf` from the dialer's users.
2. Edit the `[trunk-provider]` blocks in `pjsip.conf` with the SIP trunk details from your licensed
   operator. Promotional calls must use a 140-series CLI; service/transactional calls a 1600-series CLI.
   Set each campaign's Caller ID to match.
3. `systemctl restart asterisk`, then `asterisk -rx "pjsip show registrations"` must show *Registered*.
4. Install a softphone (e.g. MicroSIP on Windows) on each agent PC, register it with the agent's
   extension and the password from `softphone-accounts.csv`, and turn **auto-answer** on.
5. Record these prompts (8 kHz WAV) into `/var/lib/asterisk/sounds/en/`:
   `akd-recording-notice`, `akd-sorry-all-agents-busy`, `akd-use-dialer-panel`, and `akd-ivr-welcome` (default IVR menu,
   e.g. "Welcome to AK Clinics. For hair transplant press 1, for skin and laser press 2…"). Easier: upload the greeting as
   WAV/MP3 in the dialer (Campaigns → inbound campaign → Upload greeting) — it is converted and stored in `/var/lib/asterisk/sounds/akd/`.
6. After adding users with extensions, or adding / removing GSM gateways: `sudo bash /opt/akdialer/install/asterisk/update-asterisk.sh`
   (keeps every existing password and your SIP trunk settings; reloads without dropping calls).
7. In the dialer: **Settings → Telephony → Driver = Asterisk ARI**. The status line must say *connected*.
7. Test: one agent Ready on a test campaign containing only your own mobile numbers. Check ring,
   connect, hold, transfer, hang-up, recording playback, abandon message and AMD before go-live.

## Gateway test: do this before any agent uses real calls

The gateway has 21 SIM ports, `gsm1-p01` to `gsm1-p21`. Ports 20 and 21 are the international SIMs unless the GSM page says otherwise.

1. On the GSM page, check the gateway's IP address and that it has 21 ports. Then run step 6 above.
2. In the gateway's own page, give each port the SIP account from `gsm-port-accounts.csv`, one account per port. Use A-law (PCMA). For a Dinstar UC2000 also set (names from its manual):
   *Use Same Local SIP Port* = No, with a different port for each SIM; *To VoIP Hotline* = 1000; *Do Not Answer GSM Incoming Call
   for Hotline* = Yes; *From Mode when Caller ID Is Available* = Tel/User; *Answer Mode* = Answered.
3. `asterisk -rx "pjsip show contacts"` must list all 21 ports. The GSM page shows them online within a minute.
4. Call a SIM from a mobile. The desk must show the caller's number **and** the right SIM. If Asterisk logs
   *No matching endpoint found*, the gateway puts the caller's number in the SIP From user: set it to send the port's SIP account there.
5. Make one call through each SIM and check that sound works both ways. Then test one international call.
6. On one call each: hold, transfer, recording playback, listen, whisper (the patient must not hear it) and barge.
7. Unplug the gateway's network cable: within about two minutes the dialer must show the "OFFLINE" alert.
8. Asterisk and the gateway see the number of every call, also when the agent sees only `98781*****`. Check what they keep:
   `asterisk -rx "cdr show status"`, the files in `/var/log/asterisk/`, and the call log in the gateway's own page. Decide with the
   owner who may open these, how long they are kept, and whether to switch them off. The dialer does not need them.
9. Once the CRM offers calling by lead ID: call a test lead that holds your own mobile number. Your phone must ring, and the
   desk, Calls page and call trace must show only the hidden number.

Write down the gateway model, firmware version and any port that failed.

Recordings land in `/var/spool/asterisk/recording/<call-id>.wav`, where the dialer's QA screens play them.
Give the `akdialer` user read access: `usermod -aG asterisk akdialer`.
