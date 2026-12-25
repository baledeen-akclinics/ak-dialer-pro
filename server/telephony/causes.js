// Why a call ended: network cause code (Q.850) → the result every screen, report and the CRM uses.
'use strict';
const TEXT = { 1: 'Unallocated number', 3: 'No route to number', 16: 'Normal end', 17: 'User busy', 18: 'No user responding', 19: 'No answer', 20: 'Switched off or out of coverage', 21: 'Call rejected', 22: 'Number changed', 27: 'Phone not reachable', 28: 'Invalid number format',
  31: 'Normal, unspecified', 34: 'No circuit available', 38: 'Network out of order', 41: 'Temporary network failure', 42: 'Network congestion', 44: 'Channel not available', 47: 'Resource not available', 102: 'Network timeout', 127: 'Network error' };
const RESULT = { 1: 'invalid_number', 3: 'invalid_number', 22: 'invalid_number', 28: 'invalid_number', 17: 'busy', 21: 'rejected', 34: 'network_failure', 38: 'network_failure', 41: 'network_failure', 42: 'network_failure', 44: 'network_failure', 47: 'network_failure', 102: 'network_failure', 127: 'network_failure' };
const BY = { busy: 'patient', rejected: 'patient', abandoned: 'patient', cancelled: 'agent' };   // who ended an unanswered call; anything else: the network or the dialer
const describe = code => 'Q.850 ' + code + ' ' + (TEXT[code] || 'Other reason');
// a call that was never answered. Codes not listed (0, 16, 18, 19, 20, 27 …) mean the patient did not pick up.
function unanswered(code) { const c = +code || 0, result = RESULT[c] || 'no_answer'; return { result, cause: c || null, detail: c ? describe(c) : null, by: BY[result] || 'system' }; }
// a call that was being talked on: did the network cut it, or did somebody hang up?
const networkCut = code => RESULT[+code] === 'network_failure' || +code === 27;
const hangupBy = result => BY[result] || 'system';
module.exports = { unanswered, networkCut, describe, hangupBy };
