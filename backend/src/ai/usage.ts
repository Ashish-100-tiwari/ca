/**
 * The per-tenant daily AI rate limit the plan asks for.
 *
 * Deliberately the same shape as `reserveSendSlot` in src/email/quota.ts, down to the single
 * `INSERT ... ON CONFLICT DO UPDATE ... WHERE calls < cap RETURNING calls` statement, because the
 * problem is the same one: several workers, one counter, and a count-then-act implementation that
 * lets every concurrent worker read the same number and each believe it has room. Two similar
 * files rather than one shared abstraction is the honest trade here — the two counters mean
 * different things (one protects a Gmail account from being throttled, one protects a token
 * budget), they will diverge when a provider starts charging by token rather than by call, and the
 * duplicated statement is nine lines.
 *
 * What it protects is narrower than it looks, and worth being precise about. Reaching this cap
 * cannot stop a client being told about their filing: it downgrades the message to the template
 * that is already in the row. So the cap has no availability cost at all — it trades wording for
 * predictable spend, which is what makes a firm on a free tier safe to switch on.
 */
import { and, eq, gt, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { aiUsage, tenants } from '../db/schema.ts';

export type AiReservation =
  | { reserved: true; calls: number; cap: number }
  | { reserved: false; calls: number; cap: number };

/**
 * Takes one model call out of the tenant's allowance for `usageDate`.
 *
 * Reserved *before* the request goes out, not after it returns, and that ordering is the only one
 * that is safe: a provider that has generated tokens has charged for them whether or not we ever
 * see the response, so a counter incremented on success undercounts exactly the calls that cost
 * money and produced nothing. The reverse error — counting a call that never happened — is given
 * back explicitly by `refundAiCall`, and only where the provider provably did no work.
 */
export async function reserveAiCall(
  tx: Tx, tenantId: string, usageDate: string, cap: number,
): Promise<AiReservation> {
  if (!Number.isInteger(cap) || cap < 0) {
    throw new Error(`daily AI cap must be a non-negative integer, got ${cap}`);
  }
  // As in quota.ts: ON CONFLICT only fires on the second call, so a cap of 0 would let the very
  // first insert through. This is the "no AI for this tenant" switch and it must write nothing.
  if (cap === 0) return { reserved: false, calls: 0, cap };

  const claimed = await tx.execute<{ calls: number }>(sql`
    insert into ai_usage (tenant_id, usage_date, calls)
    values (${tenantId}, ${usageDate}, 1)
    on conflict (tenant_id, usage_date) do update
      set calls = ai_usage.calls + 1
      where ai_usage.calls < ${cap}
    returning calls
  `);

  const calls = claimed.rows[0]?.calls;
  if (calls !== undefined) return { reserved: true, calls, cap };

  const current = await tx.select({ calls: aiUsage.calls }).from(aiUsage)
    .where(and(eq(aiUsage.tenantId, tenantId), eq(aiUsage.usageDate, usageDate)));
  return { reserved: false, calls: current[0]?.calls ?? cap, cap };
}

/**
 * Puts a call back, for a failure that provably generated no tokens.
 *
 * The judgement lives on `AiError.refundable` — a 429, a connection refused, a timeout before any
 * response arrived. A 200 whose content we could not use is *not* refundable: those tokens exist
 * and somebody is paying for them. `calls > 0` so a double refund cannot drive the counter
 * negative and hand out an allowance nobody paid for.
 */
export async function refundAiCall(
  tx: Tx, tenantId: string, usageDate: string,
): Promise<boolean> {
  const rows = await tx.update(aiUsage)
    .set({ calls: sql`${aiUsage.calls} - 1` })
    .where(and(
      eq(aiUsage.tenantId, tenantId),
      eq(aiUsage.usageDate, usageDate),
      gt(aiUsage.calls, 0),
    ))
    .returning({ calls: aiUsage.calls });
  return rows.length > 0;
}

/** Where the tenant stands today. For the drafting report, the admin view, and logging. */
export async function aiUsageToday(
  tx: Tx, tenantId: string, usageDate: string,
): Promise<{ calls: number; cap: number }> {
  const [tenant] = await tx.select({ cap: tenants.dailyAiCap }).from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw new Error(`no such tenant, or not visible in this transaction: ${tenantId}`);
  const [row] = await tx.select({ calls: aiUsage.calls }).from(aiUsage)
    .where(and(eq(aiUsage.tenantId, tenantId), eq(aiUsage.usageDate, usageDate)));
  return { calls: row?.calls ?? 0, cap: tenant.cap };
}
