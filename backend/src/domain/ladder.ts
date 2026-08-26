/**
 * The reminder ladder: one send per rung, ever.
 *
 * ---------------------------------------------------------------------------
 * This is the one place where Phase 3 deliberately does *not* reproduce Phase 0's behaviour,
 * so the reasoning belongs here rather than in a commit message.
 *
 * The prototype's compliance node computed `days_until_due` and matched it exactly: 7, 3, 1,
 * 0, and then `< 0` → `overdue`. Its invoice node did the same with brackets: 1–7 days
 * overdue → `overdue_mild`, 8–15 → `overdue_moderate`, >15 → `overdue_severe`. Both ran once
 * a day. Read that carefully and the tail is not a cadence, it is a loop: a filing that is
 * never filed matches `< 0` every single day, and an invoice that is never paid sits in
 * `overdue_mild` for a week and then `overdue_severe` forever. The client gets one email a
 * day, indefinitely, about the same thing. `job_runs` does not save us — its uniqueness
 * includes `run_date`, so tomorrow is a legitimately new send.
 *
 * Nobody noticed in the prototype for the same reason the document chase had no cap: the
 * sheets were small and someone was watching. At ten firms it is the thing that gets the
 * sending account flagged, and it is worse than the document case because the recipient is a
 * paying client being nagged daily about money.
 *
 * The exact-day matching has a second failure, in the other direction: it *loses* reminders.
 * `days === 7` is true on exactly one day, so if the scheduler does not run that morning — the
 * host was down, the tenant was suspended, the firm was onboarded on day 5 — the 7-day
 * heads-up is never sent at all. Phase 0 had no catch-up.
 *
 * A ladder fixes both with one idea. Each rung has a threshold on a single quantity that only
 * ever increases (days overdue, counting up through the due date from negative). A run picks
 * the *highest rung whose threshold has been reached* and sends it, unless that rung has been
 * sent before. So:
 *
 *   * every rung fires at most once in the life of the entity — the tail terminates, because
 *     the ladder has a last rung;
 *   * a missed morning is caught up the next day, because the test is `>=` and not `===`;
 *   * a firm onboarded late, or an invoice imported already 40 days overdue, gets the rung it
 *     has actually reached and not a burst of every rung below it.
 *
 * What is preserved from Phase 0 exactly: the stage vocabulary, which is what the firm sees in
 * `job_runs` and what the drafting prompts key their tone off, and the escalation thresholds.
 * ---------------------------------------------------------------------------
 */

/** One rung: send `stage` once `value` has reached `threshold`. */
export type Rung<S extends string> = {
  threshold: number;
  stage: S;
};

export type RungDecision<S extends string> =
  | { action: 'send'; stage: S }
  | { action: 'none'; reason: string };

/**
 * Whether to tell the partner about this entity, once, ever.
 *
 * Shared by the compliance and invoice rules, which escalate on the same shape of condition —
 * "more than N days overdue, and the partner has not been told yet" — and which claim it as a
 * `job_runs` stage of its own rather than as a passenger on a client reminder.
 */
export type EscalationDecision =
  | { escalate: true; daysOverdue: number }
  | { escalate: false; reason: string };

/**
 * The highest rung reached, or why nothing is to be sent.
 *
 * `alreadySent` is the set of stages this entity has already been sent — read from `job_runs`,
 * which is the only durable record of what left the building. It must contain only stages that
 * were actually dispatched: a stage the rate limiter refused is *not* in it, so it is retried
 * tomorrow rather than lost.
 *
 * `ladder` must be ordered by ascending threshold. Not sorted defensively here: a
 * mis-ordered ladder is a typo in a constant two files away, and finding it as a test failure
 * on the constant is better than silently reindexing it at runtime for every entity.
 */
export function pickRung<S extends string>(
  ladder: readonly Rung<S>[],
  value: number,
  alreadySent: ReadonlySet<string>,
): RungDecision<S> {
  let reached: Rung<S> | null = null;
  for (const rung of ladder) {
    if (value >= rung.threshold) reached = rung;
    else break;
  }

  if (!reached) return { action: 'none', reason: 'too early for the first reminder' };
  // Only the rung reached is considered. A lower rung that was never sent stays unsent —
  // catching up three weeks of missed reminders in one morning is a worse failure than the
  // one it fixes, and it is exactly what the client experiences as the system malfunctioning.
  if (alreadySent.has(reached.stage)) {
    return { action: 'none', reason: `already sent ${reached.stage}` };
  }
  return { action: 'send', stage: reached.stage };
}
