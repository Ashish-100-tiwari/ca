/**
 * When to follow up a lead, and when to let it go.
 *
 * Replaces the prototype's `Compute Leads Needing Followup` and `Compute Next Followup /
 * Status` code nodes, and unlike the compliance and invoice rules this one is a faithful port:
 * Phase 0's lead flow already terminated. It followed up when `followup_date` had arrived,
 * moved the date three days out, and closed the lead at four attempts. That is the rule the
 * document chase was given in Phase 1 and the one the reminder ladders were given in Phase 3,
 * so there is nothing to fix here — only somewhere better to put it.
 *
 * The numbers are imported rather than restated. A firm that learns "we try four times, three
 * days apart" should not discover that leads are different from documents, and two copies of a
 * constant is how they end up different.
 */
import { DOCUMENT_FOLLOWUP_CAP, DOCUMENT_FOLLOWUP_INTERVAL_DAYS } from './documentChase.ts';
import { addDaysToDate } from './dates.ts';

/** Attempts after which a lead is closed rather than chased again. */
export const LEAD_FOLLOWUP_CAP = DOCUMENT_FOLLOWUP_CAP;

/** Days between follow-ups. Phase 0 moved `followup_date` three days out after each one. */
export const LEAD_FOLLOWUP_INTERVAL_DAYS = DOCUMENT_FOLLOWUP_INTERVAL_DAYS;

/**
 * Statuses that end the conversation. `cold_closed` is what this rule itself sets; the other
 * two are set by a human or by the inbound router when the lead replies.
 */
export const LEAD_CLOSED_STATUSES: readonly string[] = ['converted', 'lost', 'cold_closed'];

export type LeadState = {
  status: string;
  /** 'YYYY-MM-DD', or null for a lead nobody has scheduled a follow-up for. */
  followupDate: string | null;
  attempts: number;
};

export type LeadDecision =
  /** Send follow-up number `attempt`. `closesAfter` means this is the last one. */
  | { action: 'send'; attempt: number; closesAfter: boolean }
  /** The cap is spent and nothing was sent. Set status to 'cold_closed'. */
  | { action: 'close'; attempts: number }
  /** Scheduled for later. */
  | { action: 'wait'; until: string }
  | { action: 'none'; reason: string };

export function decideLeadFollowup(state: LeadState, today: string): LeadDecision {
  if (LEAD_CLOSED_STATUSES.includes(state.status)) {
    return { action: 'none', reason: `already ${state.status}` };
  }

  // Checked before the date, so a lead imported at or past the cap closes on the first run
  // instead of waiting for a follow-up date that will then be refused. The same ordering as
  // decideDocumentChase, for the same reason.
  if (state.attempts >= LEAD_FOLLOWUP_CAP) {
    return { action: 'close', attempts: state.attempts };
  }

  // No date is not "follow up now". Phase 0 skipped these rows and so does this: a lead with no
  // `followup_date` is one nobody has decided to chase — most often a website enquiry that has
  // only just arrived and has not been classified yet.
  if (state.followupDate === null) {
    return { action: 'none', reason: 'no follow-up date set' };
  }
  if (state.followupDate > today) return { action: 'wait', until: state.followupDate };

  const attempt = state.attempts + 1;
  return { action: 'send', attempt, closesAfter: attempt >= LEAD_FOLLOWUP_CAP };
}

export type LeadUpdate = {
  attempts: number;
  status: string;
  /** null clears the column: nothing more is scheduled. */
  followupDate: string | null;
};

/**
 * What the lead row becomes after a follow-up has been queued.
 *
 * Phase 0's `Compute Next Followup / Status`, with one difference that is not a behaviour
 * change: it wrote an empty string into `followup_date` to clear it, because a Sheets cell has
 * no null. Here the column is a real `date` and gets a real NULL, which is also what the
 * partial index on `(tenant_id, followup_date)` needs in order to stop considering the row.
 */
export function nextLeadState(state: LeadState, today: string): LeadUpdate {
  const attempts = state.attempts + 1;
  if (attempts >= LEAD_FOLLOWUP_CAP) {
    return { attempts, status: 'cold_closed', followupDate: null };
  }
  return {
    attempts,
    status: state.status,
    followupDate: addDaysToDate(today, LEAD_FOLLOWUP_INTERVAL_DAYS),
  };
}
