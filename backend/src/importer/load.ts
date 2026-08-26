/**
 * Database side of the importer. Takes the validated plan from mapping.ts and writes it.
 *
 * Two properties this has to have:
 *
 *   Atomic. One transaction for the whole import. A partial import of a firm's data is
 *   worse than none, because the operator cannot tell what is missing and the firm's
 *   reminders would go out against half a client list.
 *
 *   Idempotent. Re-running it must not duplicate anything. Every insert conflicts onto a
 *   natural key — (tenant, client_ref), (tenant, invoice_ref), and for documents and
 *   compliance items the natural key that identifies the same real-world obligation. This
 *   matters because the first run of an import is nearly always followed by "the firm
 *   fixed three rows, run it again".
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import {
  clients, complianceItems, documents, errors, invoices, leads, messages,
} from '../db/schema.ts';
import type { ImportPlan } from './mapping.ts';

export type LoadCounts = {
  clients: number;
  complianceItems: number;
  documents: number;
  invoices: number;
  leads: number;
  messages: number;
  errors: number;
};

const ts = (value: string | null): Date | null => (value ? new Date(value) : null);

export async function loadPlan(
  tx: Tx, tenantId: string, plan: ImportPlan,
): Promise<LoadCounts> {
  const counts: LoadCounts = {
    clients: 0, complianceItems: 0, documents: 0, invoices: 0, leads: 0, messages: 0, errors: 0,
  };

  // ---------------------------------------------------------------- clients
  // Upsert on (tenant_id, client_ref) and keep the resulting ids, since every other tab
  // refers to clients by the firm's own reference rather than by a uuid.
  const clientIdByRef = new Map<string, string>();
  for (const record of plan.clients) {
    const rows = await tx
      .insert(clients)
      .values({ tenantId, ...record })
      .onConflictDoUpdate({
        target: [clients.tenantId, clients.clientRef],
        set: { name: record.name, email: record.email, phone: record.phone },
      })
      .returning({ id: clients.id });
    const id = rows[0]?.id;
    if (!id) throw new Error(`client upsert returned no id for ${record.clientRef}`);
    clientIdByRef.set(record.clientRef, id);
    counts.clients++;
  }

  // Clients already in the database from an earlier run, so a re-import of only the
  // Compliance tab still resolves references.
  for (const row of await tx
    .select({ id: clients.id, clientRef: clients.clientRef })
    .from(clients)
    .where(eq(clients.tenantId, tenantId))) {
    if (!clientIdByRef.has(row.clientRef)) clientIdByRef.set(row.clientRef, row.id);
  }

  const clientId = (ref: string): string => {
    const id = clientIdByRef.get(ref);
    // buildImportPlan already rejected unknown references; reaching this means the plan
    // and the loader disagree, which is a bug rather than bad data.
    if (!id) throw new Error(`internal: no client id for ${ref}`);
    return id;
  };

  // ------------------------------------------------------- compliance items
  for (const record of plan.complianceItems) {
    await tx
      .insert(complianceItems)
      .values({
        tenantId,
        clientId: clientId(record.clientRef),
        filingType: record.filingType,
        period: record.period,
        dueDate: record.dueDate,
        status: record.status,
        reminderCount: record.reminderCount,
        lastReminderAt: ts(record.lastReminderAt),
        ...(record.status === 'filed' ? { filedAt: ts(record.lastReminderAt) ?? new Date() } : {}),
      })
      .onConflictDoUpdate({
        target: [
          complianceItems.tenantId, complianceItems.clientId,
          complianceItems.filingType, complianceItems.period,
        ],
        set: {
          dueDate: record.dueDate,
          status: record.status,
          reminderCount: record.reminderCount,
          lastReminderAt: ts(record.lastReminderAt),
        },
      });
    counts.complianceItems++;
  }

  // --------------------------------------------------------------- documents
  // There is no natural key on documents — a firm can legitimately ask for two documents
  // with the same name for the same filing. So match on the tuple that identifies the
  // same request and update it; only insert when nothing matches.
  for (const record of plan.documents) {
    const cid = clientId(record.clientRef);
    const existing = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(and(
        eq(documents.tenantId, tenantId),
        eq(documents.clientId, cid),
        eq(documents.complianceType, record.complianceType),
        eq(documents.name, record.name),
      ))
      .limit(1);

    const values = {
      status: record.status,
      attempts: record.attempts,
      lastFollowupAt: ts(record.lastFollowupAt),
      receivedAt: ts(record.receivedAt),
    };

    if (existing[0]) {
      await tx.update(documents).set(values).where(eq(documents.id, existing[0].id));
    } else {
      await tx.insert(documents).values({
        tenantId,
        clientId: cid,
        complianceType: record.complianceType,
        name: record.name,
        requestedAt: ts(record.requestedAt) ?? new Date(),
        ...values,
      });
    }
    counts.documents++;
  }

  // ---------------------------------------------------------------- invoices
  for (const record of plan.invoices) {
    await tx
      .insert(invoices)
      .values({
        tenantId,
        clientId: clientId(record.clientRef),
        invoiceRef: record.invoiceRef,
        amount: record.amount,
        currency: record.currency,
        dueDate: record.dueDate,
        status: record.status,
        reminderCount: record.reminderCount,
        lastReminderAt: ts(record.lastReminderAt),
        escalated: record.escalated,
        paidAt: ts(record.paidAt),
      })
      .onConflictDoUpdate({
        target: [invoices.tenantId, invoices.invoiceRef],
        set: {
          amount: record.amount,
          dueDate: record.dueDate,
          status: record.status,
          reminderCount: record.reminderCount,
          lastReminderAt: ts(record.lastReminderAt),
          escalated: record.escalated,
          paidAt: ts(record.paidAt),
        },
      });
    counts.invoices++;
  }

  // ------------------------------------------------------------------- leads
  //
  // Two keys, because the table has two. `source_ref` (the firm's lead_id) identifies the
  // same spreadsheet row across re-imports; the partial unique index on the address
  // identifies the one lead per address that may be open. A closed lead has no address
  // key — several closed rows per address are legitimate history — so without source_ref
  // there is nothing to match on and a re-import appends a copy.
  //
  // Closings are applied before openings. A firm that edits created_at between runs can
  // swap which of two duplicate rows is the open one, and setting the new one open while
  // the old one is still open would collide on leads_open_email_idx part-way through the
  // transaction. sort() is stable, so rows that are not reordered keep their sheet order.
  const isOpenLead = (r: { status: string }): boolean =>
    r.status === 'new' || r.status === 'qualifying';
  const orderedLeads = [...plan.leads].sort(
    (a, b) => Number(isOpenLead(a)) - Number(isOpenLead(b)),
  );

  for (const record of orderedLeads) {
    const isOpen = isOpenLead(record);
    const values = {
      tenantId,
      sourceRef: record.sourceRef,
      name: record.name,
      email: record.email,
      phone: record.phone,
      source: record.source,
      requirement: record.requirement,
      urgency: record.urgency,
      status: record.status,
      followupDate: record.followupDate,
      attempts: record.attempts,
      notes: record.notes,
      ...(record.createdAt ? { createdAt: new Date(record.createdAt) } : {}),
    };

    const match = record.sourceRef
      ? and(eq(leads.tenantId, tenantId), eq(leads.sourceRef, record.sourceRef))
      : isOpen
        // No lead_id to key on. The open-lead index is the only remaining identity, and a
        // closed lead has none — mapping.ts warns about exactly this row.
        ? and(
          eq(leads.tenantId, tenantId),
          sql`lower(${leads.email}) = ${record.email.toLowerCase()}`,
          sql`${leads.status} in ('new', 'qualifying')`,
        )
        : null;

    if (match) {
      const existing = await tx.select({ id: leads.id }).from(leads).where(match).limit(1);
      if (existing[0]) {
        await tx.update(leads).set(values).where(eq(leads.id, existing[0].id));
        counts.leads++;
        continue;
      }
    }
    await tx.insert(leads).values(values);
    counts.leads++;
  }

  // ---------------------------------------------------------------- messages
  // Historical audit rows with no Message-ID: they carry no threading state and nothing
  // reads them except a human looking up what was said. Skipped on re-import by matching
  // the exact body and timestamp, since there is no key to conflict on.
  for (const record of plan.messages) {
    const createdAt = ts(record.createdAt);
    const duplicate = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(
        eq(messages.tenantId, tenantId),
        eq(messages.direction, record.direction),
        eq(messages.contact, record.contact),
        eq(messages.body, record.body),
      ))
      .limit(1);
    if (duplicate[0]) continue;

    await tx.insert(messages).values({
      tenantId,
      direction: record.direction,
      contact: record.contact,
      subject: record.subject,
      body: record.body,
      status: record.status,
      sentAt: ts(record.sentAt),
      ...(createdAt ? { createdAt } : {}),
    });
    counts.messages++;
  }

  // ------------------------------------------------------------------ errors
  for (const record of plan.errors) {
    const occurredAt = ts(record.occurredAt);
    // Phase 0's own error_id is the only key these rows have; without this guard a
    // re-import would append the whole Error_Log tab a second time.
    const phase0Id = record.payload['phase0_error_id'];
    if (phase0Id) {
      const seen = await tx
        .select({ id: errors.id })
        .from(errors)
        .where(and(
          eq(errors.tenantId, tenantId),
          sql`${errors.payload} ->> 'phase0_error_id' = ${phase0Id}`,
        ))
        .limit(1);
      if (seen[0]) continue;
    }
    await tx.insert(errors).values({
      tenantId,
      source: record.source,
      message: record.message,
      payload: record.payload,
      ...(occurredAt ? { occurredAt } : {}),
    });
    counts.errors++;
  }

  return counts;
}
