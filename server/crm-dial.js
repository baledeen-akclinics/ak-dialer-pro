// Calling a CRM patient by id. The CRM shows people a hidden number (98781*****), so such a lead is stored without one: its
// phone is '#<CRM lead id>', which is unique per patient (hidden numbers are not: many patients share the same digits).
// When Call is clicked on a real phone line, the server asks the CRM for the number, hands it to the gateway and forgets it:
// it is never saved, logged or sent to a browser.
// The CRM has no API for this yet. When it does, its request goes into connect() at start-up; until then ready() is false and
// real calls by id are refused. The simulator needs no number, so there they work.
'use strict';
const { db } = require('./db');

const NOT_READY = 'The CRM cannot place calls by lead ID yet, so this patient cannot be called from the dialer';
let source = null;   // async ({ crmLeadId, userId }) → the phone number
const connect = fn => { source = fn; };
const ready = () => !!source;
const keyOf = id => '#' + id;
const idOf = phone => { const m = /^#(\d+)$/.exec(String(phone || '')); return m ? +m[1] : null; };

// is this patient on the do-not-call list, under any number we know for them or under their CRM id?
const listed = db.prepare("SELECT 1 FROM dnc WHERE phone=substr(?,-10) OR phone=? OR phone IN (SELECT substr(phone,-10) FROM leads WHERE crm_lead_id=?)");
const onDnc = lead => !!listed.get(String(lead.phone), lead.crm_lead_id ? keyOf(lead.crm_lead_id) : '', lead.crm_lead_id || null);

// The number to dial now. Throws an error whose code is 'crm_no_number' or 'crm_dnc'; no message holds the number.
async function numberFor(crmLeadId, userId) {
  const no = (code, text) => Object.assign(new Error(text), { code });
  if (!source) throw no('crm_no_number', NOT_READY);
  let raw; try { raw = await source({ crmLeadId, userId }); } catch (e) { throw no('crm_no_number', 'The CRM did not give the number'); }
  const m = /^(?:0091|91|0)?(\d{10})$/.exec(String(raw || '').replace(/[\s()+.-]/g, ''));   // international numbers do not go out on these SIMs
  if (!m) throw no('crm_no_number', 'The CRM did not give a number that can be dialled');
  if (db.prepare('SELECT 1 FROM dnc WHERE phone=?').get(m[1])) {
    db.prepare('INSERT OR IGNORE INTO dnc(phone,reason,added_at) VALUES(?,?,?)').run(keyOf(crmLeadId), 'Number is on the list', Date.now());
    throw no('crm_dnc', 'Number is on the Do-Not-Call list');
  }
  return m[1];
}
module.exports = { connect, ready, keyOf, idOf, onDnc, numberFor, NOT_READY };
