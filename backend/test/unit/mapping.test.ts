import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from '../../src/importer/csv.ts';
import { buildImportPlan, countBySeverity, type Source, type SheetTab } from '../../src/importer/mapping.ts';

/** Build a Source from CSV text, so tests exercise the same path the CLI does. */
function source(tabs: Partial<Record<SheetTab, string>>): Source {
  const out: Source = {};
  for (const [tab, csv] of Object.entries(tabs)) {
    const parsed = parseCsv(csv);
    out[tab as SheetTab] = { rows: parsed.rows, lines: parsed.lines };
  }
  return out;
}

const CLIENTS = 'client_id,name,email,phone\nCL-001,Sharma Traders,ops@sharma.example,9876543210\n';

const errorsOf = (problems: { severity: string; message: string }[]) =>
  problems.filter((p) => p.severity === 'error').map((p) => p.message);

describe('clients', () => {
  it('maps the four columns and normalises the address', () => {
    const plan = buildImportPlan(source({
      Clients: 'client_id,name,email,phone\nCL-001,Sharma,  OPS@Sharma.Example ,9876543210\n',
    }));
    assert.deepEqual(plan.clients, [{
      clientRef: 'CL-001', name: 'Sharma', email: 'ops@sharma.example', phone: '9876543210',
    }]);
    assert.equal(countBySeverity(plan.problems).errors, 0);
  });

  it('rejects a client with no email — it can never be contacted', () => {
    const plan = buildImportPlan(source({ Clients: 'client_id,name,email,phone\nCL-1,X,,99\n' }));
    assert.equal(plan.clients.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /email is empty/);
  });

  it('rejects a malformed email rather than importing a typo', () => {
    const plan = buildImportPlan(source({
      Clients: 'client_id,name,email\nCL-1,X,ops@sharma\n',
    }));
    assert.equal(plan.clients.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /not an email/);
  });

  it('reports a duplicate client_id and points at the first occurrence', () => {
    const plan = buildImportPlan(source({
      Clients: 'client_id,name,email\nCL-1,A,a@x.co\nCL-1,B,b@x.co\n',
    }));
    assert.equal(plan.clients.length, 1);
    assert.match(errorsOf(plan.problems)[0]!, /duplicates the one on line 2/);
  });

  it('keeps a missing phone as null, not an empty string', () => {
    const plan = buildImportPlan(source({ Clients: 'client_id,name,email\nCL-1,A,a@x.co\n' }));
    assert.equal(plan.clients[0]!.phone, null);
  });
});

describe('date handling', () => {
  it('rejects DD/MM/YYYY, the format Phase 0 was already ignoring', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Compliance_Calendar:
        'compliance_id,client_id,compliance_type,due_date,status\nG1,CL-001,GSTR-3B,20/09/2026,\n',
    }));
    assert.equal(plan.complianceItems.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /not YYYY-MM-DD/);
  });

  it('rejects a date that does not exist instead of rolling it over', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Compliance_Calendar:
        'compliance_id,client_id,compliance_type,due_date\nG1,CL-001,GSTR-3B,2026-02-31\n',
    }));
    assert.equal(plan.complianceItems.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /not a real date/);
  });
});

describe('compliance calendar', () => {
  const csv = 'compliance_id,client_id,compliance_type,due_date,status,reminder_count,last_reminder_date\n'
    + 'GST-CL001-2026-08,CL-001,GSTR-3B,2026-09-20,,2,2026-09-13\n';

  it('derives the period from the due date and carries the reminder state across', () => {
    const plan = buildImportPlan(source({ Clients: CLIENTS, Compliance_Calendar: csv }));
    assert.deepEqual(plan.complianceItems, [{
      clientRef: 'CL-001',
      filingType: 'GSTR-3B',
      period: '2026-09',
      dueDate: '2026-09-20',
      status: 'open',
      reminderCount: 2,
      lastReminderAt: '2026-09-13T00:00:00.000Z',
    }]);
  });

  it('treats status Filed as filed', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Compliance_Calendar: 'compliance_id,client_id,compliance_type,due_date,status\n'
        + 'G1,CL-001,GSTR-3B,2026-09-20,Filed\n',
    }));
    assert.equal(plan.complianceItems[0]!.status, 'filed');
  });

  it('refuses a row whose client_id is not in the Clients tab', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Compliance_Calendar: 'compliance_id,client_id,compliance_type,due_date\n'
        + 'G1,CL-999,GSTR-3B,2026-09-20\n',
    }));
    assert.equal(plan.complianceItems.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /does not appear in the Clients tab/);
  });

  it('catches two filings of the same type in one period, which the new unique key forbids', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Compliance_Calendar: 'compliance_id,client_id,compliance_type,due_date\n'
        + 'G1,CL-001,GSTR-3B,2026-09-20\nG2,CL-001,GSTR-3B,2026-09-24\n',
    }));
    assert.equal(plan.complianceItems.length, 1);
    assert.match(errorsOf(plan.problems)[0]!, /a second GSTR-3B for CL-001 in 2026-09/);
  });

  it('allows the same filing type in different periods', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Compliance_Calendar: 'compliance_id,client_id,compliance_type,due_date\n'
        + 'G1,CL-001,GSTR-3B,2026-09-20\nG2,CL-001,GSTR-3B,2026-10-20\n',
    }));
    assert.equal(plan.complianceItems.length, 2);
    assert.equal(countBySeverity(plan.problems).errors, 0);
  });
});

