/**
 * The six data entities, plus the state-transition endpoints.
 *
 * Why transitions get their own routes instead of being a plain PATCH: the schema has
 * paired CHECK constraints — `(status = 'received') = (received_at IS NOT NULL)` and the
 * same for invoices — so status and its timestamp must move together or the write is
 * rejected. Rather than making every caller remember that, the pair is set in one
 * statement. Phase 2's attachment detector and Phase 3's scheduler call these.
 *
 * Four of the routes below send mail rather than only recording a transition, and they are the
 * ones the scheduler cannot own: a document request, a lead opener, a payment acknowledgement and
 * the approval of a drafted support reply all happen when a *person* does something, not when a
 * clock reaches 9am. Each one goes through `enqueue()` for the same reasons `POST
 * /v1/messages/outbound` does, and each one carries the drafting hold so that `npm run draft` gets
 * its ten minutes to improve the wording first — see src/ai/draft.ts.
 *
 * Those four transitions themselves live in src/domain/transitions.ts as of Phase 5, because the
 * dashboard exposes the same operations under `/app/*` and a second copy of "the thank-you goes
 * out on the transition only" is a second place for it to go wrong. What is left here is the
 * request parsing and the status codes.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant } from '../../db/client.ts';
import { loadAiConfig } from '../../config.ts';
import {
  clients, complianceItems, documents, invoices, leads, messages,
} from '../../db/schema.ts';
import { approveMessage } from '../../domain/approval.ts';
import { markDocumentReceived } from '../../domain/documents.ts';
import {
  markComplianceFiled, markInvoicePaid, openLead, requestDocument,
} from '../../domain/transitions.ts';
import { enqueue } from '../../email/send.ts';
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
      // 'unclear' is the classifier's answer for an enquiry it read and could not place, and it is
      // distinct from omitting the field: that leaves urgency NULL, which is what the drafting
      // pass scans for. See migrations/0006.
      urgency: z.enum(['low', 'medium', 'high', 'unclear']).optional(),
      score: z.number().int().min(0).max(100).optional(),
      followupDate: isoDate.optional(),
      notes: z.string().optional(),
    }),
    update: z.strictObject({
      name: z.string().trim().nullable().optional(),
      requirement: z.string().nullable().optional(),
      businessType: z.string().nullable().optional(),
      // Nullable, and setting it back to null is meaningful: it puts the lead back in front of the
      // classifier, which is what a partner wants after correcting a wrong requirement.
      urgency: z.enum(['low', 'medium', 'high', 'unclear']).nullable().optional(),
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

  /** Ask a client for a document. See requestDocument() for what the two side effects are for. */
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

    const outcome = await withTenant(tenantId, (tx) => requestDocument(
      tx, tenantId, params.data.id, at,
      { ai: aiCfg, ...(body.data.dueDate === undefined ? {} : { dueDate: body.data.dueDate }) },
    ));
    return reply.code(outcome.code).send(outcome.payload);
  });

  /** Write to a lead who did not arrive by email. Once per lead — see openLead(). */
  app.post('/v1/leads/:id/opener', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const tenantId = tenantOf(req);

    const outcome = await withTenant(tenantId, (tx) =>
      openLead(tx, tenantId, params.data.id, { ai: aiCfg }));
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
   *
   * The transaction itself moved to src/domain/approval.ts in Phase 5, because the dashboard's
   * approval queue does the same thing and a second copy of that conditional write is a second
   * place for it to go wrong. This caller passes no approver: a bearer token is our own
   * infrastructure and has no person to name, and `approved_by` stays NULL rather than being
   * filled with a service account that would read like one in an audit.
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

    const outcome = await withTenant(tenantId, (tx) => approveMessage(
      tx, params.data.id, new Date(),
      { ...(body.data.body === undefined ? {} : { body: body.data.body }), approver: null },
    ));

    if (!outcome.ok) return reply.code(outcome.code).send({ error: outcome.error });
    return reply.code(200).send({ data: { id: outcome.id, status: outcome.status } });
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

  /** Record an invoice as paid, and thank the client for it. See markInvoicePaid(). */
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

    const outcome = await withTenant(tenantId, (tx) => markInvoicePaid(
      tx, tenantId, params.data.id, at,
      { notify: body.data.notify !== false, ai: aiCfg },
    ));

    if (!outcome.row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: outcome.row, thankYou: outcome.thankYou });
  });

  app.post('/v1/compliance-items/:id/filed', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const row = await withTenant(tenantOf(req), (tx) =>
      markComplianceFiled(tx, params.data.id, new Date()));

    if (!row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: row });
  });
}
