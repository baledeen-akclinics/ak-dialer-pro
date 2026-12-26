// Leads: creating one, editing its details, the history of changes, and the link to the same person's lead in the CRM.
// The CRM has no endpoint to create or update a lead, so what is changed here stays in the dialer.
'use strict';
const { db, audit } = require('./db');
const { can, isCaller } = require('./scope');
const { HttpError } = require('./http-error');
const { STRANGERS } = require('./callbacks');
const crmDial = require('./crm-dial');

const LIMIT = { name: 80, city: 60, procedure: 80, source: 80, notes: 2000 };
const LABEL = { name: 'Name', city: 'City', procedure: 'Procedure', source: 'Source', campaign_id: 'Campaign', notes: 'Notes', crm_lead_id: 'CRM lead', created: 'Lead created' };
const OPEN = "('new','retry','callback')";
const get = id => db.prepare('SELECT * FROM leads WHERE id=?').get(+id || 0);
const byPhone = p => db.prepare("SELECT * FROM leads WHERE substr(phone,-10)=? AND COALESCE(is_intl,0)=0 AND COALESCE(status,'')<>'archived' ORDER BY id DESC LIMIT 1").get(p);
const addHistory = db.prepare('INSERT INTO lead_history(lead_id,ts,user_id,field,old_value,new_value) VALUES(?,?,?,?,?,?)');
const log = (leadId, userId, field, from, to) => addHistory.run(leadId, Date.now(), userId || null, field, from == null ? null : String(from), to == null ? null : String(to));

// a 10-digit Indian number from what a person types (+91, 0091 and a leading 0 are dropped), or an error
function phoneOf(raw) {
  if (/^\s*(\+|00)(?!91)/.test(String(raw || ''))) throw new HttpError(400, 'This is an international number');
  const d = String(raw || '').replace(/[\s()+.-]/g, ''), m = /^(?:0091|91|0)?(\d{10})$/.exec(d);
  if (!m) throw new HttpError(400, 'Enter a 10-digit phone number'); return m[1];
}
const isPhone = raw => { try { return !!phoneOf(raw); } catch (e) { return false; } };
// only the fields that were sent, checked
function read(b) {
  const v = {};
  for (const [k, max] of Object.entries(LIMIT)) if (b[k] !== undefined) {
    v[k] = String(b[k] ?? '').trim() || null;
    if (v[k] && v[k].length > max) throw new HttpError(400, `${LABEL[k]} can have at most ${max} characters`);
  }
  if ('name' in v && (!v.name || STRANGERS.includes(v.name))) throw new HttpError(400, 'Enter the patient’s name');
  if (b.campaign_id !== undefined) v.campaign_id = +b.campaign_id || null;
  return v;
}
// campaigns this person may put a lead in: their own, or all of them for those who assign leads
function campaignsFor(u) {
  return can(u, 'leads.assign') ? db.prepare('SELECT id,name FROM campaigns ORDER BY name').all()
    : db.prepare('SELECT c.id,c.name FROM campaigns c JOIN campaign_agents a ON a.campaign_id=c.id WHERE a.user_id=? ORDER BY c.name').all(u.id);
}
function checkCampaign(u, id) { if (!campaignsFor(u).some(c => c.id === id)) throw new HttpError(400, 'Choose one of your campaigns'); }

function create(u, b) {
  if (!isCaller(u.role)) throw new HttpError(403, 'Only agents and managers create leads here');
  const phone = phoneOf(b.phone), v = read(Object.assign({ name: '' }, b));
  if (db.prepare('SELECT 1 FROM dnc WHERE phone=?').get(phone)) throw new HttpError(409, 'This number is on the Do-Not-Call list');
  const old = byPhone(phone);
  if (old) {
    const o = old.assigned_user_id && old.assigned_user_id !== u.id ? db.prepare('SELECT name FROM users WHERE id=?').get(old.assigned_user_id) : null;
    throw new HttpError(409, old.assigned_user_id === u.id ? 'You already have a lead with this number' : o ? `This number is already a lead of ${o.name}` : 'There is already a lead with this number');
  }
  if (!v.campaign_id) throw new HttpError(400, 'Choose a campaign'); checkCampaign(u, v.campaign_id);
  const t = Date.now();
  const id = Number(db.prepare("INSERT INTO leads(campaign_id,name,phone,city,procedure,source,notes,grade,assigned_user_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,'new',?,?)")
    .run(v.campaign_id, v.name, phone, v.city || null, v.procedure || null, v.source || null, v.notes || null, u.id, t, t).lastInsertRowid);
  log(id, u.id, 'created', null, null); audit(u.id, 'lead-created', { id });
  return get(id);
}

