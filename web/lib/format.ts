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
