/**
 * Rendering timestamps and the pipeline's vocabulary for people.
 *
 * All of it runs on the server, inside a Server Component, which is what keeps it out of the
 * hydration-mismatch trap: a `new Date()` evaluated once on the server and again in the browser
 * gives two different answers and React warns about the second one. Nothing here is called from a
 * client component.
 *
 * Every absolute time is rendered in the *firm's* timezone, passed in from the session rather than
 * read from a module constant. A CA firm's whole product is deadlines; showing one in the server's
 * UTC would be a date somebody acts on.
 */

/**
 * "3 hours ago". Used in the queue, where the only question is how long a client has been waiting
 * and an exact timestamp is noise across fifty rows.
 *
 * Rounded down deliberately: "2 days" for something 2.9 days old understates the wait, which is
 * the safe direction — a queue that flatters itself is a queue that gets ignored.
 */
export function ago(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return 'unknown';

  const seconds = Math.round((now.getTime() - then) / 1000);
  // A clock skew between the app and the database can put a row a few seconds in the future.
  // "in 4 seconds" for a message that has just arrived reads as a bug, so it is called what it is.
  if (seconds < 60) return 'just now';

  // [name, seconds per unit, the age at which the next unit takes over].
  for (const [unit, size, until] of [
    ['minute', 60, 3600], ['hour', 3600, 86400], ['day', 86400, 30 * 86400],
  ] as const) {
    if (seconds < until) {
      const n = Math.floor(seconds / size);
      return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
    }
  }
  // Past a month the age has stopped being the useful fact — a draft this old is a process
  // problem, not a queue position — so give the date instead.
  return new Date(iso).toISOString().slice(0, 10);
}

/** "18 Mar 2026, 14:05" in the firm's timezone. For the detail screen, where exactness matters. */
export function stamp(iso: string | null, timezone: string): string {
  if (!iso) return '—';
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false,
      timeZone: timezone,
    }).format(at);
  } catch {
    // An unrecognised IANA name throws rather than falling back, and a bad row in `tenants` must
    // not be a blank page. ISO is ugly and unambiguous, which is the right failure.
    return at.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

/**
 * The draft kinds that reach this queue, in words a partner uses.
 *
 * Only the support-reply chains produce a `draft` status (see the note at the top of the backend's
 * app.ts), so this map is short. An unknown key falls through to the raw value rather than to
 * "Unknown": if a new chain starts drafting, seeing `gst_query_reply` on screen is how we find out,
 * and a label that hides it is a label that delays the fix.
 */
const KINDS: Record<string, string> = {
  support_reply: 'Client question',
  lead_reply: 'New enquiry',
  doc_followup: 'Document chase',
};

export const kindLabel = (kind: string | null): string =>
  (kind ? KINDS[kind] ?? kind : 'Reply');

/**
 * Whether a row needs a second look before the wording is trusted.
 *
 * `draft_status` is the drafting pass's own outcome, and anything other than `drafted` means the
 * body on screen is the fallback template rather than something a model wrote for this client. It
 * still needs a decision — that is why the queue does not filter these out — but the reviewer
 * should know they are reading boilerplate.
 */
export const needsAttention = (draftStatus: string | null): boolean =>
  draftStatus !== null && draftStatus !== 'drafted';

/* ------------------------------------------------------------- the data screens */

/**
 * "18 Mar 2026" from a `YYYY-MM-DD` column, with no timezone conversion anywhere in it.
 *
 * A due date is a date, not an instant, and this is the one place that has to be said out loud:
 * `new Date('2026-03-18')` parses as midnight **UTC**, so rendering it in Asia/Kolkata is still the
 * 18th, but rendering it in America/New_York is the 17th — a filing deadline shown a day early, from
 * code that looks like it is being careful about timezones. So the string is split and named, and
 * nothing here constructs a Date at all.
 */
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

export function day(date: string | null): string {
  if (!date) return '—';
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!parts) return date;
  const month = MONTHS[Number(parts[2]) - 1];
  if (!month) return date;
  return `${parts[3]} ${month} ${parts[1]}`;
}

