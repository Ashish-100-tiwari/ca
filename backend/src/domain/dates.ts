/**
 * Calendar-day arithmetic on 'YYYY-MM-DD'.
 *
 * Every date this operates on is *already* localised: `due_date` and `followup_date` are
 * Postgres `date` columns, which carry no timezone at all, and "today" is produced by
 * `todayInTimezone()`, which asks Postgres for the date in the tenant's own timezone. So the
 * only job left is subtracting two calendar days, and the safe way to do that is to anchor
 * both at UTC midnight: the difference is then an exact multiple of 86,400,000 ms with no DST
 * transition anywhere near it. Anchoring at *local* midnight is the version that returns 0.96
 * days on the night a clock moves and then floors to the wrong answer.
 *
 * This is deliberately a different operation from `wholeDaysBetween()` in documentChase.ts,
 * which measures elapsed time between two instants. Both are correct for their own question
 * and neither is correct for the other's:
 *
 *   * "is this filing due in 3 days?" is a calendar question. A filing due on the 10th is due
 *     in 3 days on the 7th, whatever time of day it is.
 *   * "has it been 3 days since we last chased this document?" is a duration question. A
 *     document chased at 23:00 on the 7th has not been left alone for three days at 00:30 on
 *     the 10th, even though the calendar says otherwise, and emailing then reads to the client
 *     as two emails in two days rather than the cadence they were promised.
 *
 * Mixing them up is invisible in a test written at midday and produces off-by-one-day
 * reminders in production, which is the specific failure the plan warns about.
 */

const DAY_MS = 86_400_000;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * 'YYYY-MM-DD' → the UTC-midnight instant of that day.
 *
 * Throws rather than returning null on anything else. Every caller gets its dates from a
 * `date` column or from `todayInTimezone()`, so a malformed one is a bug in this codebase and
 * not bad user input; the prototype's version returned null here and silently dropped the row,
 * which is how a client stops getting reminders with nothing in any log to say why.
 */
export function parseIsoDate(value: string): Date {
  const m = ISO_DATE.exec(value);
  if (!m) throw new Error(`not a 'YYYY-MM-DD' date: ${JSON.stringify(value)}`);
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = Date.UTC(year, month - 1, day);
  const date = new Date(at);
  // Date.UTC rolls 2026-02-30 forward to March rather than rejecting it, so the round trip
  // back through the components is what actually validates the day-of-month.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day) {
    throw new Error(`not a real date: ${JSON.stringify(value)}`);
  }
  return date;
}

/** Whole calendar days from `from` to `to`. Negative when `to` is earlier. */
export function daysBetweenDates(from: string, to: string): number {
  return Math.round((parseIsoDate(to).getTime() - parseIsoDate(from).getTime()) / DAY_MS);
}

/** `date` shifted by whole days, as 'YYYY-MM-DD'. Handles month and year ends. */
export function addDaysToDate(date: string, days: number): string {
  const shifted = new Date(parseIsoDate(date).getTime() + days * DAY_MS);
  return shifted.toISOString().slice(0, 10);
}