describe('documents', () => {
  it('carries follow-up state across so a migrated chase does not restart at zero', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,requested_date,status,'
        + 'followup_count,last_followup_date,received_date\n'
        + 'D1,CL-001,GSTR-3B,Sales register,2026-08-01,Pending,3,2026-08-10,\n',
    }));
    assert.deepEqual(plan.documents[0], {
      clientRef: 'CL-001',
      complianceType: 'GSTR-3B',
      name: 'Sales register',
      status: 'pending',
      attempts: 3,
      requestedAt: '2026-08-01T00:00:00.000Z',
      lastFollowupAt: '2026-08-10T00:00:00.000Z',
      receivedAt: null,
    });
  });

  it('falls back to requested_date when Received has no received_date, and says so', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,requested_date,status,received_date\n'
        + 'D1,CL-001,GSTR-3B,Bank statement,2026-08-01,Received,\n',
    }));
    const doc = plan.documents[0]!;
    assert.equal(doc.status, 'received');
    assert.equal(doc.receivedAt, '2026-08-01T00:00:00.000Z');
    const warnings = plan.problems.filter((p) => p.severity === 'warning');
    assert.match(warnings[0]!.message, /no received_date/);
  });

  it('refuses a Received row with no usable date at all', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,status\n'
        + 'D1,CL-001,GSTR-3B,Bank statement,Received\n',
    }));
    assert.equal(plan.documents.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /neither received_date nor requested_date/);
  });

  it('treats an unrecognised status as pending and warns', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,status\n'
        + 'D1,CL-001,GSTR-3B,Ledger,Chasing\n',
    }));
    assert.equal(plan.documents[0]!.status, 'pending');
    assert.equal(countBySeverity(plan.problems).warnings, 1);
  });

  it('stalls a chase Phase 0 had already exhausted, rather than sending another', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,requested_date,status,'
        + 'followup_count,last_followup_date\n'
        + 'D1,CL-001,GSTR-3B,Sales register,2026-06-01,Pending,7,2026-08-20\n',
    }));
    const doc = plan.documents[0]!;
    assert.equal(doc.status, 'stalled');
    assert.equal(doc.attempts, 7, 'the history is kept; only the status changes');
    assert.equal(doc.receivedAt, null);
    assert.match(
      plan.problems.find((p) => p.field === 'followup_count')!.message,
      /chased 7 times with no reply/,
    );
  });

  it('leaves a chase with attempts still to spend as pending', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,status,followup_count\n'
        + 'D1,CL-001,GSTR-3B,Sales register,Pending,3\n',
    }));
    assert.equal(plan.documents[0]!.status, 'pending');
    assert.equal(countBySeverity(plan.problems).warnings, 0);
  });

  it('does not stall a received document, however many times it was chased first', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,status,followup_count,'
        + 'received_date\n'
        + 'D1,CL-001,GSTR-3B,Sales register,Received,9,2026-08-10\n',
    }));
    assert.equal(plan.documents[0]!.status, 'received');
  });

  it('defaults a blank compliance_type rather than dropping the row', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,status\n'
        + 'D1,CL-001,,Ledger,Pending\n',
    }));
    assert.equal(plan.documents[0]!.complianceType, 'General');
  });
});

