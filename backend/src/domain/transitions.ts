/**
 * The status changes a *person* makes, and the mail that goes with them.
 *
 * These four operations existed as inline handler bodies in src/api/routes/entities.ts until the
 * dashboard needed them too. They are here now for the same reason `markDocumentReceived` is in
 * documents.ts and `approveMessage` is in approval.ts: each one holds a detail that two callers
 * would drift on.
 *
 *   markComplianceFiled  status and filed_at must move in one statement — `(status = 'filed') =
 *                        (filed_at IS NOT NULL)` is a CHECK constraint, so a caller that sets one
 *                        gets its write rejected.
 *   markInvoicePaid      the thank-you goes out on the *transition* only. `WHERE status =
 *                        'unpaid'` is what makes a second call a no-op, and two "we have received
 *                        your payment" emails for one payment is worse than none.
 *   requestDocument      `requested_at` is where the follow-up ladder counts from, and it moves
 *                        only when something was actually queued.
 *   openLead             once per lead, whichever door they came in by.
 *
 * Every one of them takes the transaction rather than opening its own, so the caller's tenant
 * fence (see withTenant) covers the reads, the writes and the queued mail together.
 *
 * The return shapes are `{ code, payload }` rather than thrown errors, because the two callers are
 * both HTTP routes and "this document is already received" is an outcome, not a failure.
 */
import { and, asc, eq } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { draftHoldForTenant } from '../ai/draft.ts';
import type { AiConfig } from '../config.ts';
import { clients, complianceItems, documents, invoices, leads, tenants } from '../db/schema.ts';
import { alreadyWritten } from '../email/receive.ts';
import { enqueue } from '../email/send.ts';
import {
  documentRequestDraft, leadOpenerDraft, paymentThankYouDraft,
} from '../schedule/templates.ts';

/** What one of the mail-sending operations below did, reported alongside the row it changed. */
export type MailOutcome = { queued: true; id: string } | { queued: false; reason: string };

const mailOutcome = (
  result: { queued: true; id: string } | { queued: false; reason: string },
): MailOutcome => (result.queued
  ? { queued: true, id: result.id }
  : { queued: false, reason: result.reason });

/**
 * The two facts every message these operations send needs: whose name goes on it, and whether the
 * drafting pass gets a look at it before the queue does.
 *
 * The hold is asked per request rather than per pass, because that is the granularity a request
 * has. It is two cheap reads and no decryption — no process holding the master key for AI purposes
 * is involved, and nothing here talks to a model.
 */
export async function outboundContext(
  tx: Tx, tenantId: string, cfg: AiConfig,
): Promise<{ firmName: string; draftHoldMs: number | null }> {
  const [tenant] = await tx.select({ firmName: tenants.firmName }).from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw new Error(`tenant ${tenantId} is not visible in this transaction`);
  return {
    firmName: tenant.firmName,
    draftHoldMs: await draftHoldForTenant(tx, tenantId, cfg),
  };
}

/**
 * The due date that gives a document request its reason — the client's next open filing of the
 * type the document is for.
 *
 * Looked up rather than required in the body because the caller is usually a dashboard button on
 * a document row, which has no due date on it; and returned as null rather than guessed when
 * there is no matching filing, because documentRequestDraft says "for your GST" instead of
 * inventing a deadline. A date in a client-facing message is never synthesised here: it is either
 * a row in compliance_items or it is absent.
 */
export async function nextDueDateFor(
  tx: Tx, tenantId: string, clientId: string, filingType: string,
): Promise<string | null> {
  const [item] = await tx.select({ dueDate: complianceItems.dueDate }).from(complianceItems)
    .where(and(
      eq(complianceItems.tenantId, tenantId),
      eq(complianceItems.clientId, clientId),
      eq(complianceItems.filingType, filingType),
      eq(complianceItems.status, 'open'),
    ))
    .orderBy(asc(complianceItems.dueDate))
    .limit(1);
  return item?.dueDate ?? null;
}

/**
 * Mark a filing filed.
 *
 * Idempotent, and the `WHERE status = 'open'` is what makes it so: a second call updates nothing
 * and the existing row comes back with its original `filed_at`, rather than the timestamp being
 * moved to whenever somebody clicked again.
 *
 * Returns null only when the row is not visible in this transaction — which under RLS is the same
 * answer for "no such id" and "another firm's filing", and correctly so.
 */
