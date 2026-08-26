/**
 * The outbound queue: enqueue a message, then drain the queue through a Transport.
 *
 * Two separate operations on purpose. Phase 3's scheduler decides *what* to say and when,
 * claims its `job_runs` row, and enqueues — all inside one short transaction that either
 * commits or does not. Draining is a different job with different failure modes, and
 * keeping them apart is what lets the daily cap defer a message instead of forcing the
 * scheduler to drop it.
 *
 * ---------------------------------------------------------------------------
 * The hard decision in this file: what to do when a send's outcome is unknown.
 *
 * An SMTP send can fail in two very different ways. Either the server told us it refused —
 * authentication rejected, recipient rejected, a 5xx on the message — in which case nothing
 * was delivered and we know it. Or the socket timed out or broke, in which case Gmail may
 * have accepted the message and been slow to say so, and we do not know.
 *
 * For the second case there is no option that is merely correct. Retrying risks a second
 * copy of the same reminder; not retrying risks a reminder that never arrives. This project
 * has already taken a position on that trade-off — `job_runs` exists because "the same
 * compliance reminder arriving twice is the kind of thing a client mentions to their
 * partner" — so the rule here follows it: an ambiguous failure is never retried. The row is
 * marked failed with an error that says the message may in fact have gone out, which puts
 * it in front of a human instead of in front of the client a second time.
 *
 * The same classification decides the quota refund, and that is not a coincidence: a
 * failure that provably delivered nothing is exactly a failure that consumed none of
 * Gmail's real allowance and is exactly a failure that is safe to retry. One predicate,
 * three uses — see isRefundableSendError() in quota.ts.
 * ---------------------------------------------------------------------------
 */
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { messages, tenants } from '../db/schema.ts';
import { todayInTimezone } from '../domain/jobRuns.ts';
import type { DraftAi } from '../schedule/templates.ts';
import {
  buildMessageId, buildReferences, formatReferences, isUnreplyable, normaliseAddress,
  parseReferencesHeader, replySubject,
} from './headers.ts';
import {
  contactRateLimited, isRefundableSendError, isRetryableSendError, refundSendSlot,
  reserveSendSlot,
} from './quota.ts';
import type { Transport } from './transport.ts';

/** Runs a callback in a fresh transaction. `(fn) => withTenant(tenantId, fn)` at the seam. */
export type TxRunner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/**
 * How long a claimed message is left alone before another worker may pick it up. Long
 * enough to cover the socket timeout in transport.ts (60s) with room to spare, so a slow
 * send is never treated as an abandoned one.
 */
export const CLAIM_LEASE_MS = 5 * 60_000;

/** How long a message deferred by the daily cap waits before being reconsidered. */
export const CAP_DEFER_MS = 60 * 60_000;

/** And by a transient network failure. Short, because these usually clear in seconds. */
export const TRANSIENT_DEFER_MS = 10 * 60_000;

// ------------------------------------------------------------------ enqueue

export type EnqueueRequest = {
  /** The recipient. Normalised here; a malformed address is refused rather than queued. */
  contact: string;
  subject: string;
  body: string;
  /** 'document:<uuid>' etc. Threading is resolved from this — see findThreadAnchor(). */
  entityRef?: string | null;
  /**
   * Skip the per-contact rate limit. For the one case that needs it: an escalation to the
   * firm's own partner, who may legitimately receive many messages in an hour about many
   * different clients and is not someone the loop guard is protecting.
   */
  bypassRateLimit?: boolean;
  /**
   * The facts and the version behind the wording, from `Draft.ai`. Recorded on every row that
   * has one — including a refused one — because "why did this email read like this" is a
   * question about the wording, and the wording exists whether or not it was sent.
   */
  ai?: DraftAi;
  /**
   * How long the drafting pass has, before the queue may send this row.
   *
   * Absent or null does *not* mean "no hold, draft it anyway": it means the row is not enrolled
   * in the drafting pipeline at all — `draft_status` stays NULL and the message is sendable at
   * once. That is Phase 3's behaviour exactly, and it is what a firm with no model configured
   * must get, because enrolling a row in a pass that will never run would hold every reminder
   * back for ten minutes and then leave it 'pending' in the drafting index for ever. The caller
   * decides, once per pass, from the tenant's own configuration — see draftHoldForTenant().
   */
  draftHoldMs?: number | null;
  /**
   * `status = 'draft'`: recorded, threaded, drafted by the model, and never picked up by the
   * send queue. For the one message type that answers a question about a client's own tax
   * position, which waits for a CA to approve it — see 0005_ai_drafting.sql.
   *
   * The result still reports `queued: true`, which reads oddly and is the honest answer to the
   * question the callers ask of it: the row was written and threaded and nothing refused it.
   * Whether the queue may have it is `messages.status`, and that is where it belongs.
   */
  needsApproval?: boolean;
};

