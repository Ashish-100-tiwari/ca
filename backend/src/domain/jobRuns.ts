/**
 * Job-run claiming: the "send this reminder at most once" primitive.
 *
 * Phase 0 protected against duplicate sends with a `last_reminder_date` cell that was
 * read, compared and written back in three separate Sheets calls. Two overlapping runs,
 * or one retry after a timeout, and the client gets the same reminder twice — the single
 * most damaging bug this product can have, because it is visible to the firm's clients
 * and it makes the firm look careless.
 *
 * Here the guarantee is a database constraint: UNIQUE (tenant_id, kind, entity_ref,
 * stage, run_date). Claiming is one INSERT ... ON CONFLICT DO NOTHING. If it returns a
 * row, this process owns the send. If it returns nothing, somebody already claimed it —
 * so don't send, and don't treat it as an error either.
 *
 * The order matters and is not negotiable: claim, then send, then mark sent. Sending
 * first and recording after leaves a window where a crash means a second send on the
 * next run.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { jobRuns } from '../db/schema.ts';

export type ClaimRequest = {
  tenantId: string;
  kind: string;
  entityRef: string;
  stage: string;
  /** 'YYYY-MM-DD' in the *tenant's* timezone — see todayInTimezone(). */
  runDate: string;
};

export type ClaimResult =
  | { claimed: true; id: string }
  | { claimed: false; reason: 'already_claimed' };

export async function claimJobRun(tx: Tx, req: ClaimRequest): Promise<ClaimResult> {
  const inserted = await tx
    .insert(jobRuns)
    .values({
      tenantId: req.tenantId,
      kind: req.kind,
      entityRef: req.entityRef,
      stage: req.stage,
      runDate: req.runDate,
      status: 'claimed',
    })
    .onConflictDoNothing({
      target: [jobRuns.tenantId, jobRuns.kind, jobRuns.entityRef, jobRuns.stage, jobRuns.runDate],
    })
    .returning({ id: jobRuns.id });

  const row = inserted[0];
  return row ? { claimed: true, id: row.id } : { claimed: false, reason: 'already_claimed' };
}

export async function settleJobRun(
  tx: Tx,
  tenantId: string,
  id: string,
  status: 'sent' | 'failed' | 'skipped',
  detail?: string,
): Promise<boolean> {
  const rows = await tx
    .update(jobRuns)
    .set({ status, ...(detail === undefined ? {} : { detail }) })
    .where(and(eq(jobRuns.tenantId, tenantId), eq(jobRuns.id, id)))
    .returning({ id: jobRuns.id });
  return rows.length > 0;
}

/**
 * A failed send should be retryable tomorrow but not re-attempted in a tight loop today.
 * Releasing the claim deletes the row so the next scheduled run can try again; use it
 * only for failures that are plausibly transient (SMTP timeout, daily cap reached), and
 * never after the message may have left the building.
 */
export async function releaseJobRun(tx: Tx, tenantId: string, id: string): Promise<boolean> {
  const rows = await tx
    .delete(jobRuns)
    .where(and(
      eq(jobRuns.tenantId, tenantId),
      eq(jobRuns.id, id),
      eq(jobRuns.status, 'claimed'),
    ))
    .returning({ id: jobRuns.id });
  return rows.length > 0;
}

/**
 * Today's date in a tenant's timezone, as 'YYYY-MM-DD'.
 *
 * Phase 0 leaned on the n8n instance timezone, so a firm on a server set to UTC got its
 * 9am reminders at 2:30pm. Postgres computes it here rather than Node, so run_date and
 * anything else the query does agree on what "today" means.
 */
export async function todayInTimezone(tx: Tx, timezone: string): Promise<string> {
  const result = await tx.execute<{ today: string }>(
    sql`select to_char((now() at time zone ${timezone})::date, 'YYYY-MM-DD') as today`,
  );
  const today = result.rows[0]?.today;
  if (!today) throw new Error(`could not resolve today in timezone ${timezone}`);
  return today;
}

/**
 * The tenant's local date *and* clock time, from one statement.
 *
 * The scheduler needs both — the date decides `run_date` and every due-date comparison, the
 * time decides which of the day's slots have been reached — and they have to agree with each
 * other. Two separate queries can straddle midnight and produce 23:59 on tomorrow's date, which
 * would claim tomorrow's slot rows a minute early and then find them already claimed when
 * tomorrow's first pass ran.
 */
export async function nowInTimezone(
  tx: Tx, timezone: string,
): Promise<{ date: string; time: string }> {
  const result = await tx.execute<{ date: string; time: string }>(sql`
    select to_char((now() at time zone ${timezone})::date, 'YYYY-MM-DD') as date,
           to_char((now() at time zone ${timezone}), 'HH24:MI')          as time`);
  const row = result.rows[0];
  if (!row?.date || !row.time) {
    throw new Error(`could not resolve the local time in timezone ${timezone}`);
  }
  return { date: row.date, time: row.time };
}