export async function markComplianceFiled(
  tx: Tx, id: string, at: Date,
): Promise<typeof complianceItems.$inferSelect | null> {
  const updated = await tx.update(complianceItems)
    .set({ status: 'filed', filedAt: at })
    .where(and(eq(complianceItems.id, id), eq(complianceItems.status, 'open')))
    .returning();
  if (updated[0]) return updated[0];
  const current = await tx.select().from(complianceItems).where(eq(complianceItems.id, id)).limit(1);
  return current[0] ?? null;
}

/**
 * Record an invoice as paid, and thank the client for it.
 *
 * The acknowledgement is sent only on the transition, never on a repeat call: the `WHERE status =
 * 'unpaid'` on the update is what makes that true, and a second call finds nothing to update and
 * reports `thankYou: null`.
 *
 * It threads under `invoice:<id>`, so it lands in the same conversation as the reminders that
 * preceded it. That is deliberate — it is the message that closes the thread the firm has been
 * chasing in, and it reads as an answer rather than as fresh correspondence.
 */
export async function markInvoicePaid(
  tx: Tx, tenantId: string, id: string, at: Date,
  opts: { notify: boolean; ai: AiConfig },
): Promise<{ row: typeof invoices.$inferSelect | null; thankYou: MailOutcome | null }> {
  const updated = await tx.update(invoices)
    .set({ status: 'paid', paidAt: at, escalated: false })
    .where(and(eq(invoices.id, id), eq(invoices.status, 'unpaid')))
    .returning();

  const invoice = updated[0];
  if (!invoice) {
    const current = await tx.select().from(invoices).where(eq(invoices.id, id)).limit(1);
    return { row: current[0] ?? null, thankYou: null };
  }
  if (!opts.notify) return { row: invoice, thankYou: null };

  const [client] = await tx.select({ name: clients.name, email: clients.email })
    .from(clients).where(eq(clients.id, invoice.clientId));
  if (!client) {
    // The invoice is paid either way; that fact does not depend on our being able to write.
    return { row: invoice, thankYou: { queued: false, reason: 'no client visible to this tenant' } };
  }

  const ctx = await outboundContext(tx, tenantId, opts.ai);
  const draft = paymentThankYouDraft({
    firmName: ctx.firmName,
    clientName: client.name,
    invoiceRef: invoice.invoiceRef,
    amount: invoice.amount,
    currency: invoice.currency,
  });
  const result = await enqueue(tx, tenantId, {
    contact: client.email,
    subject: draft.subject,
    body: draft.body,
    entityRef: `invoice:${invoice.id}`,
    ...(draft.ai === undefined ? {} : { ai: draft.ai }),
    draftHoldMs: ctx.draftHoldMs,
  }, at);

  return { row: invoice, thankYou: mailOutcome(result) };
}

/**
 * Ask a client for a document. The first message in a chase, and the one that starts the thread
 * every follow-up hangs from.
 *
 * Two side effects beyond the mail, and both matter more than they look:
 *
 *   `entity_ref = document:<id>`  is what makes a reply with an attachment resolvable to *this*
 *                                document rather than to "something the client sent". That is the
 *                                whole of Phase 2's receipt detection, and it is why the request
 *                                is per document instead of one mail listing five.
 *   `requested_at = at`          is where the follow-up ladder counts from
 *                                (`documentChase.ts`: `since = lastFollowupAt ?? requestedAt`).
 *                                The column defaults to row creation, so a document imported in
 *                                January and requested in March would otherwise be two months
 *                                overdue for its first follow-up the moment it was asked for.
 */