export type EnqueueResult =
  | { queued: true; id: string; messageId: string; threadId: string }
  | { queued: false; id: string | null; reason: string };

/**
 * Where a follow-up should attach itself: the most recent message in this entity's thread
 * that has a Message-ID.
 *
 * Most recent, not the original, and either direction. If the client has replied, the
 * follow-up belongs under the client's reply — that is where their mail client will look
 * for it, and a reply that attaches to our own last message instead can render as a
 * separate branch of the conversation. The References chain carries the thread root either
 * way, which is what actually holds the conversation together.
 */
export type ThreadAnchor = {
  threadId: string;
  parentMessageId: string;
  references: string[];
  subject: string | null;
};

export async function findThreadAnchor(
  tx: Tx, tenantId: string, entityRef: string,
): Promise<ThreadAnchor | null> {
  const rows = await tx
    .select({
      threadId: messages.threadId,
      messageId: messages.messageId,
      referencesHeader: messages.referencesHeader,
      subject: messages.subject,
    })
    .from(messages)
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.entityRef, entityRef),
      isNotNull(messages.messageId),
    ))
    .orderBy(desc(messages.createdAt))
    .limit(1);

  const row = rows[0];
  if (!row?.messageId) return null;
  return {
    // A pre-Phase-2 row can have a message_id and no thread_id. Falling back to the id
    // itself is right: a message with no recorded thread is the root of its own.
    threadId: row.threadId ?? row.messageId,
    parentMessageId: row.messageId,
    references: parseReferencesHeader(row.referencesHeader),
    subject: row.subject,
  };
}

/**
 * Queues one outbound message, threading it into the entity's existing conversation if
 * there is one.
 *
 * Refusals are recorded, not thrown. A message the loop guard blocked is written with
 * status 'skipped' and the reason in `error`, because "we chose not to write to this
 * contact, and here is why" is something the firm will eventually ask about — and a silent
 * return would make it unanswerable. A malformed address is the one case with nothing worth
 * storing, so it returns without a row.
 */
