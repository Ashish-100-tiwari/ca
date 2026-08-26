/**
 * The daily send cap and the per-contact reply rate limit.
 *
 * Both exist to protect something that cannot be bought back. The daily cap protects the
 * tenant's own Gmail account: exceed Google's limit (~500 recipients/day consumer, ~2000
 * Workspace) and sending is throttled for up to 24 hours, which for a CA firm mid-filing
 * season means their real correspondence stops too. The per-contact limit protects the
 * firm's relationship with its client, and is the second half of loop safety — the header
 * checks in headers.ts catch a machine that announces itself, and this catches one that
 * does not.
 *
 * The plan's requirement is that the cap *defers rather than drops*. So nothing here
 * throws when a limit is reached: it reports that there was no room, and the caller leaves
 * the message queued with a `deferred_until`.
 */
import { and, eq, gt, gte, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { messages, sendQuota, tenants } from '../db/schema.ts';

export type Reservation =
  | { reserved: true; used: number; cap: number }
  | { reserved: false; used: number; cap: number };

/**
 * Takes one slot out of the tenant's allowance for `sendDate`, or reports that there is
 * none left.
 *
 * One statement, and that is the whole point. The obvious implementation — count today's
 * sends, compare to the cap, then send — has a gap between the count and the send in which
 * every concurrent worker sees the same count and every one of them believes it has room.
 * `INSERT ... ON CONFLICT DO UPDATE ... WHERE used < cap RETURNING used` cannot be
 * interleaved: the second writer blocks on the row lock the first one took, re-evaluates
 * `used < cap` against the committed value, and gets no row back if the first filled the
 * last slot. The lock is per tenant per day, so tenants never wait on each other.
 *
 * A subtlety in that statement: `DO UPDATE ... WHERE` returns nothing when the predicate
 * is false, which is indistinguishable at the protocol level from "nothing to insert". So
 * a no-row result means "no room" and is not an error — but it does mean we then have to
 * read the row to report the true `used`, which is why the failure path costs one more
 * query than the success path.
 */
export async function reserveSendSlot(
  tx: Tx, tenantId: string, sendDate: string, cap: number,
): Promise<Reservation> {
  if (!Number.isInteger(cap) || cap < 0) {
    throw new Error(`daily send cap must be a non-negative integer, got ${cap}`);
  }
  // A cap of 0 would make the INSERT below insert a first row with used = 1, since ON
  // CONFLICT only fires on the second call. Handled here rather than in SQL because it is
  // the "sending is switched off for this tenant" case and should not write a quota row.
  if (cap === 0) return { reserved: false, used: 0, cap };

  const claimed = await tx.execute<{ used: number }>(sql`
    insert into send_quota (tenant_id, send_date, used)
    values (${tenantId}, ${sendDate}, 1)
    on conflict (tenant_id, send_date) do update
      set used = send_quota.used + 1
      where send_quota.used < ${cap}
    returning used
  `);

  const used = claimed.rows[0]?.used;
  if (used !== undefined) return { reserved: true, used, cap };

  const current = await tx.select({ used: sendQuota.used }).from(sendQuota)
    .where(and(eq(sendQuota.tenantId, tenantId), eq(sendQuota.sendDate, sendDate)));
  return { reserved: false, used: current[0]?.used ?? cap, cap };
}

/**
 * Puts a slot back.
 *
 * Called only for failures that provably happened before Gmail could have accepted the
 * message — see `isRefundableSendError`. The default is deliberately *not* to refund,
 * which costs the tenant a slot it did not use, because the opposite mistake is worse: a
 * send that timed out after DATA may well have been delivered and counted against the real
 * Gmail limit, and refunding it lets us walk past a limit we cannot see.
 *
 * `used > 0` in the predicate so a double refund cannot drive the counter negative and
 * hand out a slot that was never taken.
 */
export async function refundSendSlot(
  tx: Tx, tenantId: string, sendDate: string,
): Promise<boolean> {
  const rows = await tx.update(sendQuota)
    .set({ used: sql`${sendQuota.used} - 1` })
    .where(and(
      eq(sendQuota.tenantId, tenantId),
      eq(sendQuota.sendDate, sendDate),
      gt(sendQuota.used, 0),
    ))
    .returning({ used: sendQuota.used });
  return rows.length > 0;
}

/** How much of the day is gone, for the admin view and for logging a deferral. */
export async function quotaUsage(
  tx: Tx, tenantId: string, sendDate: string,
): Promise<{ used: number; cap: number }> {
  const [tenant] = await tx.select({ cap: tenants.dailySendCap }).from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw new Error(`no such tenant, or not visible in this transaction: ${tenantId}`);
  const [row] = await tx.select({ used: sendQuota.used }).from(sendQuota)
    .where(and(eq(sendQuota.tenantId, tenantId), eq(sendQuota.sendDate, sendDate)));
  return { used: row?.used ?? 0, cap: tenant.cap };
}

// ------------------------------------------------------ per-contact rate limit

/**
 * How many messages one contact may receive in an hour.
 *
 * Three, not one. One would be too tight for legitimate traffic: a client who emails
 * three separate questions in ten minutes should get three answers, and a document request
 * plus a compliance reminder on the same morning are two different facts the client needs.
 * Three is loose enough for all of that and still hard-stops a loop, because a loop does
 * not send four messages an hour — it sends four hundred.
 */
export const CONTACT_HOURLY_LIMIT = 3;

/**
 * Outbound messages to this contact since `since`. Case-insensitive on the address.
 *
 * Counted on `created_at`, not `sent_at`: the window has to cover messages we have decided
 * to send but not yet sent, or a loop queues its whole burst before the first one leaves and
 * every check in the burst passes. `created_at` is also NOT NULL, where a NULL `sent_at`
 * silently falls out of any comparison.
 */
export async function contactSendCount(
  tx: Tx, tenantId: string, contact: string, since: Date,
): Promise<number> {
  const rows = await tx.select({ n: sql<number>`count(*)::int` }).from(messages)
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.direction, 'outbound'),
      sql`lower(${messages.contact}) = lower(${contact})`,
      gte(messages.createdAt, since),
    ));
  return rows[0]?.n ?? 0;
}

