/**
 * The six data entities, plus the state-transition endpoints.
 *
 * Why transitions get their own routes instead of being a plain PATCH: the schema has
 * paired CHECK constraints — `(status = 'received') = (received_at IS NOT NULL)` and the
 * same for invoices — so status and its timestamp must move together or the write is
 * rejected. Rather than making every caller remember that, the pair is set here in one
 * statement. Phase 2's attachment detector and Phase 3's scheduler call these.
 *
 * Four of the routes below send mail rather than only recording a transition, and they are the
 * ones the scheduler cannot own: a document request, a lead opener, a payment acknowledgement and
 * the approval of a drafted support reply all happen when a *person* does something, not when a
 * clock reaches 9am. Each one goes through `enqueue()` for the same reasons `POST
 * /v1/messages/outbound` does, and each one carries the drafting hold so that `npm run draft` gets
 * its ten minutes to improve the wording first — see src/ai/draft.ts.
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Tx } from '../../db/client.ts';
import { draftHoldForTenant } from '../../ai/draft.ts';
import { loadAiConfig, type AiConfig } from '../../config.ts';
import {
  clients, complianceItems, documents, invoices, leads, messages, tenants,
} from '../../db/schema.ts';
import { markDocumentReceived } from '../../domain/documents.ts';
import { alreadyWritten } from '../../email/receive.ts';
import { enqueue } from '../../email/send.ts';
import {
  documentRequestDraft, leadOpenerDraft, paymentThankYouDraft,
} from '../../schedule/templates.ts';
import { registerCrud } from '../crud.ts';
import { tenantOf } from '../auth.ts';

const uuid = z.uuid();
const email = z.email();
const isoDate = z.iso.date();               // 'YYYY-MM-DD', rejects '23/08/2026'
const timestamp = z.iso.datetime({ offset: true });
const nonEmpty = z.string().trim().min(1);

/**
 * Money. Kept as a decimal string all the way to numeric(14,2) — a float would round
 * ₹0.05 into a discrepancy that shows up in a client's invoice reminder. A JSON number
 * is accepted for convenience and converted immediately; two decimal places of a value
 * under 10^12 is exactly representable, so the conversion is lossless.
 */
const money = z.union([
  z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'must be a decimal amount like "12500.00"'),
  z.number().nonnegative().max(1e12),
]).transform((v) => (typeof v === 'number' ? v.toFixed(2) : v));

/** 'document:<uuid>' — what a message or job run is about. */
export const entityRef = z.string().regex(
  /^(document|invoice|compliance|lead|client):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  'must look like "document:<uuid>"',
);

/** What one of the mail-sending routes below did, reported alongside the row it changed. */
type MailOutcome = { queued: true; id: string } | { queued: false; reason: string };

/**
 * The two facts every message these routes send needs: whose name goes on it, and whether the
 * drafting pass gets a look at it before the queue does.
 *
 * The hold is asked per request here rather than per pass, because that is the granularity a
 * request has. It is two cheap reads and no decryption — this process never holds the master key
 * for AI purposes and never talks to a model.
 */
