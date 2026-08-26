import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { closePools, withTenant } from '../../src/db/client.ts';
import { clients, complianceItems, documents, invoices, leads } from '../../src/db/schema.ts';
import { parseCsv } from '../../src/importer/csv.ts';
import { buildImportPlan, type Source, type SheetTab } from '../../src/importer/mapping.ts';
import { loadPlan } from '../../src/importer/load.ts';
import { createTestTenant, dbSkip, dropTestTenant } from './helpers.ts';

function source(tabs: Partial<Record<SheetTab, string>>): Source {
  const out: Source = {};
  for (const [tab, csv] of Object.entries(tabs)) {
    const parsed = parseCsv(csv);
    out[tab as SheetTab] = { rows: parsed.rows, lines: parsed.lines };
  }
  return out;
}

const SHEET = {
  Clients: 'client_id,name,email,phone\n'
    + 'CL-001,Sharma Traders,ops@sharma.test.invalid,9876543210\n'
    + 'CL-002,Patel & Co,accounts@patel.test.invalid,\n',
  Compliance_Calendar: 'compliance_id,client_id,compliance_type,due_date,status,reminder_count,last_reminder_date\n'
    + 'G1,CL-001,GSTR-3B,2026-09-20,,2,2026-09-13\n'
    + 'G2,CL-002,GSTR-3B,2026-09-20,Filed,0,\n',
  Documents_Tracker: 'doc_id,client_id,compliance_type,document_name,requested_date,status,followup_count,last_followup_date,received_date\n'
    + 'D1,CL-001,GSTR-3B,Sales register,2026-08-01,Pending,3,2026-08-14,\n'
    + 'D2,CL-001,GSTR-3B,Purchase register,2026-08-01,Received,1,2026-08-05,2026-08-08\n',
  Invoices: 'invoice_id,client_id,amount,currency,due_date,status,reminder_count,escalated\n'
    + 'INV-1,CL-001,"₹ 12,500.00",INR,2026-08-15,,2,No\n',
  Leads: 'lead_id,name,email,phone,source,status,requirement,followup_date,followup_attempts,created_at,notes\n'
    + 'L1,Anil,anil@lead.test.invalid,,Email,New,GST registration,2026-08-25,1,2026-08-18,wants GST reg\n'
    // The Phase 0 duplicate artefact: same address, two open rows. One ends up lost, and a
    // lost lead has no address key — so this pair is what a re-import gets wrong.
    + 'L2,Anil K,anil@lead.test.invalid,,Email,New,GST registration,2026-08-26,0,2026-08-20,asked again\n',
  Query_Log: 'log_id,client_id,email,channel,query_text,ai_response,timestamp\n'
    + 'Q1,CL-001,ops@sharma.test.invalid,Email,When is GST due?,The 20th.,2026-08-15T10:30:00Z\n',
  Error_Log: 'error_id,workflow_name,node_name,error_message,timestamp\n'
    + 'E1,CA Firm Automation,Send Email,SMTP auth failed,2026-08-15\n',
};

