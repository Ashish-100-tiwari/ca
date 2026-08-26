/**
 * When to remind a client about a filing, and when to stop.
 *
 * Replaces the prototype's `Compute Days Until Due & Filter` code node. The stage names are
 * Phase 0's, unchanged: they appear in `job_runs`, in the drafting prompt that keys its tone
 * off them, and in the firm's own understanding of what the product does. What changed is the
 * overdue tail, which in Phase 0 sent one email a day forever — see ladder.ts for why, and for
 * why the pre-due rungs are now `>=` rather than `===`.
 *
 * Pure, and `today` is passed in rather than read. Two reasons beyond testability: every item
 * in a batch must be judged against one consistent "today", and "today" is the tenant's, not
 * the server's — a firm in Kolkata and a firm in Dubai disagree about it for five and a half
 * hours of every day.
 */
import { daysBetweenDates } from './dates.ts';
import { pickRung, type EscalationDecision, type Rung } from './ladder.ts';

export type ComplianceStage =
  | 'friendly_7d' | 'reminder_3d' | 'urgent_1d' | 'due_today'
  | 'overdue_d3' | 'overdue_d7' | 'overdue_d15';

/**
 * Days overdue, negative before the due date. Ascending, and that ordering is load-bearing —
 * `pickRung` walks it and stops at the first threshold it has not reached.
 *
 * Phase 0's four pre-due triggers are here unchanged in intent (7 days out, 3, 1, due today).
 * The three overdue rungs replace its single daily `overdue` stage: a filing still open more
 * than a fortnight after its due date has had every reminder automation can usefully send, and
 * the partner has been told twice by then. `overdue_d15` is the last one. There is no rung
 * after it, which is the whole point.
 */
export const COMPLIANCE_LADDER: readonly Rung<ComplianceStage>[] = [
  { threshold: -7, stage: 'friendly_7d' },
  { threshold: -3, stage: 'reminder_3d' },
  { threshold: -1, stage: 'urgent_1d' },
  { threshold: 0, stage: 'due_today' },
  { threshold: 3, stage: 'overdue_d3' },
  { threshold: 7, stage: 'overdue_d7' },
  { threshold: 15, stage: 'overdue_d15' },
];

/**
 * Days overdue past which the partner is copied in, per the plan's escalation rules and
 * Phase 0's `Severely Overdue Compliance?` condition (`days_overdue > 3`). Strictly greater,
 * as it was there.
 */
export const COMPLIANCE_ESCALATE_AFTER_DAYS_OVERDUE = 3;

/**
 * The `job_runs.stage` the partner escalation is claimed under.
 *
 * It is its own stage, and not a flag on the client's reminder, because the two answer to
 * different clocks. The client's rungs are 3, 7 and 15 days overdue; the escalation is "more than
 * three", which first becomes true on day 4 — a day when the ladder has nothing new to say. Ride
 * the escalation along with a client rung and the partner is told on day 7 instead, or never, if
 * the day-3 rung happened to be the last one that fired. A separate claim also means it survives
 * the client's mail being rate-limited, which matters: the escalation exists precisely because
 * emailing the client has not worked.
 */
export const COMPLIANCE_ESCALATION_STAGE = 'partner_overdue';

/** The fields of a compliance item this decision depends on. */
export type ComplianceState = {
  status: string;
  /** 'YYYY-MM-DD', straight from the `date` column. */
  dueDate: string;
};

export type ComplianceDecision =
  | {
    action: 'send';
    stage: ComplianceStage;
    /** Positive once the due date has passed; 0 before and on it. Phase 0's `days_overdue`. */
    daysOverdue: number;
    /** Positive before the due date. Phase 0's `days_until_due`. */
    daysUntilDue: number;
  }
  | { action: 'none'; reason: string };

export function decideComplianceReminder(
  state: ComplianceState,
  today: string,
  alreadySent: ReadonlySet<string>,
): ComplianceDecision {
  if (state.status === 'filed') return { action: 'none', reason: 'already filed' };
  if (state.status === 'waived') return { action: 'none', reason: 'waived' };
  if (state.status !== 'open') {
    // Unreachable while the CHECK constraint holds. Refusing to send is the safe reading of an
    // unknown status: a missed reminder is recoverable, an unexplained email to a client is not.
    return { action: 'none', reason: `unknown status ${JSON.stringify(state.status)}` };
  }

  const daysOverdue = daysBetweenDates(state.dueDate, today);
  const picked = pickRung(COMPLIANCE_LADDER, daysOverdue, alreadySent);
  if (picked.action === 'none') return picked;

  return {
    action: 'send',
    stage: picked.stage,
    daysOverdue: Math.max(daysOverdue, 0),
    daysUntilDue: -daysOverdue,
  };
}

/**
 * Whether to tell the partner about this filing, once, ever.
 *
 * Evaluated independently of whether a client reminder went out today — see
 * `COMPLIANCE_ESCALATION_STAGE`. `alreadySent` is the same set the ladder uses, so the "once,
 * ever" comes from the same durable record and not from a second flag that could disagree with it.
 */
export function decideComplianceEscalation(
  state: ComplianceState,
  today: string,
  alreadySent: ReadonlySet<string>,
): EscalationDecision {
  if (state.status !== 'open') return { escalate: false, reason: `status ${state.status}` };
  if (alreadySent.has(COMPLIANCE_ESCALATION_STAGE)) {
    return { escalate: false, reason: 'partner already told' };
  }

  const daysOverdue = daysBetweenDates(state.dueDate, today);
  if (daysOverdue <= COMPLIANCE_ESCALATE_AFTER_DAYS_OVERDUE) {
    return { escalate: false, reason: 'not overdue enough' };
  }
  return { escalate: true, daysOverdue };
}