/** True when this contact has already had its hour's worth. */
export async function contactRateLimited(
  tx: Tx, tenantId: string, contact: string, now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - 3_600_000);
  return (await contactSendCount(tx, tenantId, contact, since)) >= CONTACT_HOURLY_LIMIT;
}

// ------------------------------------------------------ classifying a send failure

/**
 * Did this failure happen before the message could have been accepted?
 *
 * Nodemailer puts a short code on its errors, and the codes divide cleanly into "the
 * server told us no" and "we do not know what happened":
 *
 *   EAUTH       authentication was refused, so the session never got as far as MAIL FROM
 *   ECONNECTION the TCP connection or the TLS handshake failed
 *   EDNS        the hostname did not resolve
 *   EENVELOPE   the server rejected the sender or every recipient
 *   EMESSAGE    the server rejected the message data with a reply code
 *
 * and the ambiguous ones:
 *
 *   ETIMEDOUT   we stopped waiting; the server may have accepted and been slow to say so
 *   ESOCKET     the socket broke, possibly in the middle of DATA
 *
 * A numeric `responseCode` is treated as decisive on its own even when the code is
 * unfamiliar, because an SMTP reply *is* the server telling us what it did.
 *
 * The consequence of getting this wrong in each direction is asymmetric, which is what
 * decides the default: refunding a slot we actually spent lets us exceed the real Gmail
 * limit and get the account throttled, while not refunding one wastes a single send out of
 * a few hundred. So anything unrecognised is not refundable.
 */
export function isRefundableSendError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; responseCode?: unknown };
  if (typeof e.responseCode === 'number' && e.responseCode >= 400) return true;
  const code = typeof e.code === 'string' ? e.code : '';
  return ['EAUTH', 'ECONNECTION', 'EDNS', 'EENVELOPE', 'EMESSAGE'].includes(code);
}

/**
 * Is it worth trying this one again later?
 *
 * A 5xx reply and a refused authentication are settled facts — retrying tonight sends the
 * same message to the same rejection, and for EAUTH it does it with a credential Google
 * may be counting failures against. A 4xx, a timeout or a broken socket are the transient
 * cases the queue's `deferred_until` exists for.
 */
export function isRetryableSendError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return true;
  const e = err as { code?: unknown; responseCode?: unknown };
  if (typeof e.responseCode === 'number' && e.responseCode >= 500) return false;
  const code = typeof e.code === 'string' ? e.code : '';
  if (code === 'EAUTH' || code === 'EENVELOPE') return false;
  return true;
}