describe('sheet importer end to end', { skip: dbSkip }, () => {
  let tenantId = '';

  before(async () => { tenantId = await createTestTenant('importer'); });
  after(async () => { await dropTestTenant(tenantId); await closePools(); });

  it('imports a clean Phase 0 sheet', async () => {
    const plan = buildImportPlan(source(SHEET));
    assert.equal(plan.problems.filter((p) => p.severity === 'error').length, 0);

    const counts = await withTenant(tenantId, (tx) => loadPlan(tx, tenantId, plan));
    assert.deepEqual(counts, {
      clients: 2, complianceItems: 2, documents: 2, invoices: 1, leads: 2, messages: 2, errors: 1,
    });
  });

  it('preserves follow-up state, so nothing is chased again on migration day', async () => {
    const rows = await withTenant(tenantId, (tx) =>
      tx.select().from(documents).where(eq(documents.name, 'Sales register')));
    const doc = rows[0]!;
    assert.equal(doc.attempts, 3, 'a chase at attempt 3 must not restart at 0');
    assert.equal(doc.lastFollowupAt?.toISOString(), '2026-08-14T00:00:00.000Z');
    assert.equal(doc.status, 'pending');
  });

  it('satisfies the paired status/timestamp constraints', async () => {
    const received = await withTenant(tenantId, (tx) =>
      tx.select().from(documents).where(eq(documents.name, 'Purchase register')));
    assert.equal(received[0]!.status, 'received');
    assert.ok(received[0]!.receivedAt, 'the CHECK constraint would have rejected a null here');

    const filed = await withTenant(tenantId, (tx) =>
      tx.select().from(complianceItems).where(eq(complianceItems.status, 'filed')));
    assert.equal(filed.length, 1);
  });

  it('stores money exactly', async () => {
    const rows = await withTenant(tenantId, (tx) =>
      tx.select().from(invoices).where(eq(invoices.invoiceRef, 'INV-1')));
    assert.equal(rows[0]!.amount, '12500.00');
  });

  it('is idempotent — the second run changes nothing', async () => {
    const plan = buildImportPlan(source(SHEET));
    await withTenant(tenantId, (tx) => loadPlan(tx, tenantId, plan));

    const totals = await withTenant(tenantId, async (tx) => ({
      clients: (await tx.select().from(clients)).length,
      compliance: (await tx.select().from(complianceItems)).length,
      documents: (await tx.select().from(documents)).length,
      invoices: (await tx.select().from(invoices)).length,
      leads: (await tx.select().from(leads)).length,
    }));

    assert.deepEqual(totals, { clients: 2, compliance: 2, documents: 2, invoices: 1, leads: 2 });
  });

  it('keeps leads stable across a third run — the closed ones too', async () => {
    // The regression this guards: a lost lead has no address key (several closed rows per
    // address are legitimate history), so before source_ref existed every run appended a
    // fresh copy of every closed lead. Three runs of one directory made three copies.
    const plan = buildImportPlan(source(SHEET));
    await withTenant(tenantId, (tx) => loadPlan(tx, tenantId, plan));

    const rows = await withTenant(tenantId, (tx) =>
      tx.select({ sourceRef: leads.sourceRef, status: leads.status, notes: leads.notes })
        .from(leads).orderBy(leads.sourceRef));

    assert.deepEqual(rows, [
      { sourceRef: 'L1', status: 'lost', notes: 'wants GST reg' },
      { sourceRef: 'L2', status: 'new', notes: 'asked again' },
    ]);
  });

  it('reopens a lead the firm corrected, without breaking the one-open-lead index', async () => {
    // The firm decides L1 was the real enquiry after all and swaps the created_at dates.
    // The importer must move `open` from L2 to L1 in one transaction — which means
    // applying the closing before the opening, or the two rows collide on the index.
    const swapped = buildImportPlan(source({
      ...SHEET,
      Leads: SHEET.Leads.replace('1,2026-08-18,wants', '1,2026-08-28,wants'),
    }));
    await withTenant(tenantId, (tx) => loadPlan(tx, tenantId, swapped));

    const rows = await withTenant(tenantId, (tx) =>
      tx.select({ sourceRef: leads.sourceRef, status: leads.status })
        .from(leads).orderBy(leads.sourceRef));
    assert.deepEqual(rows, [
      { sourceRef: 'L1', status: 'new' },
      { sourceRef: 'L2', status: 'lost' },
    ]);
  });

  it('applies corrections on re-import instead of duplicating rows', async () => {
    const corrected = buildImportPlan(source({
      ...SHEET,
      Clients: SHEET.Clients.replace('9876543210', '9000000000'),
      Invoices: SHEET.Invoices.replace('"₹ 12,500.00"', '13000'),
    }));
    await withTenant(tenantId, (tx) => loadPlan(tx, tenantId, corrected));

    const client = await withTenant(tenantId, (tx) =>
      tx.select().from(clients).where(eq(clients.clientRef, 'CL-001')));
    const invoice = await withTenant(tenantId, (tx) =>
      tx.select().from(invoices).where(eq(invoices.invoiceRef, 'INV-1')));
    assert.equal(client.length, 1);
    assert.equal(client[0]!.phone, '9000000000');
    assert.equal(invoice[0]!.amount, '13000.00');
  });

  it('writes a stalled document, so migration day does not resume a spent chase', async () => {
    const other = await createTestTenant('importer-stalled');
    try {
      const plan = buildImportPlan(source({
        ...SHEET,
        Documents_Tracker: SHEET.Documents_Tracker
          + 'D3,CL-002,GSTR-3B,Bank statement,2026-05-01,Pending,6,2026-08-19,\n',
      }));
      await withTenant(other, (tx) => loadPlan(tx, other, plan));

      const rows = await withTenant(other, (tx) =>
        tx.select({ name: documents.name, status: documents.status, attempts: documents.attempts })
          .from(documents).orderBy(documents.name));
      assert.deepEqual(rows, [
        { name: 'Bank statement', status: 'stalled', attempts: 6 },
        { name: 'Purchase register', status: 'received', attempts: 1 },
        { name: 'Sales register', status: 'pending', attempts: 3 },
      ]);
    } finally {
      await dropTestTenant(other);
    }
  });

  it('rolls the whole import back if any row fails', async () => {
    const other = await createTestTenant('importer-atomic');
    try {
      const plan = buildImportPlan(source(SHEET));
      // Appended after validation, so it reaches Postgres: an amount wider than
      // numeric(14,2) accepts. The clients ahead of it in the same transaction are the
      // rows that must disappear.
      plan.invoices.push({
        ...plan.invoices[0]!, invoiceRef: 'INV-BAD', amount: '999999999999999.00',
      });
      await assert.rejects(() => withTenant(other, (tx) => loadPlan(tx, other, plan)));

      const leftovers = await withTenant(other, (tx) => tx.select().from(clients));
      assert.deepEqual(leftovers, [], 'a failed import must leave nothing behind');
    } finally {
      await dropTestTenant(other);
    }
  });
});
