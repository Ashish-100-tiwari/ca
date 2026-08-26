// Tests the two pieces of logic added for email-only mode:
//   1. the inbound parser's auto-reply / loop guard
//   2. the daily branches' email-presence filter
// Run: node test_email_guards.js
const fs = require('fs');

const wf = JSON.parse(fs.readFileSync('CA_Firm_Automation_email_only.json', 'utf8'));
const byName = Object.fromEntries(wf.nodes.map((n) => [n.name, n]));

function runCode(nodeName, $json, inputAll) {
  const code = byName[nodeName].parameters.jsCode;
  const $input = { all: () => (inputAll || []).map((j) => ({ json: j })) };
  const $now = {
    plus: () => ({ toFormat: () => '2026-01-01' }),
    toISO: () => '2026-01-01T00:00:00Z',
  };
  return new Function('$json', '$input', '$now', code)($json, $input, $now);
}

let pass = 0,
  fail = 0;
function check(label, cond) {
  if (cond) { pass++; } else { fail++; console.log('  FAIL:', label); }
}

// ---------------------------------------------- 1. inbound parser loop guard
const PARSE = 'Parse Email Sender & Body';
// Read the firm address out of the node itself, so this suite works against both
// the template and a configured copy.
const FIRM = (byName[PARSE].parameters.jsCode.match(
  /const FIRM_EMAIL = '([^']*)'/
) || [, ''])[1];
if (!FIRM) { console.log('could not find FIRM_EMAIL in the parser'); process.exit(1); }

console.log('inbound parser — should PROCESS:');
const good = [
  ['plain string from', { from: 'Ravi Kumar <ravi@client.co.in>', subject: 'GST query', text: 'Hi' }],
  ['object from (mailparser)', {
    from: { value: [{ address: 'anita@client.com' }], text: 'Anita <anita@client.com>' },
    subject: 'Need help', text: 'Query',
  }],
  ['headers array fallback', {
    headers: [{ name: 'From', value: 'x@y.com' }, { name: 'Subject', value: 'Hello' }],
  }],
  ['headers object fallback', { headers: { From: 'a@b.com', Subject: 'Hi' } }],
  ['auto-submitted: no is fine', {
    from: 'c@d.com', subject: 'Q', headers: { 'Auto-Submitted': 'no' },
  }],
];
for (const [label, input] of good) {
  const out = runCode(PARSE, input, []);
  check(label + ' -> 1 item', out.length === 1 && !!out[0].json.sender_email);
  if (out.length === 1) console.log('    ok:', label, '->', out[0].json.sender_email);
}

console.log('inbound parser — should SKIP (loop / noise):');
const bad = [
  ['our own address', { from: FIRM, subject: 'Reminder' }],
  ['our own address, different case', { from: FIRM.toUpperCase(), subject: 'x' }],
  ['no-reply sender', { from: 'no-reply@bank.com', subject: 'Statement' }],
  ['noreply variant', { from: 'noreply@portal.gov.in', subject: 'Ack' }],
  ['do-not-reply variant', { from: 'do-not-reply@x.com', subject: 'Ack' }],
  ['mailer-daemon bounce', { from: 'MAILER-DAEMON@google.com', subject: 'Failure' }],
  ['auto-submitted header', {
    from: 'a@b.com', subject: 'Re: x', headers: { 'Auto-Submitted': 'auto-replied' },
  }],
  ['list-id header', { from: 'a@b.com', subject: 'Digest', headers: { 'List-Id': '<l.x.com>' } }],
  ['list-unsubscribe header', {
    from: 'a@b.com', subject: 'News', headers: { 'List-Unsubscribe': '<mailto:u@x>' },
  }],
  ['precedence bulk', { from: 'a@b.com', subject: 'Promo', headers: { Precedence: 'bulk' } }],
  ['out of office subject', { from: 'a@b.com', subject: 'Out of Office: away till Monday' }],
  ['automatic reply subject', { from: 'a@b.com', subject: 'Automatic reply: leave' }],
  ['undeliverable subject', { from: 'a@b.com', subject: 'Undeliverable: your message' }],
  ['no sender at all', { subject: 'orphan' }],
];
for (const [label, input] of bad) {
  const out = runCode(PARSE, input, []);
  check(label + ' -> skipped', out.length === 0);
  if (out.length === 0) console.log('    ok, skipped:', label);
}

// -------------------------------------------------- 2. email-presence filters
console.log('daily branches — rows without a usable email must not be sent:');
const today = new Date().toISOString().slice(0, 10);
const cases = [
  ['Compute Days Until Due & Filter', [
    { compliance_id: 'C1', due_date: today, status: 'Pending', email: 'a@b.com' },
    { compliance_id: 'C2', due_date: today, status: 'Pending', email: '' },
    { compliance_id: 'C3', due_date: today, status: 'Pending', email: 'not-an-email' },
    { compliance_id: 'C4', due_date: today, status: 'Pending' },
  ], ['C1']],
  ['Compute Pending Docs Needing Followup', [
    { doc_id: 'D1', status: 'Pending', requested_date: '2020-01-01', email: 'a@b.com' },
    { doc_id: 'D2', status: 'Pending', requested_date: '2020-01-01', email: '  ' },
    { doc_id: 'D3', status: 'Pending', requested_date: '2020-01-01', email: 'x@y' },
  ], ['D1']],
  ['Compute Leads Needing Followup', [
    { lead_id: 'L1', status: 'New', followup_date: '2020-01-01', email: 'a@b.com' },
    { lead_id: 'L2', status: 'New', followup_date: '2020-01-01', email: '' },
    { lead_id: 'L3', status: 'Cold-Closed', followup_date: '2020-01-01', email: 'a@b.com' },
  ], ['L1']],
  ['Compute Invoice Reminder Stage', [
    { invoice_id: 'I1', status: 'Unpaid', due_date: today, email: 'a@b.com' },
    { invoice_id: 'I2', status: 'Unpaid', due_date: today, email: '' },
    { invoice_id: 'I3', status: 'Paid', due_date: today, email: 'a@b.com' },
  ], ['I1']],
];
for (const [node, rows, expected] of cases) {
  const out = runCode(node, {}, rows).map(
    (r) => r.json.compliance_id || r.json.doc_id || r.json.lead_id || r.json.invoice_id
  );
  check(node, JSON.stringify(out) === JSON.stringify(expected));
  console.log('    ', node, '->', JSON.stringify(out), 'expected', JSON.stringify(expected));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