describe('invoices', () => {
  it('cleans a formatted amount into something numeric(14,2) accepts', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Invoices: 'invoice_id,client_id,amount,currency,due_date,status,escalated\n'
        + 'INV-1,CL-001,"₹ 12,500.00",INR,2026-09-01,,Yes\n',
    }));
    assert.equal(plan.invoices[0]!.amount, '12500.00');
    assert.equal(plan.invoices[0]!.escalated, true);
  });

  it('rejects an amount that is not a number', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Invoices: 'invoice_id,client_id,amount,due_date\nINV-1,CL-001,to be decided,2026-09-01\n',
    }));
    assert.equal(plan.invoices.length, 0);
    assert.match(errorsOf(plan.problems)[0]!, /not an amount/);
  });

  it('approximates a payment date for a Paid row, since Phase 0 never recorded one', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Invoices: 'invoice_id,client_id,amount,due_date,status,last_reminder_date\n'
        + 'INV-1,CL-001,5000,2026-09-01,Paid,2026-09-05\n',
    }));
    assert.equal(plan.invoices[0]!.status, 'paid');
    assert.equal(plan.invoices[0]!.paidAt, '2026-09-05T00:00:00.000Z');
    assert.match(
      plan.problems.find((p) => p.severity === 'warning')!.message,
      /no payment date recorded/,
    );
  });

  it('defaults the currency to INR', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Invoices: 'invoice_id,client_id,amount,due_date\nINV-1,CL-001,5000,2026-09-01\n',
    }));
    assert.equal(plan.invoices[0]!.currency, 'INR');
  });

  it('rejects a duplicate invoice_id', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Invoices: 'invoice_id,client_id,amount,due_date\n'
        + 'INV-1,CL-001,5000,2026-09-01\nINV-1,CL-001,6000,2026-10-01\n',
    }));
    assert.equal(plan.invoices.length, 1);
    assert.match(errorsOf(plan.problems)[0]!, /appears twice/);
  });
});

describe('leads', () => {
  it('maps Phase 0 statuses onto the new vocabulary', () => {
    const plan = buildImportPlan(source({
      Leads: 'lead_id,name,email,status,followup_attempts\n'
        + 'L1,A,a@x.co,Cold-Closed,4\nL2,B,b@x.co,Converted,1\n',
    }));
    assert.deepEqual(plan.leads.map((l) => l.status), ['cold_closed', 'converted']);
    assert.equal(plan.leads[0]!.attempts, 4);
  });

  it('resolves the Phase 0 duplicate-lead artefact: newest stays open, older becomes lost', () => {
    const plan = buildImportPlan(source({
      Leads: 'lead_id,name,email,status,created_at,notes\n'
        + 'L1,A,dup@x.co,New,2026-08-01,first enquiry\n'
        + 'L2,A,dup@x.co,New,2026-08-20,second enquiry\n',
    }));
    // Both rows survive — the enquiry text is the valuable part — but only one is open,
    // which is what the partial unique index requires.
    assert.equal(plan.leads.length, 2);
    const open = plan.leads.filter((l) => l.status === 'new');
    assert.equal(open.length, 1);
    assert.equal(open[0]!.notes, 'second enquiry');
    const lost = plan.leads.filter((l) => l.status === 'lost');
    assert.equal(lost[0]!.notes, 'first enquiry');
    assert.equal(lost[0]!.followupDate, null);
    assert.match(
      plan.problems.find((p) => p.severity === 'warning')!.message,
      /more than one open lead row/,
    );
  });

  it('keeps the older row open if it is the newer one that is listed second', () => {
    const plan = buildImportPlan(source({
      Leads: 'lead_id,email,status,created_at,notes\n'
        + 'L1,dup@x.co,New,2026-08-20,newer\nL2,dup@x.co,New,2026-08-01,older\n',
    }));
    const open = plan.leads.filter((l) => l.status === 'new');
    assert.equal(open.length, 1);
    assert.equal(open[0]!.notes, 'newer');
  });

  it('leaves several closed leads for one address alone — that is legitimate history', () => {
    const plan = buildImportPlan(source({
      Leads: 'lead_id,email,status\nL1,x@x.co,Lost\nL2,x@x.co,Lost\nL3,x@x.co,Converted\n',
    }));
    assert.equal(plan.leads.length, 3);
    assert.equal(countBySeverity(plan.problems).warnings, 0);
  });

  it('warns on an unknown status instead of dropping the lead', () => {
    const plan = buildImportPlan(source({ Leads: 'lead_id,email,status\nL1,x@x.co,Warm\n' }));
    assert.equal(plan.leads[0]!.status, 'new');
    assert.equal(countBySeverity(plan.problems).warnings, 1);
  });

  it('carries lead_id through, because it is the only key a closed lead has', () => {
    const plan = buildImportPlan(source({
      Leads: 'lead_id,email,status\nL1,a@x.co,Lost\nL2,b@x.co,New\n',
    }));
    assert.deepEqual(plan.leads.map((l) => l.sourceRef), ['L1', 'L2']);
  });

  it('warns when lead_id is missing, since a re-import would then duplicate the row', () => {
    const plan = buildImportPlan(source({ Leads: 'lead_id,email,status\n,x@x.co,Lost\n' }));
    assert.equal(plan.leads[0]!.sourceRef, null);
    assert.match(
      plan.problems.find((p) => p.field === 'lead_id')!.message,
      /re-importing this file would add a second copy/,
    );
  });

  it('rejects a repeated lead_id — it is the unique key the importer upserts on', () => {
    const plan = buildImportPlan(source({
      Leads: 'lead_id,email,status\nL1,a@x.co,Lost\nL1,b@x.co,Lost\n',
    }));
    assert.equal(plan.leads.length, 1);
    const problem = plan.problems.find((p) => p.severity === 'error')!;
    assert.match(problem.message, /duplicates the one on line 2/);
  });
});

