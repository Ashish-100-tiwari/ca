/**
 * Approving a drafted reply. One implementation, two callers.
 *
 * `POST /v1/messages/:id/approve` (infrastructure, bearer token) and the dashboard's approval
 * queue (a logged-in partner) must not be two versions of this logic. The transaction below is
 * the interesting part of Phase 4's approval route — the conditional write that stops an
 * in-flight drafting pass overwriting wording a human signed off, and the re-check that turns two
 * simultaneous clicks into one queued message and one 409 — and a second copy of it in the web
 * layer would be a second place for that to go subtly wrong.
 *
 * What the move adds is the actor. Phase 4 could prove a human approved and could not say which
 * human; 0008 adds the columns and this function is where they are filled in, together with the
 * one policy rule that is not in the schema: **only a partner may approve.**
 *
 * That rule lives here rather than in a CHECK constraint because it is the kind of thing a firm
 * argues about — a practice with one partner and four seniors will ask for seniors to be allowed
 * to approve the operational replies — and today's answer encoded as DDL makes tomorrow's answer
 * a migration. Here it is one branch with a test.
 */
import { and, eq } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { messages } from '../db/schema.ts';

export type Approver = {
  userId: string;
  role: 'partner' | 'staff';
};

export type ApprovalOutcome =
  | { ok: true; id: string; status: string }
  | { ok: false; code: 404; error: string }
  | { ok: false; code: 403; error: string }
  | { ok: false; code: 409; error: string };

/**
 * `null` for the infrastructure route, which has no user to name.
 *
 * Kept possible on purpose rather than making an actor mandatory: the importer and the CLI are
 * legitimate callers with nothing to record, and forcing them to invent a service user would put
 * a name in the audit log that means "not a person", which is worse than a NULL that means it
 * honestly. The role check is skipped for them because a bearer token is already our own
 * infrastructure — see src/api/auth.ts.
 */
export async function approveMessage(
  tx: Tx,
  messageId: string,
  now: Date,
  options: { body?: string; approver: Approver | null },
): Promise<ApprovalOutcome> {
  const { approver } = options;
  if (approver && approver.role !== 'partner') {
    return {
      ok: false,
      code: 403,
      error: 'only a partner may approve a reply that states a tax position',
    };
  }

  const [row] = await tx
    .select({ id: messages.id, status: messages.status, draftStatus: messages.draftStatus })
    .from(messages).where(eq(messages.id, messageId));
  if (!row) return { ok: false, code: 404, error: 'not found' };
  if (row.status !== 'draft') {
    return { ok: false, code: 409, error: `message is ${row.status}, not awaiting approval` };
  }

  const midDraft = row.draftStatus === 'pending' || row.draftStatus === 'drafting';
  const updated = await tx.update(messages)
    .set({
      status: 'queued',
      deferredUntil: null,
      // Always stamped, even when the approver is unknown: the pairing CHECK in 0008 allows
      // approved_at without approved_by and not the reverse, precisely so this stays truthful.
      approvedAt: now,
      ...(approver ? { approvedBy: approver.userId } : {}),
      ...(midDraft ? {
        draftStatus: 'skipped',
        error: 'approved before the drafting pass reached it; the wording a CA read is what '
          + 'goes out',
      } : {}),
      ...(options.body === undefined ? {} : { body: options.body }),
    })
    // Re-checked in the write, so two partners clicking approve at the same moment produce one
    // queued message and one 409 rather than two of anything.
    .where(and(eq(messages.id, row.id), eq(messages.status, 'draft')))
    .returning({ id: messages.id, status: messages.status });

  const done = updated[0];
  if (!done) return { ok: false, code: 409, error: 'the message was approved by someone else' };
  return { ok: true, id: done.id, status: done.status };
}

/**
 * Reject one instead. The row stays as evidence of what was proposed, which is the point of
 * keeping drafts at all — a partner asked why a client never got an answer should be able to see
 * the answer that was proposed and declined.
 *
 * `status = 'skipped'` is what Phase 2's sender already ignores, so this needs no new state. The
 * reason goes in `error`, which is the column the whole engine already uses for "why did this row
 * not go out", and `approved_at` is deliberately left NULL: nothing was approved.
 */
export async function rejectMessage(
  tx: Tx,
  messageId: string,
  now: Date,
  options: { reason?: string; approver: Approver | null },
): Promise<ApprovalOutcome> {
  const { approver } = options;
  if (approver && approver.role !== 'partner') {
    return { ok: false, code: 403, error: 'only a partner may decide a drafted reply' };
  }

  const [row] = await tx
    .select({ id: messages.id, status: messages.status, draftStatus: messages.draftStatus })
    .from(messages).where(eq(messages.id, messageId));
  if (!row) return { ok: false, code: 404, error: 'not found' };
  if (row.status !== 'draft') {
    return { ok: false, code: 409, error: `message is ${row.status}, not awaiting approval` };
  }

  const reason = options.reason?.trim();
  /**
   * `draft_status` records what the *pipeline* did, and it is only touched when the pipeline had
   * not finished — exactly as in approveMessage above, and for two reasons that happen to agree.
   *
   * The first is truthfulness: a model did write this body, and a human declining it does not
   * un-draft it. The second is that 0005's `messages_drafted_pair` is a biconditional —
   * `(draft_status IS NOT DISTINCT FROM 'drafted') = (drafted_at IS NOT NULL)` — so overwriting
   * 'drafted' here without also clearing `drafted_at` violates the CHECK, and every rejection of
   * a successfully drafted reply came back 422 rather than declining anything. Clearing
   * `drafted_at` to satisfy it would have been the wrong repair: it would leave `ai_model` naming
   * a model that, on the record, wrote nothing.
   *
   * A row still mid-draft does need the terminal status, because that is what takes it out of the
   * pipeline: every write in src/ai/draft.ts requires `draft_status = 'drafting'`, so a pass that
   * comes back afterwards finds nothing to update and leaves the decision alone.
   */
  const midDraft = row.draftStatus === 'pending' || row.draftStatus === 'drafting';
  const updated = await tx.update(messages)
    .set({
      status: 'skipped',
      deferredUntil: null,
      ...(midDraft ? { draftStatus: 'skipped' } : {}),
      error: reason
        ? `rejected by a partner: ${reason}`
        : 'rejected by a partner without a stated reason',
    })
    .where(and(eq(messages.id, row.id), eq(messages.status, 'draft')))
    .returning({ id: messages.id, status: messages.status });

  const done = updated[0];
  if (!done) return { ok: false, code: 409, error: 'the message was decided by someone else' };
  return { ok: true, id: done.id, status: done.status };
}