/**
 * Whole days from `today` to `date`, both `YYYY-MM-DD`. Negative when the date has passed.
 *
 * Both are parsed as UTC midnight, which is exactly right here: the offsets cancel, so the answer
 * is the number of calendar days between two labelled days and never off by one at a boundary.
 * `today` comes from the backend — Postgres computed it in the *firm's* timezone — so this agrees
 * with what the scheduler thinks the date is.
 */
export function daysBetween(today: string, date: string): number | null {
  const from = Date.parse(`${today}T00:00:00Z`);
  const to = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.round((to - from) / 86_400_000);
}

/** "in 3 days" · "today" · "9 days ago". The phrase a partner reads next to a deadline. */
export function whenDue(today: string, date: string | null): string {
  if (!date) return '';
  const days = daysBetween(today, date);
  if (days === null) return '';
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

/**
 * Money, in its own currency and grouped the way the reader expects.
 *
 * The amount arrives as a decimal string from numeric(14,2) and is handed to Intl as one: a float
 * round-trip is the classic way ₹0.05 becomes a discrepancy in a reminder, and the backend went to
 * some trouble to keep it a string all the way from the API. `Intl` is given the string via
 * `Number` only for grouping, which is safe at these magnitudes (< 2^53 paise), and the currency
 * decides the digit grouping — Indian lakh/crore grouping for INR, thousands for USD.
 */
export function money(amount: string, currency: string): string {
  const value = Number(amount);
  if (!Number.isFinite(value)) return `${amount} ${currency}`;
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency', currency, currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    }).format(value);
  } catch {
    // An unknown three-letter code throws rather than degrading, and a bad row must not blank the
    // page. The number with its code beside it is unambiguous, which is the right failure.
    return `${value.toFixed(2)} ${currency}`;
  }
}

/**
 * A status in words, and which colour it earns.
 *
 * The label map is per entity because the same word means different things: a `pending` document is
 * being chased and a `pending` anything else is not in this product. `tone` drives the tag's colour
 * and is never the only signal — the word is always there too, because colour alone is not
 * information to every reader.
 */
export type Tone = 'good' | 'warn' | 'bad' | 'plain';

const STATUS: Record<string, { label: string; tone: Tone }> = {
  active: { label: 'Active', tone: 'good' },
  inactive: { label: 'Inactive', tone: 'plain' },
  open: { label: 'Open', tone: 'warn' },
  filed: { label: 'Filed', tone: 'good' },
  waived: { label: 'Waived', tone: 'plain' },
  pending: { label: 'Pending', tone: 'warn' },
  stalled: { label: 'Stalled', tone: 'bad' },
  received: { label: 'Received', tone: 'good' },
  cancelled: { label: 'Cancelled', tone: 'plain' },
  unpaid: { label: 'Unpaid', tone: 'warn' },
  paid: { label: 'Paid', tone: 'good' },
  written_off: { label: 'Written off', tone: 'plain' },
  new: { label: 'New', tone: 'warn' },
  qualifying: { label: 'Qualifying', tone: 'warn' },
  converted: { label: 'Converted', tone: 'good' },
  lost: { label: 'Lost', tone: 'plain' },
  cold_closed: { label: 'No answer', tone: 'plain' },
  // Message statuses, on the activity list.
  queued: { label: 'Queued', tone: 'warn' },
  sent: { label: 'Sent', tone: 'good' },
  failed: { label: 'Failed', tone: 'bad' },
  skipped: { label: 'Not sent', tone: 'plain' },
  draft: { label: 'Awaiting approval', tone: 'warn' },
};

/** An unknown status shows its raw value rather than "Unknown": that is how a new one is noticed. */
export const statusOf = (status: string): { label: string; tone: Tone } =>
  STATUS[status] ?? { label: status, tone: 'plain' };
