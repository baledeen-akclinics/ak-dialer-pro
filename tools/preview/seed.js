// Sample data for the preview: invented staff names and a believable working day up to "now".
'use strict';
const { db, setSetting, getSetting } = require('../../server/db');
require('../../server/upgrade');

let x = 20261;
const rnd = () => { x = (x * 48271) % 2147483647; return x / 2147483647; };
const pick = a => a[Math.floor(rnd() * a.length)];
const between = (a, b) => Math.round(a + rnd() * (b - a));
const pad = n => String(n).padStart(2, '0');

const FIRST = ['Aarti', 'Bhavna', 'Chetan', 'Divya', 'Esha', 'Farhan', 'Gagan', 'Hema', 'Ishaan', 'Jaspreet', 'Kavita', 'Lakshay', 'Meenal', 'Naveen', 'Ojas', 'Palak', 'Ritu', 'Sahil', 'Tanya', 'Uday'];
const LAST = ['Verma', 'Kaur', 'Malhotra', 'Rana', 'Chawla', 'Thakur', 'Dhillon', 'Bedi', 'Nair', 'Saini', 'Kapoor'];
const COMMENTS = ['Shared cost range, wants to discuss at home', 'Will send crown photos tonight', 'Asked for a weekend consultation slot', 'Comparing with another clinic', 'Interested, prefers evening calls', 'Wants to know recovery time before deciding', 'Consultation explained, will confirm tomorrow', 'Requested a call back after the 5th'];
const RESULTS = [['connected', 47], ['no_answer', 25], ['busy', 10], ['rejected', 7], ['invalid_number', 4], ['network_failure', 3], ['cancelled', 4]];
const result = () => { let r = rnd() * 100; for (const [k, w] of RESULTS) if ((r -= w) < 0) return k; return 'no_answer'; };

function seed() {
  db.exec('BEGIN');
  // one gateway, 21 SIMs: 19 national and 2 international
  setSetting('gsm_gateways', JSON.stringify([{ id: 1, name: 'GSM Gateway', ip: '192.168.1.201', ports: 21 }]));
  db.exec('DELETE FROM gsm_ports');
  for (let i = 1; i <= 21; i++) db.prepare("INSERT INTO gsm_ports(gateway,port,endpoint,enabled,intl,operator,reg_state) VALUES(1,?,?,1,?,?,'online')").run(i, 'gsm1-p' + pad(i), i > 19 ? 1 : 0, i % 2 ? 'Airtel' : 'Jio');
  // predictive dialling stays off until the SIM operator approves it in writing
  db.exec("UPDATE campaigns SET type='progressive' WHERE type='predictive'");
  if (getSetting('auth_mode')) setSetting('auth_mode', 'local_only');
  db.exec('UPDATE users SET must_change=0');
  const staff = db.prepare("SELECT id,username,role,team FROM users ORDER BY id").all(); let n = 0;
  for (const u of staff) if (u.role === 'agent') { const i = n++; db.prepare('UPDATE users SET name=? WHERE id=?').run(FIRST[i % FIRST.length] + ' ' + LAST[(i * 7 + Math.floor(i / FIRST.length)) % LAST.length], u.id); }
  db.exec("UPDATE users SET name='Ritika Anand' WHERE username='sup1'; UPDATE users SET name='Vivek Suri' WHERE username='sup2'; UPDATE users SET name='Nidhi Walia' WHERE username='sup3'; UPDATE users SET name=replace(name,' (TL)','')");
  // managers call too: give each some leads of their own
  staff.filter(u => u.role === 'manager').forEach((m, i) => db.prepare('UPDATE leads SET assigned_user_id=? WHERE id IN (SELECT id FROM leads WHERE campaign_id=2 AND assigned_user_id IS NOT NULL ORDER BY id DESC LIMIT 40 OFFSET ?)').run(m.id, i * 40));
  day(staff.filter(u => u.role === 'agent' || u.role === 'manager'));
  db.exec('COMMIT');
  return { agent: 'agent01', manager: 'tl.manya', supervisor: 'sup1', qa: 'qa1', admin: 'admin' };
}