describe('query log', () => {
  it('becomes two messages: the question in, the answer out', () => {
    const plan = buildImportPlan(source({
      Query_Log: 'log_id,client_id,email,channel,query_text,ai_response,timestamp\n'
        + 'Q1,CL-001,ops@sharma.example,Email,When is GST due?,The 20th.,2026-08-15T10:30:00Z\n',
    }));
    assert.equal(plan.messages.length, 2);
    assert.deepEqual(plan.messages.map((m) => m.direction), ['inbound', 'outbound']);
    assert.equal(plan.messages[0]!.body, 'When is GST due?');
    assert.equal(plan.messages[1]!.status, 'sent');
    assert.equal(plan.messages[1]!.sentAt, '2026-08-15T10:30:00.000Z');
  });

  it('imports a question with no answer as one message', () => {
    const plan = buildImportPlan(source({
      Query_Log: 'log_id,email,query_text,ai_response,timestamp\n'
        + 'Q1,a@x.co,unanswered?,,2026-08-15\n',
    }));
    assert.equal(plan.messages.length, 1);
    assert.equal(plan.messages[0]!.direction, 'inbound');
  });
});

describe('error log', () => {
  it('keeps the Phase 0 identifiers in the payload so a re-import can dedupe', () => {
    const plan = buildImportPlan(source({
      Error_Log: 'error_id,workflow_name,node_name,error_message,timestamp\n'
        + 'E1,CA Firm Automation,Send Email - Document Request,SMTP auth failed,2026-08-15\n',
    }));
    assert.deepEqual(plan.errors[0], {
      source: 'Send Email - Document Request',
      message: 'SMTP auth failed',
      payload: { phase0_error_id: 'E1', workflow_name: 'CA Firm Automation' },
      occurredAt: '2026-08-15T00:00:00.000Z',
    });
  });
});

/**
 * The header rows below are copied verbatim from sheet_template/*.csv — the tabs Phase 0
 * actually creates. Every other test in this file uses a reduced header set, which means
 * none of them would notice a column being read under the wrong name. The extra columns
 * here are the point: Compliance_Calendar, Documents_Tracker and Invoices all carry a
 * denormalised client_name/email/phone that the importer must ignore in favour of the
 * Clients tab, and Leads carries an `urgency` column that only this layout has.
 */