export async function enqueue(
  tx: Tx, tenantId: string, req: EnqueueRequest, now = new Date(),
): Promise<EnqueueResult> {
  const contact = normaliseAddress(req.contact);
  if (!contact) {
    return { queued: false, id: null, reason: `${JSON.stringify(req.contact)} is not an address` };
  }

  const [tenant] = await tx
    .select({ fromEmail: tenants.fromEmail, status: tenants.status })
    .from(tenants).where(eq(tenants.id, tenantId));
  if (!tenant) {
    throw new Error(`no such tenant, or not visible in this transaction: ${tenantId}`);
  }

  // Provenance, on every row this function writes. `draft_status` is deliberately *not* part
  // of it: a skipped row is one nothing will ever send, and enrolling it in the drafting
  // pipeline would spend a model call improving a message that is not going anywhere.
  const provenance = req.ai === undefined ? {} : {
    draftKind: req.ai.kind,
    draftInput: req.ai.input,
    promptVersion: req.ai.version,
  };

  const skip = async (reason: string): Promise<EnqueueResult> => {
    const rows = await tx.insert(messages).values({
      tenantId,
      direction: 'outbound',
      contact,
      subject: req.subject,
      body: req.body,
      entityRef: req.entityRef ?? null,
      ...provenance,
      status: 'skipped',
      error: reason,
    }).returning({ id: messages.id });
    return { queued: false, id: rows[0]?.id ?? null, reason };
  };

  // A suspended tenant is one that has stopped paying or asked us to stop. Sending on its
  // behalf would be sending as a firm that did not authorise it.
  if (tenant.status !== 'active') {
    return skip(`tenant is ${tenant.status}`);
  }
  if (isUnreplyable(contact)) {
    return skip(`${contact} is an unattended or role address`);
  }
  if (!req.bypassRateLimit && await contactRateLimited(tx, tenantId, contact, now)) {
    return skip('per-contact hourly rate limit reached');
  }

  const messageId = buildMessageId(randomUUID(), tenant.fromEmail);
  const anchor = req.entityRef ? await findThreadAnchor(tx, tenantId, req.entityRef) : null;
  const references = anchor ? buildReferences(anchor.references, anchor.parentMessageId) : [];

  // The drafting hold, and the only place `deferred_until` is set on a row that is not being
  // deferred *from* something. One column, one meaning — "the queue should not look at this
  // yet" — so the pass that replaces the body needs no status of its own and no new mechanism:
  // if it never runs, the hold expires and the template goes out. See src/ai/draft.ts.
  const hold = req.ai !== undefined && req.draftHoldMs !== undefined
    && req.draftHoldMs !== null && req.draftHoldMs > 0
    ? { draftStatus: 'pending', deferredUntil: new Date(now.getTime() + req.draftHoldMs) }
    : {};

  const rows = await tx.insert(messages).values({
    tenantId,
    direction: 'outbound',
    contact,
    // Threading is only half headers; a client scanning their inbox groups by subject line
    // too, so a follow-up keeps the original subject with one Re: on it.
    subject: anchor ? replySubject(anchor.subject ?? req.subject) : req.subject,
    body: req.body,
    entityRef: req.entityRef ?? null,
    messageId,
    inReplyTo: anchor?.parentMessageId ?? null,
    referencesHeader: references.length > 0 ? formatReferences(references) : null,
    threadId: anchor?.threadId ?? messageId,
    ...provenance,
    ...hold,
    status: req.needsApproval ? 'draft' : 'queued',
  }).returning({ id: messages.id, threadId: messages.threadId });

  const row = rows[0];
  if (!row?.threadId) throw new Error('enqueue insert returned no row');
  return { queued: true, id: row.id, messageId, threadId: row.threadId };
}

// ------------------------------------------------------------------ draining

export type DrainOutcome = 'sent' | 'deferred_cap' | 'deferred_transient' | 'failed' | 'skipped';

export type DrainReport = {
  sent: number;
  deferredCap: number;
  deferredTransient: number;
  failed: number;
  skipped: number;
};

const emptyReport = (): DrainReport =>
  ({ sent: 0, deferredCap: 0, deferredTransient: 0, failed: 0, skipped: 0 });

type ClaimedMessage = {
  id: string;
  contact: string;
  subject: string | null;
  body: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  referencesHeader: string | null;
  sendAttempts: number;
};

/**
 * Takes the next due message and leases it, in one statement.
 *
 * The lease is `deferred_until`, reused rather than given its own column or a 'sending'
 * status. It already means "the queue should not look at this yet", which is exactly true
 * of a message another worker is in the middle of sending, and one mechanism with one
 * meaning is easier to reason about than two that overlap.
 *
 * `send_attempts` is incremented as part of the claim, before any network call. That is
 * what makes an interrupted send detectable: a row that comes back with send_attempts
 * already above zero was claimed once before and may have reached Gmail, so it must not be
 * sent again. See the header comment.
 */
