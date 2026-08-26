/**
 * The document-receipt transition, in one place.
 *
 * Two callers reach it and they must not drift: `POST /v1/documents/:id/received`, which the
 * dashboard and the importer use, and Phase 2's attachment detector, which is the one that
 * actually fires in production. The two halves that have to stay together are the status and
 * `received_at` — the schema pairs them with
 * `CHECK ((status = 'received') = (received_at IS NOT NULL))`, so setting one without the
 * other is a rejected write rather than a bad row, and every caller would otherwise have to
 * remember that.
 *
 * The set of statuses a receipt may transition *from* is the other thing worth centralising.
 * It was 'pending' only, which was a bug: a stalled document is one the chase gave up on and
 * handed to the partner, which makes it the likeliest of all to arrive after a phone call.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { documents } from '../db/schema.ts';

/**
 * Statuses a document can be received *from*.
 *
 * 'cancelled' is excluded deliberately: the firm decided it no longer wants that document,
 * and a stray attachment on an old thread should not quietly revive it. Reviving one is a
 * deliberate status change through the API.
 */
export const RECEIVABLE_STATUSES = ['pending', 'stalled'] as const;

export type ReceiptResult = {
  /** The row as it now stands, or null when no such document is visible to this tenant. */
  row: typeof documents.$inferSelect | null;
  /** True only when this call is what moved it. */
  transitioned: boolean;
  /**
   * True only when it really was already received. A 'cancelled' document also fails to
   * transition, and answering "already received" to that would be a lie the caller has no
   * way to detect.
   */
  alreadyReceived: boolean;
};

export async function markDocumentReceived(
  tx: Tx, documentId: string, at: Date,
): Promise<ReceiptResult> {
  const updated = await tx.update(documents)
    .set({ status: 'received', receivedAt: at })
    .where(and(
      eq(documents.id, documentId),
      inArray(documents.status, [...RECEIVABLE_STATUSES]),
    ))
    .returning();

  const moved = updated[0];
  if (moved) return { row: moved, transitioned: true, alreadyReceived: false };

  // Either it does not exist, it is not ours (RLS returns no row, not an error), or it is in
  // a status a receipt cannot move.
  const current = await tx.select().from(documents)
    .where(eq(documents.id, documentId)).limit(1);
  const row = current[0] ?? null;
  return {
    row,
    transitioned: false,
    alreadyReceived: row?.status === 'received',
  };
}