async function outboundContext(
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
async function nextDueDateFor(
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

export function registerEntityRoutes(app: FastifyInstance): void {
  // Read once at registration. Every field has a default, so this cannot fail a boot that would
  // otherwise have succeeded, and it is only ever used to decide whether a row waits ten minutes.
  const aiCfg = loadAiConfig();

  registerCrud(app, {
    path: 'clients',
    table: clients,
    filters: ['status', 'clientRef', 'email'],
    create: z.strictObject({
      clientRef: nonEmpty,
      name: nonEmpty,
      email,
      phone: z.string().trim().optional(),
      status: z.enum(['active', 'inactive']).optional(),
    }),
    update: z.strictObject({
      name: nonEmpty.optional(),
      email: email.optional(),
      phone: z.string().trim().nullable().optional(),
      status: z.enum(['active', 'inactive']).optional(),
    }),
  });

  registerCrud(app, {
    path: 'documents',
    table: documents,
    filters: ['status', 'clientId', 'complianceType'],
    create: z.strictObject({
      clientId: uuid,
      complianceType: nonEmpty,
      name: nonEmpty,
      requestedAt: timestamp.optional(),
    }),
    update: z.strictObject({
      name: nonEmpty.optional(),
      complianceType: nonEmpty.optional(),
      // 'received' is deliberately absent: use POST /v1/documents/:id/received, which
      // sets received_at in the same statement and satisfies the CHECK constraint.
      status: z.enum(['pending', 'stalled', 'cancelled']).optional(),
      attempts: z.number().int().min(0).optional(),
      lastFollowupAt: timestamp.nullable().optional(),
    }),
  });

  registerCrud(app, {
    path: 'compliance-items',
    table: complianceItems,
    filters: ['status', 'clientId', 'filingType', 'period', 'dueDate'],
    orderBy: 'dueDate',
    create: z.strictObject({
      clientId: uuid,
      filingType: nonEmpty,
      period: nonEmpty,
      dueDate: isoDate,
    }),
    update: z.strictObject({
      filingType: nonEmpty.optional(),
      dueDate: isoDate.optional(),
      status: z.enum(['open', 'waived']).optional(),
      reminderCount: z.number().int().min(0).optional(),
      lastReminderAt: timestamp.nullable().optional(),
    }),
  });

  registerCrud(app, {
    path: 'invoices',
    table: invoices,
    filters: ['status', 'clientId', 'invoiceRef', 'escalated'],
    orderBy: 'dueDate',
    create: z.strictObject({
      clientId: uuid,
      invoiceRef: nonEmpty,
      amount: money,
      currency: z.string().length(3).toUpperCase().optional(),
      dueDate: isoDate,
    }),
    update: z.strictObject({
      amount: money.optional(),
      dueDate: isoDate.optional(),
      status: z.enum(['unpaid', 'written_off']).optional(),
      reminderCount: z.number().int().min(0).optional(),
      lastReminderAt: timestamp.nullable().optional(),
      escalated: z.boolean().optional(),
    }),
  });

  registerCrud(app, {
    path: 'leads',
    table: leads,
    filters: ['status', 'source', 'email', 'followupDate'],
    create: z.strictObject({
      email,
      name: z.string().trim().optional(),
      phone: z.string().trim().optional(),
      source: z.enum(['email', 'website', 'manual']).optional(),
      requirement: z.string().optional(),
      businessType: z.string().optional(),
      urgency: z.enum(['low', 'medium', 'high']).optional(),
      score: z.number().int().min(0).max(100).optional(),
      followupDate: isoDate.optional(),
      notes: z.string().optional(),
    }),
    update: z.strictObject({
      name: z.string().trim().nullable().optional(),
      requirement: z.string().nullable().optional(),
      businessType: z.string().nullable().optional(),
      urgency: z.enum(['low', 'medium', 'high']).nullable().optional(),
      score: z.number().int().min(0).max(100).nullable().optional(),
      status: z.enum(['new', 'qualifying', 'converted', 'lost', 'cold_closed']).optional(),
      followupDate: isoDate.nullable().optional(),
      attempts: z.number().int().min(0).optional(),
      notes: z.string().nullable().optional(),
    }),
  });

  registerCrud(app, {
    path: 'messages',
    table: messages,
    filters: ['direction', 'status', 'contact', 'threadId', 'entityRef', 'messageId'],
    create: z.strictObject({
      direction: z.enum(['outbound', 'inbound']),
      contact: nonEmpty,
      subject: z.string().optional(),
      body: z.string().optional(),
      entityRef: entityRef.optional(),
      messageId: z.string().optional(),
      inReplyTo: z.string().optional(),
      threadId: z.string().optional(),
      status: z.enum(['queued', 'sent', 'failed', 'received', 'skipped']).optional(),
      sentAt: timestamp.optional(),
    }),
    update: z.strictObject({
      status: z.enum(['queued', 'sent', 'failed', 'received', 'skipped']).optional(),
      error: z.string().nullable().optional(),
      messageId: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
      sentAt: timestamp.nullable().optional(),
    }),
  });

  // ------------------------------------------------------------------ outbound mail

  /**
   * Queue a message for sending. **This, not `POST /v1/messages`, is how mail gets sent.**
   *
   * The distinction is worth the extra route. `POST /v1/messages` is plain CRUD: it writes
   * whatever it is given, which is right for recording a message that already happened — an
   * import, a manual log entry — and wrong for one that has not. A row queued that way has no
   * `Message-ID`, and the queue refuses it (`send.ts`: "queued without a Message-ID or a body;
   * nothing sendable"). Correctly refuses: minting the id at send time would mean the id in
   * the database is not the id on the wire, and every reply would fail to thread.
   *
   * So this route hands the request to `enqueue()`, which is the only thing that knows the
   * whole set of decisions — mint the Message-ID from the From domain so Gmail does not
   * rewrite it, find the thread anchor for this `entityRef` and inherit its `References`
   * chain and subject, apply the per-contact rate limit, refuse to send on behalf of a
   * suspended tenant. Phase 3's scheduler calls this; so does anyone testing deliverability.
   *
   * Three outcomes, and the middle one is the interesting one:
   *
   *   201  queued, and `drainQueue` will send it
   *   202  deliberately not queued — rate limit, role address, suspended tenant. A `skipped`
   *        row is recorded with the reason, so this is an outcome and not an error.
   *   400  the address is not an address. Nothing was recorded because there was nothing to
   *        record it against.
   */
  app.post('/v1/messages/outbound', async (req, reply) => {
    const parsed = z.strictObject({
      contact: nonEmpty,
      subject: nonEmpty,
      body: nonEmpty,
      entityRef: entityRef.optional(),
      /** Only for an escalation to the firm's own partner. See EnqueueRequest. */
      bypassRateLimit: z.boolean().optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }

    // Spread out rather than passed whole: under `exactOptionalPropertyTypes` an absent
    // optional and one present as `undefined` are different types, and Zod produces the latter.
    const { contact, subject, body, entityRef: ref, bypassRateLimit } = parsed.data;
    const request = {
      contact, subject, body,
      ...(ref === undefined ? {} : { entityRef: ref }),
      ...(bypassRateLimit === undefined ? {} : { bypassRateLimit }),
    };

    const result = await withTenant(tenantOf(req), (tx) =>
      enqueue(tx, tenantOf(req), request));

    if (result.queued) {
      return reply.code(201).send({
        data: { id: result.id, messageId: result.messageId, threadId: result.threadId },
        queued: true,
      });
    }
    if (result.id === null) return reply.code(400).send({ error: result.reason });
    return reply.code(202).send({ data: { id: result.id }, queued: false, reason: result.reason });
  });

  /**
   * Ask a client for a document. The first message in a chase, and the one that starts the
   * thread every follow-up hangs from.
   *
   * Two side effects beyond the mail, and both matter more than they look:
   *
   *   `entity_ref = document:<id>`  is what makes a reply with an attachment resolvable to *this*
   *                                document rather than to "something the client sent". That is
   *                                the whole of Phase 2's receipt detection, and it is why the
   *                                request is per document instead of one mail listing five.
   *   `requested_at = now`          is where the follow-up ladder counts from
   *                                (`documentChase.ts`: `since = lastFollowupAt ?? requestedAt`).
   *                                The column defaults to row creation, so a document imported in
   *                                January and requested in March would otherwise be two months
   *                                overdue for its first follow-up the moment it was asked for.
   */
  app.post('/v1/documents/:id/request', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({
      /** Overrides the looked-up filing due date. Pass null to state that there is none. */
      dueDate: isoDate.nullable().optional(),
      requestedAt: timestamp.optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }
    const at = body.data.requestedAt ? new Date(body.data.requestedAt) : new Date();
    const tenantId = tenantOf(req);

    const outcome = await withTenant(tenantId, async (tx) => {
      const [doc] = await tx.select({
        id: documents.id,
        name: documents.name,
        complianceType: documents.complianceType,
        clientId: documents.clientId,
        status: documents.status,
      }).from(documents).where(eq(documents.id, params.data.id));
      if (!doc) return { code: 404, payload: { error: 'not found' } };
      if (doc.status !== 'pending') {
        return {
          code: 409,
          payload: { error: `document is ${doc.status}; there is nothing to request` },
        };
      }

      const [client] = await tx.select({ name: clients.name, email: clients.email })
        .from(clients).where(eq(clients.id, doc.clientId));
      if (!client) {
        return { code: 409, payload: { error: 'the document has no client visible to this tenant' } };
      }

      const ctx = await outboundContext(tx, tenantId, aiCfg);
      const draft = documentRequestDraft({
        firmName: ctx.firmName,
        clientName: client.name,
        documentName: doc.name,
        complianceType: doc.complianceType,
        dueDate: body.data.dueDate !== undefined
          ? body.data.dueDate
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

      // Only when something is actually going out. A request refused by the rate limit has not
      // been made, and restarting the ladder from now would silently push the first follow-up
      // a week out for a message the client never received.
      if (result.queued) {
        await tx.update(documents).set({ requestedAt: at }).where(eq(documents.id, doc.id));
      }

      const mail: MailOutcome = result.queued
        ? { queued: true, id: result.id }
        : { queued: false, reason: result.reason };
      return { code: result.queued ? 201 : 202, payload: { data: { id: doc.id }, mail } };
    });

    return reply.code(outcome.code).send(outcome.payload);
  });

  /**
   * Write to a lead who came in some way other than by email — a website form, a phone call
   * somebody typed up. The email edition's replacement for Phase 0's WhatsApp opener.
   *
   * Once per lead, and 409 rather than a second copy. `lead_opener` and `lead_reply` are the same
   * acknowledgement arriving by two different doors (see `alreadyWritten`), so a prospect who
   * fills in the form and then emails the firm gets one of them, not both. Which one they got is
   * in `messages.draft_kind`.
   */
  app.post('/v1/leads/:id/opener', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const tenantId = tenantOf(req);

    const outcome = await withTenant(tenantId, async (tx) => {
      const [lead] = await tx.select({
        id: leads.id,
        name: leads.name,
        email: leads.email,
        status: leads.status,
        requirement: leads.requirement,
        notes: leads.notes,
      }).from(leads).where(eq(leads.id, params.data.id));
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

      // The lead's own words, in the order classify.ts reads them, and bounded for the same
      // reason: this string ends up in a prompt sent to a third party.
      const enquiry = [lead.notes ?? '', lead.requirement ?? '']
        .filter((p) => p.trim() !== '').join('\n\n').slice(0, 4000);

      const ctx = await outboundContext(tx, tenantId, aiCfg);
      const draft = leadOpenerDraft({
        firmName: ctx.firmName, leadName: lead.name, enquiry,
      });
      const result = await enqueue(tx, tenantId, {
        contact: lead.email,
        subject: draft.subject,
        body: draft.body,
        entityRef,
        // No `ai` when the lead told us nothing: there is nothing for the model to work from, and
        // omitting it also declines the hold, so the opener goes out on the next pass. A row with
        // an unvalidatable `draft_input` would sit in the drafting index instead.
        ...(draft.ai === undefined || enquiry === '' ? {} : { ai: draft.ai }),
        draftHoldMs: ctx.draftHoldMs,
      });

      const mail: MailOutcome = result.queued
        ? { queued: true, id: result.id }
        : { queued: false, reason: result.reason };
      return { code: result.queued ? 201 : 202, payload: { data: { id: lead.id }, mail } };
    });

    return reply.code(outcome.code).send(outcome.payload);
  });

  /**
   * Send a drafted reply that a CA has read.
   *
   * `status = 'draft'` is the one status the send queue will not touch, and this is the only way
   * out of it. It exists for support replies: a fluent wrong answer to "is my GSTR-3B filed?" is
   * professional advice given negligently in the firm's name, and no output guard can catch it
   * because an invented answer is syntactically perfect. So a human reads it first.
   *
   * The update does two things in one statement, and the second is the important one:
   *
   *   status → 'queued', deferred_until → null    the queue may have it now
   *   draft_status → 'skipped', if it was still   the *drafting* pass may not. Otherwise a pass
   *   'pending' or 'drafting'                     that started before this approval would come
   *                                               back and overwrite the exact wording the CA
   *                                               signed off. draft.ts holds the other half of
   *                                               this: every write it makes requires the row to
   *                                               still be 'drafting'.
   *
   * To reject one instead, PATCH it to `status = 'skipped'` — the row stays as evidence of what
   * was proposed, which is the point of keeping it.
   */
  app.post('/v1/messages/:id/approve', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({
      /** The CA's own wording, when they edited it. Replaces the body wholesale. */
      body: nonEmpty.optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }
    const tenantId = tenantOf(req);

    const outcome = await withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .select({ id: messages.id, status: messages.status, draftStatus: messages.draftStatus })
        .from(messages).where(eq(messages.id, params.data.id));
      if (!row) return { code: 404, payload: { error: 'not found' } };
      if (row.status !== 'draft') {
        return {
          code: 409,
          payload: { error: `message is ${row.status}, not awaiting approval` },
        };
      }

      const midDraft = row.draftStatus === 'pending' || row.draftStatus === 'drafting';
      const updated = await tx.update(messages)
        .set({
          status: 'queued',
          deferredUntil: null,
          ...(midDraft ? {
            draftStatus: 'skipped',
            error: 'approved before the drafting pass reached it; the wording a CA read is what '
              + 'goes out',
          } : {}),
          ...(body.data.body === undefined ? {} : { body: body.data.body }),
        })
        // Re-checked in the write, so two partners clicking approve at the same moment produce
        // one queued message and one 409 rather than two of anything.
        .where(and(eq(messages.id, row.id), eq(messages.status, 'draft')))
        .returning({ id: messages.id, status: messages.status });
      if (!updated[0]) {
        return { code: 409, payload: { error: 'the message was approved by someone else' } };
      }
      return { code: 200, payload: { data: updated[0] } };
    });

    return reply.code(outcome.code).send(outcome.payload);
  });

  // ------------------------------------------------------- state transitions

  /**
   * Mark a document received. In Phase 0 this was a WhatsApp media message and in the
   * email edition nothing does it at all, which is why every migrated firm has to be
   * told to tick the box by hand. Phase 2's attachment detector calls this endpoint;
   * until then the dashboard and the importer do.
   *
   * Idempotent by design: marking an already-received document returns the existing row
   * rather than moving received_at, so a redelivered IMAP message cannot rewrite history.
   */
  app.post('/v1/documents/:id/received', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({ receivedAt: timestamp.optional() }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }
    const at = body.data.receivedAt ? new Date(body.data.receivedAt) : new Date();

    // The transition itself lives in domain/documents.ts, shared with Phase 2's attachment
    // detector. Which statuses a receipt may move, and the fact that status and received_at
    // must be set in one statement to satisfy the paired CHECK, are exactly the sort of
    // details two callers drift on.
    const result = await withTenant(tenantOf(req), (tx) =>
      markDocumentReceived(tx, params.data.id, at));

    if (!result.row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: result.row, alreadyReceived: result.alreadyReceived });
  });

  /**
   * Record an invoice as paid, and thank the client for it.
   *
   * The acknowledgement is sent only on the transition, never on a repeat call: the `WHERE status
   * = 'unpaid'` on the update is what makes that true, and a second call finds nothing to update
   * and reports `thankYou: null`. Two "we have received your payment" emails for one payment is
   * worse than none, because the client starts wondering whether they paid twice.
   *
   * It threads under `invoice:<id>`, so it lands in the same conversation as the five reminders
   * that preceded it. That is deliberate — it is the message that closes the thread the firm has
   * been chasing in, and it reads as an answer rather than as a fresh piece of correspondence.
   */
  app.post('/v1/invoices/:id/paid', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({
      paidAt: timestamp.optional(),
      /** For a payment recorded weeks later, or one the firm would rather acknowledge by phone. */
      notify: z.boolean().optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }
    const at = body.data.paidAt ? new Date(body.data.paidAt) : new Date();
    const tenantId = tenantOf(req);

    const outcome = await withTenant(tenantId, async (tx) => {
      const updated = await tx.update(invoices)
        .set({ status: 'paid', paidAt: at, escalated: false })
        .where(and(eq(invoices.id, params.data.id), eq(invoices.status, 'unpaid')))
        .returning();

      const invoice = updated[0];
      if (!invoice) {
        const current = await tx.select().from(invoices)
          .where(eq(invoices.id, params.data.id)).limit(1);
        return { row: current[0] ?? null, thankYou: null as MailOutcome | null };
      }
      if (body.data.notify === false) {
        return { row: invoice, thankYou: null as MailOutcome | null };
      }

      const [client] = await tx.select({ name: clients.name, email: clients.email })
        .from(clients).where(eq(clients.id, invoice.clientId));
      if (!client) {
        // The invoice is paid either way; that fact does not depend on our being able to write.
        return {
          row: invoice,
          thankYou: { queued: false, reason: 'no client visible to this tenant' } as MailOutcome,
        };
      }

      const ctx = await outboundContext(tx, tenantId, aiCfg);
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

      return {
        row: invoice,
        thankYou: (result.queued
          ? { queued: true, id: result.id }
          : { queued: false, reason: result.reason }) as MailOutcome,
      };
    });

    if (!outcome.row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: outcome.row, thankYou: outcome.thankYou });
  });

  app.post('/v1/compliance-items/:id/filed', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const row = await withTenant(tenantOf(req), async (tx) => {
      const updated = await tx.update(complianceItems)
        .set({ status: 'filed', filedAt: sql`now()` })
        .where(and(eq(complianceItems.id, params.data.id), eq(complianceItems.status, 'open')))
        .returning();
      if (updated[0]) return updated[0];
      const current = await tx.select().from(complianceItems)
        .where(eq(complianceItems.id, params.data.id)).limit(1);
      return current[0] ?? null;
    });

    if (!row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: row });
  });
}