describe('the real Phase 0 sheet layout', () => {
  const REAL = {
    Clients: 'client_id,name,email,phone\n'
      + 'CL-001,Sharma Traders,ops@sharma.example,9876543210\n',
    Compliance_Calendar: 'compliance_id,client_id,client_name,email,phone,compliance_type,'
      + 'due_date,status,reminder_count,last_reminder_date\n'
      + 'GST-CL001-2026-09,CL-001,Sharma Traders,stale@old.example,999,GSTR-3B,2026-09-20,,2,'
      + '2026-09-13\n',
    Documents_Tracker: 'doc_id,client_id,client_name,email,phone,compliance_type,document_name,'
      + 'requested_date,status,followup_count,last_followup_date,received_date\n'
      + 'D1,CL-001,Sharma Traders,stale@old.example,999,GSTR-3B,Sales register,2026-08-01,'
      + 'Pending,3,2026-08-14,\n',
    Invoices: 'invoice_id,client_id,client_name,email,phone,amount,currency,due_date,status,'
      + 'reminder_count,last_reminder_date,escalated\n'
      + 'INV-1,CL-001,Sharma Traders,stale@old.example,999,"₹ 12,500.00",INR,2026-08-15,,2,'
      + '2026-08-08,No\n',
    Leads: 'lead_id,name,email,phone,source,status,requirement,urgency,followup_date,'
      + 'followup_attempts,created_at,notes\n'
      + 'L1,Anil,anil@lead.example,,Email,New,GST registration,High,2026-08-25,1,2026-08-18,'
      + 'wants GST reg\n',
    Query_Log: 'log_id,client_id,email,channel,query_text,ai_response,timestamp\n'
      + 'Q1,CL-001,ops@sharma.example,Email,When is GST due?,The 20th.,2026-08-15T10:30:00Z\n',
    Error_Log: 'error_id,workflow_name,node_name,error_message,timestamp\n'
      + 'E1,CA Firm Automation,Send Email,SMTP auth failed,2026-08-15\n',
  };

  it('maps one row of every tab with no errors and no warnings', () => {
    const plan = buildImportPlan(source(REAL));
    assert.deepEqual(countBySeverity(plan.problems), { errors: 0, warnings: 0 });
    assert.deepEqual(
      [plan.clients.length, plan.complianceItems.length, plan.documents.length,
        plan.invoices.length, plan.leads.length, plan.messages.length, plan.errors.length],
      [1, 1, 1, 1, 1, 2, 1],
    );
  });

  it('ignores the denormalised contact columns and keeps the Clients tab authoritative', () => {
    // Phase 0 copied name/email/phone onto every row, so they went stale the moment a
    // client changed address. Importing them would migrate the stale copy.
    const plan = buildImportPlan(source(REAL));
    assert.equal(plan.clients[0]!.email, 'ops@sharma.example');
    assert.ok(
      !JSON.stringify([plan.complianceItems, plan.documents, plan.invoices])
        .includes('stale@old.example'),
      'a per-row email leaked out of Compliance/Documents/Invoices',
    );
  });

  it('reads urgency, which only this layout has', () => {
    const plan = buildImportPlan(source(REAL));
    assert.equal(plan.leads[0]!.urgency, 'high');
  });
});

describe('whole-sheet behaviour', () => {
  it('imports nothing but the valid rows and reports every problem with its line number', () => {
    const plan = buildImportPlan(source({
      Clients: 'client_id,name,email\nCL-001,Good,good@x.co\nCL-002,NoMail,\n',
      Invoices: 'invoice_id,client_id,amount,due_date\n'
        + 'INV-1,CL-001,1000,2026-09-01\nINV-2,CL-002,1000,2026-09-01\n',
    }));
    assert.equal(plan.clients.length, 1);
    // CL-002 never made it into the client list, so its invoice is orphaned and refused.
    assert.equal(plan.invoices.length, 1);
    assert.deepEqual(
      plan.problems.filter((p) => p.severity === 'error').map((p) => [p.tab, p.line]),
      [['Clients', 3], ['Invoices', 3]],
    );
  });

  it('handles an empty source without inventing problems', () => {
    const plan = buildImportPlan({});
    assert.deepEqual(plan.problems, []);
    assert.equal(plan.clients.length, 0);
  });

  it('tolerates a firm that only ever used the document-chasing branch', () => {
    const plan = buildImportPlan(source({
      Clients: CLIENTS,
      Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,requested_date,status\n'
        + 'D1,CL-001,ITR,Form 16,2026-08-01,Pending\n',
    }));
    assert.equal(countBySeverity(plan.problems).errors, 0);
    assert.equal(plan.documents.length, 1);
    assert.equal(plan.leads.length, 0);
  });
});
