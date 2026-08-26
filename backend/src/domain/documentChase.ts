/**
 * When to chase a document, and — the part Phase 0 did not have — when to stop.
 *
 * Phase 0 chased pending documents every three days with no termination rule at all.
 * Leads auto-closed at four attempts and paid invoices stopped, but a document had no
 * equivalent: `Documents_Tracker.status` was a cell a human edited, and receipt detection
 * did not exist. So a client who never sent their sales register got an email about it
 * every three days, indefinitely. Nobody noticed in the prototype because the sheets were
 * small and someone was watching; at ten firms it is the thing that gets the sending
 * account flagged and the firm complained about.
 *
 * The cap here gives documents the rule leads already had. After
 * DOCUMENT_FOLLOWUP_CAP attempts the document becomes `stalled`: no more automated email,
 * and the partner is told. Stalled is not a failure state, it is a handover — the chase
 * has run out of things automation can usefully do, and a phone call is now cheaper than
 * a fifth email.
 *
 * This module is pure and has no database access on purpose. Two callers have to agree on
 * these numbers and it must be impossible for them to drift:
 *
 *   * the importer, which decides what a Phase 0 row already past the cap becomes on
 *     migration day (see mapping.ts) — without this, importing a document Phase 0 had
 *     chased six times would re-arm it and send a seventh on day one;
 *   * Phase 3's `Compute Pending Docs Needing Followup`, which replaces the prototype's
 *     code node.
 *
 * Phase 2 adds the other half of the answer: an attachment on a reply inside a document
 * request's thread marks the document `received`, which ends the chase properly. The cap
 * stays useful afterwards regardless, because a client can simply never reply.
 */

/**
 * Attempts after which a document stops being chased. Four, matching the lead rule, so
 * there is one number in the product rather than two — a firm that learns "we try four
 * times" should not find that documents are different.
 */
export const DOCUMENT_FOLLOWUP_CAP = 4;

/** Minimum whole days between follow-ups. Phase 0's interval, kept deliberately. */
export const DOCUMENT_FOLLOWUP_INTERVAL_DAYS = 3;

/**
 * Attempt at which the partner is copied in, per the plan's escalation rules. Lower than
 * the cap on purpose: the partner hears about it while there is still an attempt left to
 * spend, not once the chase is already over.
 */
export const DOCUMENT_ESCALATION_ATTEMPT = 3;

/** The fields of a document this decision depends on. */
export type ChaseState = {
  status: string;
  attempts: number;
  /** Null when the document has never been chased. */
  lastFollowupAt: Date | null;
  requestedAt: Date;
};

export type ChaseDecision =
  /** Send follow-up number `attempt`. `escalate` copies the partner in. */
  | { action: 'send'; attempt: number; escalate: boolean }
  /** Chased recently. `daysToWait` is how many whole days remain before the next one. */
  | { action: 'wait'; daysToWait: number }
  /** The cap is spent. Set status to 'stalled' and tell the partner. */
  | { action: 'stall'; attempts: number }
  /** Nothing to do: already received, already stalled, or cancelled. */
  | { action: 'none'; reason: string };

const DAY_MS = 86_400_000;

/**
 * Whole days between two instants, floored.
 *
 * Deliberately elapsed time rather than a calendar-day difference in the tenant's
 * timezone. The two disagree for a document chased at 23:00 — a calendar comparison would
 * call that "yesterday" and allow the next email 49 hours later, which reads to the client
 * as two emails in two days rather than the three-day cadence they were promised. The
 * *scheduling* of the daily run is timezone-aware (see todayInTimezone); the interval
 * between two chases is a duration, and durations do not have timezones.
 */
export const wholeDaysBetween = (from: Date, to: Date): number =>
  Math.floor((to.getTime() - from.getTime()) / DAY_MS);

/**
 * The single decision. `now` is injected rather than read, so this is testable and so a
 * batch run evaluates every document against one consistent instant.
 */
export function decideDocumentChase(state: ChaseState, now: Date): ChaseDecision {
  if (state.status === 'received') return { action: 'none', reason: 'already received' };
  if (state.status === 'stalled') return { action: 'none', reason: 'already stalled' };
  if (state.status === 'cancelled') return { action: 'none', reason: 'cancelled' };
  if (state.status !== 'pending') {
    // Unreachable while the CHECK constraint holds. Refusing to send is the safe read of
    // an unknown status: a missed follow-up is recoverable, an unexplained email is not.
    return { action: 'none', reason: `unknown status ${JSON.stringify(state.status)}` };
  }

  // Checked before the interval, so a document imported already past the cap stalls on the
  // first run instead of waiting three days to do it.
  if (state.attempts >= DOCUMENT_FOLLOWUP_CAP) {
    return { action: 'stall', attempts: state.attempts };
  }

  // A document never chased is measured from when it was requested, which is what makes
  // the first follow-up land three days after the request rather than immediately.
  const since = state.lastFollowupAt ?? state.requestedAt;
  const elapsed = wholeDaysBetween(since, now);
  if (elapsed < DOCUMENT_FOLLOWUP_INTERVAL_DAYS) {
    return { action: 'wait', daysToWait: DOCUMENT_FOLLOWUP_INTERVAL_DAYS - elapsed };
  }

  const attempt = state.attempts + 1;
  return { action: 'send', attempt, escalate: attempt >= DOCUMENT_ESCALATION_ATTEMPT };
}

/**
 * What a Phase 0 document row should become at import time.
 *
 * Kept next to the rule rather than in the importer so the cap has exactly one definition.
 * Returns null when the row imports unchanged.
 */
export function stalledOnImport(
  status: 'pending' | 'received', attempts: number,
): 'stalled' | null {
  return status === 'pending' && attempts >= DOCUMENT_FOLLOWUP_CAP ? 'stalled' : null;
}