export async function requestDocument(
  tx: Tx, tenantId: string, id: string, at: Date,
  opts: { ai: AiConfig; dueDate?: string | null },
): Promise<{ code: number; payload: Record<string, unknown> }> {
  const [doc] = await tx.select({
    id: documents.id,
    name: documents.name,
    complianceType: documents.complianceType,
    clientId: documents.clientId,
    status: documents.status,
  }).from(documents).where(eq(documents.id, id));
  if (!doc) return { code: 404, payload: { error: 'not found' } };
  if (doc.status !== 'pending') {
    return { code: 409, payload: { error: `document is ${doc.status}; there is nothing to request` } };
  }

  const [client] = await tx.select({ name: clients.name, email: clients.email })
    .from(clients).where(eq(clients.id, doc.clientId));
  if (!client) {
    return { code: 409, payload: { error: 'the document has no client visible to this tenant' } };
  }

  const ctx = await outboundContext(tx, tenantId, opts.ai);
  const draft = documentRequestDraft({
    firmName: ctx.firmName,
    clientName: client.name,
    documentName: doc.name,
    complianceType: doc.complianceType,
    dueDate: opts.dueDate !== undefined
      ? opts.dueDate
      : await nextDueDateFor(tx, tenantId, doc.clientId, doc.complianceType),
  });

  const result = await enqueue(tx, tenantId, {
    contact: client.email,
    subject: draft.subject,
    body: draft.body,
    entityRef: `document:${doc.id}`,
    ...(draft.ai === undefined ? {} : { ai: draft.ai }),
    draftHoldMs: ctx.draftHoldMs,
  }, at);

  // Only when something is actually going out. A request refused by the rate limit has not been
  // made, and restarting the ladder from now would silently push the first follow-up a week out
  // for a message the client never received.
  if (result.queued) {
    await tx.update(documents).set({ requestedAt: at }).where(eq(documents.id, doc.id));
  }

  return {
    code: result.queued ? 201 : 202,
    payload: { data: { id: doc.id }, mail: mailOutcome(result) },
  };
}

/**
 * Write to a lead who came in some way other than by email — a website form, a phone call
 * somebody typed up. The email edition's replacement for Phase 0's WhatsApp opener.
 *
 * Once per lead, and 409 rather than a second copy. `lead_opener` and `lead_reply` are the same
 * acknowledgement arriving by two different doors (see `alreadyWritten`), so a prospect who fills
 * in the form and then emails the firm gets one of them, not both. Which one they got is in
 * `messages.draft_kind`.
 */
export async function openLead(
  tx: Tx, tenantId: string, id: string, opts: { ai: AiConfig },
): Promise<{ code: number; payload: Record<string, unknown> }> {
  const [lead] = await tx.select({
    id: leads.id,
    name: leads.name,
    email: leads.email,
    status: leads.status,
    requirement: leads.requirement,
    notes: leads.notes,
  }).from(leads).where(eq(leads.id, id));
  if (!lead) return { code: 404, payload: { error: 'not found' } };
  if (!['new', 'qualifying'].includes(lead.status)) {
    return { code: 409, payload: { error: `lead is ${lead.status}; not writing to them` } };
  }

  const entityRef = `lead:${lead.id}`;
  const written = await alreadyWritten(tx, tenantId, entityRef, ['lead_opener', 'lead_reply']);
  if (written) {
    return {
      code: 409,
      payload: { error: 'this lead has already been acknowledged', data: { id: written } },
    };
  }

  // The lead's own words, in the order classify.ts reads them, and bounded for the same reason:
  // this string ends up in a prompt sent to a third party.
  const enquiry = [lead.notes ?? '', lead.requirement ?? '']
    .filter((p) => p.trim() !== '').join('\n\n').slice(0, 4000);

  const ctx = await outboundContext(tx, tenantId, opts.ai);
  const draft = leadOpenerDraft({ firmName: ctx.firmName, leadName: lead.name, enquiry });
  const result = await enqueue(tx, tenantId, {
    contact: lead.email,
    subject: draft.subject,
    body: draft.body,
    entityRef,
    // No `ai` when the lead told us nothing: there is nothing for the model to work from, and
    // omitting it also declines the hold, so the opener goes out on the next pass. A row with an
    // unvalidatable `draft_input` would sit in the drafting index instead.
    ...(draft.ai === undefined || enquiry === '' ? {} : { ai: draft.ai }),
    draftHoldMs: ctx.draftHoldMs,
  });

  return {
    code: result.queued ? 201 : 202,
    payload: { data: { id: lead.id }, mail: mailOutcome(result) },
  };
}