// busy: the lead is on a call now, so its status belongs to the call
function update(u, lead, b, busy) {
  const v = read(b); if (v.campaign_id !== undefined && v.campaign_id !== lead.campaign_id) checkCampaign(u, v.campaign_id); else delete v.campaign_id;
  const changed = Object.keys(v).filter(k => (v[k] ?? '') !== (lead[k] ?? '')); if (!changed.length) return lead;
  const stranger = STRANGERS.includes(lead.name) && v.name;   // an unknown caller becomes a real lead of the person who filled it in
  const set = Object.fromEntries(changed.map(k => [k, v[k]]));
  if (stranger && !lead.assigned_user_id && isCaller(u.role)) set.assigned_user_id = u.id;
  if (stranger && lead.status === 'inbound' && !busy) set.status = 'new';
  set.updated_at = Date.now();
  const keys = Object.keys(set); db.exec('BEGIN');
  try {
    db.prepare(`UPDATE leads SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => set[k]), lead.id);
    if (stranger) log(lead.id, u.id, 'created', null, null);
    for (const k of changed) log(lead.id, u.id, k, stranger && k === 'name' ? null : lead[k], v[k]);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  audit(u.id, stranger ? 'lead-created' : 'lead-updated', { id: lead.id, fields: changed });
  return get(lead.id);
}

// what the lead form needs: the choices, and what was changed before
function form(u, lead) {
  const campaigns = campaignsFor(u);
  if (lead && lead.campaign_id && !campaigns.some(c => c.id === lead.campaign_id)) { const c = db.prepare('SELECT id,name FROM campaigns WHERE id=?').get(lead.campaign_id); if (c) campaigns.push(c); }
  const names = Object.fromEntries(db.prepare('SELECT id,name FROM campaigns').all().map(c => [c.id, c.name]));
  const show = (f, x) => x == null ? null : f === 'campaign_id' ? names[x] || 'Deleted campaign' : x;
  return {
    campaigns, sources: db.prepare("SELECT DISTINCT source FROM leads WHERE COALESCE(source,'')<>'' ORDER BY source LIMIT 200").all().map(r => r.source),
    history: lead ? db.prepare('SELECT h.ts,h.field,h.old_value,h.new_value,u.name who FROM lead_history h LEFT JOIN users u ON u.id=h.user_id WHERE h.lead_id=? ORDER BY h.id DESC LIMIT 50').all(lead.id)
      .map(h => ({ ts: h.ts, who: h.who || 'Dialer', what: LABEL[h.field] || h.field, from: show(h.field, h.old_value), to: show(h.field, h.new_value) })) : [],
  };
}

// the CRM lead with the same number: from now on this lead's call logs reach the CRM. An existing link is never changed.
function linkCrm(lead, crmLead, userId) {
  if (!lead || lead.crm_lead_id || !crmLead || !Number.isInteger(crmLead.id)) return lead;
  const name = STRANGERS.includes(lead.name) && crmLead.name ? String(crmLead.name).trim().slice(0, LIMIT.name) : lead.name;
  db.prepare('UPDATE leads SET crm_lead_id=?, name=?, updated_at=? WHERE id=?').run(crmLead.id, name, Date.now(), lead.id);
  log(lead.id, userId, 'crm_lead_id', null, crmLead.id); return absorb(get(lead.id));
}
// This patient was also kept as a lead without a number (called by CRM id). Now that they rang us the number is known: one lead
// stays, with the owner, details, follow-up and calls of both. The other is archived.
function absorb(lead) {
  const o = db.prepare("SELECT * FROM leads WHERE phone=? AND id<>? AND COALESCE(status,'') NOT IN ('archived','dialing','preview')").get(crmDial.keyOf(lead.crm_lead_id), lead.id); if (!o) return lead;
  const set = {}; for (const k of ['assigned_user_id', 'callback_user_id', 'campaign_id', 'city', 'procedure', 'source', 'notes']) if (lead[k] == null && o[k] != null) set[k] = o[k];
  if (['inbound', 'new'].includes(lead.status)) Object.assign(set, { status: o.status, grade: o.grade, attempts: o.attempts, next_attempt_at: o.next_attempt_at, followup_at: o.followup_at, last_result: o.last_result, last_comment: o.last_comment });
  set.updated_at = Date.now(); const keys = Object.keys(set); db.exec('BEGIN');
  try {
    db.prepare(`UPDATE leads SET ${keys.map(k => k + '=?').join(',')} WHERE id=?`).run(...keys.map(k => set[k]), lead.id);
    for (const t of ['calls', 'lead_history']) db.prepare(`UPDATE ${t} SET lead_id=? WHERE lead_id=?`).run(lead.id, o.id);
    db.prepare("UPDATE leads SET status='archived', assigned_user_id=NULL, callback_user_id=NULL WHERE id=?").run(o.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return get(lead.id);
}

// the dialer's lead for a row of the CRM's Today Calling list: found by CRM id, then by number, else added. A hidden number
// (98781*****) is only shown: the lead is called by its CRM id, or by the number the patient once rang us from.
function fromCrm(u, row, campaignId) {
  const digits = String(row.mobile || '');
  const hidden = /[*xX]/.test(digits);
  if (hidden && /^\s*(\+|00)(?!91)/.test(digits)) throw new HttpError(409, 'International numbers cannot be called from the CRM list');
  if (hidden) {
    const l = db.prepare("SELECT * FROM leads WHERE crm_lead_id=? AND COALESCE(is_intl,0)=0 AND COALESCE(status,'')<>'archived' ORDER BY phone LIKE '#%', id DESC LIMIT 1").get(row.id);
    if (l && !l.assigned_user_id) db.prepare('UPDATE leads SET assigned_user_id=? WHERE id=?').run(u.id, l.id);   // on their own CRM list: their patient
    if (l) return get(l.id);
  }
  const phone = hidden ? crmDial.keyOf(row.id) : phoneOf(digits);
  const known = db.prepare("SELECT * FROM leads WHERE crm_lead_id=? AND substr(phone,-10)=? AND COALESCE(is_intl,0)=0 AND COALESCE(status,'')<>'archived' ORDER BY id DESC LIMIT 1").get(row.id, phone);
  if (known) return known;
  const same = hidden ? null : byPhone(phone); if (same && !same.crm_lead_id) return linkCrm(same, row, u.id);
  const t = Date.now(), text = x => x == null ? null : typeof x === 'object' ? x.name || null : String(x);
  const id = Number(db.prepare("INSERT INTO leads(campaign_id,crm_lead_id,name,phone,phone_masked,procedure,source,grade,assigned_user_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'new',?,?)")
    .run(campaignId || null, row.id, String(row.name || '').trim().slice(0, LIMIT.name) || 'New contact', phone, hidden ? digits.slice(0, 20) : null, text(row.procedure_category), text(row.lead_source), (row.lead_status && row.lead_status.id) || 1, u.id, t, t).lastInsertRowid);
  log(id, u.id, 'created', null, 'From the CRM’s Today Calling list'); return hidden ? get(id) : absorb(get(id));
}

// one line per campaign for My Data. The counts use the same rules as the tabs there, so a count opens exactly those leads.
function byCampaign(userId, t = Date.now()) {
  return db.prepare(`SELECT COALESCE(c.id,0) id, COALESCE(c.name,'No campaign') name, SUM(l.status='new') fresh, SUM(l.status IN ${OPEN} AND l.next_attempt_at<=?) due,
    SUM(l.status='callback') callbacks, SUM(l.status IN ${OPEN}) open, SUM(l.status NOT IN ${OPEN}) closed, COUNT(*) total
    FROM leads l LEFT JOIN campaigns c ON c.id=l.campaign_id WHERE (l.assigned_user_id=? OR l.callback_user_id=?) AND COALESCE(l.is_intl,0)=0 GROUP BY COALESCE(c.id,0) ORDER BY name`).all(t, userId, userId);
}
module.exports = { create, update, form, linkCrm, fromCrm, byCampaign, phoneOf, isPhone, get };