async function claimNext(
  tx: Tx, tenantId: string, now: Date,
): Promise<ClaimedMessage | null> {
  const due = await tx.select({ id: messages.id }).from(messages)
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.direction, 'outbound'),
      eq(messages.status, 'queued'),
      or(sql`${messages.deferredUntil} is null`, lte(messages.deferredUntil, now)),
    ))
    .orderBy(asc(messages.createdAt))
    .limit(1);

  const id = due[0]?.id;
  if (!id) return null;

  // The re-check of status and deferred_until inside the UPDATE is what makes this a claim
  // rather than a read: between the SELECT above and here another worker may have taken it,
  // and then this update matches nothing and we simply move on.
  const claimed = await tx.update(messages)
    .set({
      sendAttempts: sql`${messages.sendAttempts} + 1`,
      deferredUntil: new Date(now.getTime() + CLAIM_LEASE_MS),
    })
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.id, id),
      eq(messages.status, 'queued'),
      or(sql`${messages.deferredUntil} is null`, lte(messages.deferredUntil, now)),
    ))
    .returning({
      id: messages.id,
      contact: messages.contact,
      subject: messages.subject,
      body: messages.body,
      messageId: messages.messageId,
      inReplyTo: messages.inReplyTo,
      referencesHeader: messages.referencesHeader,
      sendAttempts: messages.sendAttempts,
    });

  return claimed[0] ?? null;
}

/**
 * Sends up to `limit` queued messages for one tenant.
 *
 * Each step is its own short transaction. Holding one open across the SMTP dialogue would
 * park an idle-in-transaction connection for as long as the socket timeout allows and, worse,
 * would make the quota reservation invisible to other workers until the send finished —
 * which defeats the point of making the reservation atomic.
 */
export async function drainQueue(
  runTx: TxRunner,
  tenantId: string,
  transport: Transport,
  options: { limit?: number; now?: Date } = {},
): Promise<DrainReport> {
  const limit = options.limit ?? 100;
  const report = emptyReport();

  const context = await runTx(async (tx) => {
    const [tenant] = await tx
      .select({
        fromEmail: tenants.fromEmail,
        timezone: tenants.timezone,
        cap: tenants.dailySendCap,
      })
      .from(tenants).where(eq(tenants.id, tenantId));
    if (!tenant) {
      throw new Error(`no such tenant, or not visible in this transaction: ${tenantId}`);
    }
    return { ...tenant, sendDate: await todayInTimezone(tx, tenant.timezone) };
  });

  for (let n = 0; n < limit; n++) {
    const now = options.now ?? new Date();
    const claimed = await runTx((tx) => claimNext(tx, tenantId, now));
    if (!claimed) break;

    const outcome = await sendClaimed(runTx, tenantId, transport, claimed, context, now);
    if (outcome === 'sent') report.sent++;
    else if (outcome === 'deferred_cap') report.deferredCap++;
    else if (outcome === 'deferred_transient') report.deferredTransient++;
    else if (outcome === 'failed') report.failed++;
    else report.skipped++;

    // The cap is per day and nothing will free a slot before midnight, so once it is hit
    // there is no point claiming the rest of the queue only to defer every one of them.
    if (outcome === 'deferred_cap') break;
  }

  return report;
}

