/**
 * When to chase an unpaid invoice, and when to hand it to a human.
 *
 * Replaces the prototype's `Compute Invoice Reminder Stage` and `Compute Invoice Update Fields`
 * code nodes. Phase 0's stage vocabulary is kept exactly — `upcoming_3d`, `due_today`,
 * `overdue_mild`, `overdue_moderate`, `overdue_severe` — and its brackets become rungs on a
 * ladder, one send each, for the reasons in ladder.ts. Phase 0's brackets meant a client with
 * one unpaid invoice received a payment reminder every morning for as long as it went unpaid;
 * of everything in the prototype that is the one most likely to cost the firm the client.
 *
 * Two things Phase 0 did here that this does not, both because the schema is better than the
 * sheet was:
 *
 *   * it wrote `status = 'Overdue'`. There is no such status here: `invoices.status` is
 *     unpaid / paid / written_off, and "overdue" is a fact about `due_date` and today, derived
 *     wherever it is needed. A stored status that has to be recomputed daily is a cache with no
 *     invalidation, and the sheet's version was routinely wrong.
 *   * it wrote `last_reminder_date` as an ISO *timestamp* into a date-shaped column. Here
 *     `last_reminder_at` is a timestamptz and the reminder count is an integer, both updated in
 *     the same transaction that queues the mail.
 */
import { daysBetweenDates } from './dates.ts';
import { pickRung, type EscalationDecision, type Rung } from './ladder.ts';

export type InvoiceStage =
  | 'upcoming_3d' | 'due_today' | 'overdue_mild' | 'overdue_moderate' | 'overdue_severe';

/**
 * Ascending days overdue. Phase 0's brackets, one rung each:
 * its 1–7 window opens at day 1, its 8–15 at day 8, and its `> 15` at day 16.
 */
export const INVOICE_LADDER: readonly Rung<InvoiceStage>[] = [
  { threshold: -3, stage: 'upcoming_3d' },
  { threshold: 0, stage: 'due_today' },
  { threshold: 1, stage: 'overdue_mild' },
  { threshold: 8, stage: 'overdue_moderate' },
  { threshold: 16, stage: 'overdue_severe' },
];

/**
 * Days overdue past which the partner is told and `escalated` is set, from the plan
 * ("invoice >15 days overdue, also sets the escalated flag") and Phase 0's
 * `Severely Overdue Invoice?` condition. Strictly greater, as it was there — which is why the
 * `overdue_severe` rung sits at 16 and not 15.
 */
export const INVOICE_ESCALATE_AFTER_DAYS_OVERDUE = 15;

/**
 * The `job_runs.stage` the partner escalation is claimed under, separately from the client's
 * reminder — for the reasons in compliance.ts. Here the two happen to coincide on day 16, since
 * that is both the `overdue_severe` rung and the first day past the threshold; they are still
 * claimed apart, so the partner is told even on a day when the client's mail is refused by the
 * rate limiter. An unpaid invoice the client is ignoring is exactly when that matters.
 */
export const INVOICE_ESCALATION_STAGE = 'partner_overdue';

export type InvoiceState = {
  status: string;
  /** 'YYYY-MM-DD', straight from the `date` column. */
  dueDate: string;
};

export type InvoiceDecision =
  | {
    action: 'send';
    stage: InvoiceStage;
    /** Positive once the due date has passed; 0 before and on it. Phase 0's `days_overdue`. */
    daysOverdue: number;
  }
  | { action: 'none'; reason: string };

export function decideInvoiceReminder(
  state: InvoiceState,
  today: string,
  alreadySent: ReadonlySet<string>,
): InvoiceDecision {
  // A paid invoice stops being chased. This is one of the termination rules the plan asks to be
  // preserved, and it is the cheapest of them: the payment webhook sets status and paid_at
  // together, and this scan never sees the row again.
  if (state.status === 'paid') return { action: 'none', reason: 'paid' };
  if (state.status === 'written_off') return { action: 'none', reason: 'written off' };
  if (state.status !== 'unpaid') {
    return { action: 'none', reason: `unknown status ${JSON.stringify(state.status)}` };
  }

  const daysOverdue = daysBetweenDates(state.dueDate, today);
  const picked = pickRung(INVOICE_LADDER, daysOverdue, alreadySent);
  if (picked.action === 'none') return picked;

  return {
    action: 'send',
    stage: picked.stage,
    daysOverdue: Math.max(daysOverdue, 0),
  };
}

/**
 * Whether to tell the partner and set `invoices.escalated`, once, ever.
 *
 * The flag and the email are decided together on purpose: a dashboard showing an invoice as
 * escalated while nobody has been told, or a partner told about an invoice the dashboard shows as
 * ordinary, are both worse than either fact alone. They are written in one transaction.
 */
export function decideInvoiceEscalation(
  state: InvoiceState,
  today: string,
  alreadySent: ReadonlySet<string>,
): EscalationDecision {
  if (state.status !== 'unpaid') return { escalate: false, reason: `status ${state.status}` };
  if (alreadySent.has(INVOICE_ESCALATION_STAGE)) {
    return { escalate: false, reason: 'partner already told' };
  }

  const daysOverdue = daysBetweenDates(state.dueDate, today);
  if (daysOverdue <= INVOICE_ESCALATE_AFTER_DAYS_OVERDUE) {
    return { escalate: false, reason: 'not overdue enough' };
  }
  return { escalate: true, daysOverdue };
}