// today's calls and agent states, from the start of the shift until now
function day(callers) {
  const now = Date.now(), d = new Date(); d.setHours(9, 30, 0, 0);
  const midnight = new Date().setHours(0, 5, 0, 0), start = Math.max(midnight, Math.min(d.getTime(), now - 4 * 3600000));
  const ev = db.prepare('INSERT INTO agent_events(user_id,state,start,end,reason,call_id,campaign_id) VALUES(?,?,?,?,?,?,?)');
  const call = db.prepare(`INSERT INTO calls(id,campaign_id,lead_id,user_id,direction,phone,start,answer,connect,end,wrap_end,ring_sec,talk_sec,hold_sec,acw_sec,queue_sec,result,status_id,comment,followup,crm_state,recording,hangup_by,extra,port)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const all = db.prepare('SELECT id,name,phone,campaign_id FROM leads ORDER BY id').all(); let seq = 0;
  const own = db.prepare('SELECT id,name,phone,campaign_id FROM leads WHERE assigned_user_id=? ORDER BY id LIMIT 90');
  for (const u of callers) {
    if (rnd() < 0.08) continue;   // on leave
    let mine = own.all(u.id); if (!mine.length) mine = all.slice(u.id * 20, u.id * 20 + 40);
    let t = start + between(0, 12) * 60000, k = 0, breaks = [between(90, 130), between(200, 250), between(360, 420)];
    const until = now - between(20, 90) * 1000;
    const add = (state, sec, reason, id, camp) => { const e = Math.min(t + sec * 1000, until); if (e > t) ev.run(u.id, state, t, e, reason || null, id || null, camp || null); t = Math.max(t, e); };
    while (t < until) {
      if (breaks.length && t > start + breaks[0] * 60000) { const w = 3 - breaks.length; breaks.shift(); add('BREAK', [between(8, 17), between(24, 34), between(6, 12)][w] * 60, ['Tea break', 'Lunch break', 'Washroom break'][w]); continue; }
      const lead = mine[k++ % mine.length], demo = ['agent01', 'tl.manya'].includes(u.username), quit = demo && k % 16 === 7, inbound = quit || rnd() < 0.12, r = quit ? 'abandoned' : inbound ? (rnd() < 0.86 ? 'connected' : pick(['abandoned', 'missed'])) : result(), id = 'P' + pad(u.id) + 'X' + String(++seq).padStart(5, '0');
      add('IDLE', between(15, 150), null, null, lead.campaign_id);
      const ring = r === 'connected' ? between(6, 22) : r === 'network_failure' || r === 'invalid_number' ? between(2, 5) : between(12, 32), s = t;
      if (s + 90000 > until) break;
      add('RING', ring, inbound ? 'inbound' : 'dialing', id, lead.campaign_id);
      const ok = r === 'connected', talk = ok ? Math.min(between(25, 420), Math.floor((until - t) / 1000) - 60) : 0, hold = ok && rnd() < 0.12 ? between(10, 50) : 0, c = t;
      let acw = 0; if (ok) { add('TALK', talk, null, id, lead.campaign_id); acw = between(25, 110); add('ACW', acw, null, id, lead.campaign_id); }
      const grade = ok ? pick([3, 3, 4, 4, 5, 5, 6, 8, 14, 16, 21]) : null, f = new Date(now + between(1, 9) * 86400000), end = ok ? c + talk * 1000 : t;
      const fu = ok && ![14, 16].includes(grade) ? `${f.getFullYear()}-${pad(f.getMonth() + 1)}-${pad(f.getDate())} ${pad(between(10, 18))}:00:00` : null, text = ok ? pick(COMMENTS) : null;
      call.run(id, inbound ? 3 : lead.campaign_id, lead.id, r === 'abandoned' ? null : u.id, inbound ? 'in' : 'out', lead.phone, s, ok ? c : null, ok ? c : null, end, ok ? end + acw * 1000 : end, ring, talk, hold, acw, inbound ? between(0, 25) : 0,
        r, grade, text, fu, ok ? (rnd() < 0.04 || demo && k % 45 === 9 ? 'missing' : 'dry_run') : null, null, ok ? pick(['agent', 'patient', 'patient']) : r === 'busy' || r === 'rejected' || r === 'abandoned' ? 'patient' : 'system', JSON.stringify({ mode: inbound ? 'inbound' : 'progressive' }), 'gsm1-p' + pad(between(1, 19)));
      if (ok) db.prepare('UPDATE leads SET grade=?, last_comment=?, followup_at=?, attempts=attempts+1 WHERE id=?').run(grade, text, fu, lead.id);
    }
  }
  // some follow-ups fall due today, so "Up next" has work in it
  const due = db.prepare('UPDATE leads SET followup_at=?, last_comment=?, grade=CASE WHEN grade IN (14,16) THEN 5 ELSE grade END WHERE id=?'), y = new Date(now), ymd = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
  for (const u of callers) for (const l of own.all(u.id).slice(-12)) due.run(`${ymd} ${pad(between(10, 18))}:${pick(['00', '30'])}:00`, pick(COMMENTS), l.id);
}
module.exports = { seed };