async function sendClaimed(
  runTx: TxRunner,
  tenantId: string,
  transport: Transport,
  claimed: ClaimedMessage,
  context: { fromEmail: string; cap: number; sendDate: string },
  now: Date,
): Promise<DrainOutcome> {
  // Claimed a second time. Either a worker died between the claim and the record, or the
  // lease expired mid-send. Both mean this message may already be at Gmail, and a second
  // copy of a reminder is the failure this product least tolerates.
  if (claimed.sendAttempts > 1) {
    await runTx((tx) => tx.update(messages).set({
      status: 'failed',
      deferredUntil: null,
      error:
        `claimed ${claimed.sendAttempts} times: an earlier attempt reached the network and its `
        + 'outcome is unknown, so it was not retried. Check the mailbox before resending.',
    }).where(and(eq(messages.tenantId, tenantId), eq(messages.id, claimed.id))));
    return 'failed';
  }

  if (!claimed.messageId || !claimed.body) {
    await runTx((tx) => tx.update(messages).set({
      status: 'failed',
      deferredUntil: null,
      error: 'queued without a Message-ID or a body; nothing sendable',
    }).where(and(eq(messages.tenantId, tenantId), eq(messages.id, claimed.id))));
    return 'failed';
  }

  const reservation = await runTx((tx) =>
    reserveSendSlot(tx, tenantId, context.sendDate, context.cap));

  if (!reservation.reserved) {
    // Deferred, not dropped — the plan is explicit about this. The message keeps its place
    // in the queue and its threading, and goes out when the allowance resets.
    await runTx((tx) => tx.update(messages).set({
      deferredUntil: new Date(now.getTime() + CAP_DEFER_MS),
      // Back to zero, and this line is what makes "defers rather than drops" true rather
      // than merely intended. The claim above incremented send_attempts before any network
      // call; leaving it there would make tomorrow's claim the *second* one, and the check at
      // the top of this function would then fail the message as an interrupted send that may
      // have reached Gmail. It provably did not: the reservation is refused strictly before
      // the transport is touched. So a capped message would have been silently dropped by the
      // very guard that exists to prevent duplicates.
      sendAttempts: 0,
      error: `daily send cap reached (${reservation.used}/${reservation.cap}); deferred`,
    }).where(and(eq(messages.tenantId, tenantId), eq(messages.id, claimed.id))));
    return 'deferred_cap';
  }

  try {
    const result = await transport.send({
      from: context.fromEmail,
      to: claimed.contact,
      subject: claimed.subject ?? '(no subject)',
      text: claimed.body,
      messageId: claimed.messageId,
      inReplyTo: claimed.inReplyTo,
      references: parseReferencesHeader(claimed.referencesHeader),
    });

    // A server that accepted the envelope but rejected every recipient is a failure, and
    // Nodemailer reports it here rather than by throwing.
    if (result.accepted.length === 0) {
      throw Object.assign(
        new Error(`no recipient accepted: ${result.response || 'no server response'}`),
        { code: 'EENVELOPE' },
      );
    }

    await runTx((tx) => tx.update(messages).set({
      status: 'sent',
      sentAt: now,
      sendDate: context.sendDate,
      deferredUntil: null,
      error: null,
    }).where(and(eq(messages.tenantId, tenantId), eq(messages.id, claimed.id))));
    return 'sent';
  } catch (err) {
    return recordFailure(runTx, tenantId, claimed.id, context.sendDate, err, now);
  }
}

async function recordFailure(
  runTx: TxRunner,
  tenantId: string,
  id: string,
  sendDate: string,
  err: unknown,
  now: Date,
): Promise<DrainOutcome> {
  const nothingLeft = isRefundableSendError(err);
  const retryable = nothingLeft && isRetryableSendError(err);
  const detail = err instanceof Error ? err.message : String(err);

  return runTx(async (tx) => {
    // Only when the server told us it delivered nothing. An ambiguous failure keeps the
    // slot: it may have been spent against Gmail's real allowance, and handing it back is
    // how one walks past a limit one cannot see.
    if (nothingLeft) await refundSendSlot(tx, tenantId, sendDate);

    if (retryable) {
      await tx.update(messages).set({
        deferredUntil: new Date(now.getTime() + TRANSIENT_DEFER_MS),
        // Back to zero: this attempt provably delivered nothing, so the next claim is a
        // first attempt and not an interrupted one.
        sendAttempts: 0,
        error: `transient: ${detail}`,
      }).where(and(eq(messages.tenantId, tenantId), eq(messages.id, id)));
      return 'deferred_transient';
    }

    await tx.update(messages).set({
      status: 'failed',
      deferredUntil: null,
      error: nothingLeft
        ? detail
        : `${detail} — the outcome is unknown, so this was not retried; it may have been `
          + 'delivered. Check the mailbox before resending.',
    }).where(and(eq(messages.tenantId, tenantId), eq(messages.id, id)));
    return 'failed';
  });
}
