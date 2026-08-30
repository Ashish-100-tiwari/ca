/**
 * Every message sent and received about one row.
 *
 * This is the answer to the question a partner actually has in front of an overdue invoice — "have
 * we chased this, and what did we say?" — and it is the fact Phase 0 could not hold. The spreadsheet
 * had a reminder count; it had no record of the reminders. A number without the wording behind it
 * is not something a firm can stand behind when a client says they were never told.
 *
 * Bodies are `<pre>` and never rendered as markup, for the same reason as on the approvals screen:
 * some of this text was written by a model from a client's own email, and interpreting it is the one
 * thing that must not happen. React escapes it; the whitespace is preserved because the paragraph
 * breaks are the only formatting these messages have.
 */
import { kindLabel, stamp, statusOf } from '@/lib/format';
import type { ActivityRow } from '@/lib/types';

export default function Activity({
  rows, timezone, subject,
}: {
  rows: readonly ActivityRow[];
  timezone: string;
  /** What this row is, for the empty sentence: "No emails have been sent about this invoice." */
  subject: string;
}) {
  if (rows.length === 0) {
    return (
      <p className="sub">
        No emails have been sent or received about this {subject}.
      </p>
    );
  }

  return (
    <ul className="thread">
      {rows.map((row) => {
        const inbound = row.direction === 'inbound';
        const status = statusOf(row.status);
        return (
          <li key={row.id} className={inbound ? 'inbound' : undefined}>
            <div className="who">
              {inbound ? 'From the client' : 'From the firm'}
              {' · '}
              {/* `sentAt` for something that went out, `createdAt` for something still queued —
                  and the distinction is the useful one: a queued reminder has not reached the
                  client yet, however long it has been on the record. */}
              {stamp(row.sentAt ?? row.createdAt, timezone)}
              {!inbound && (
                <>
                  {' · '}
                  <span className={`tag tone-${status.tone}`}>{status.label}</span>
                  {row.draftKind && <span className="tag">{kindLabel(row.draftKind)}</span>}
                </>
              )}
            </div>
            {row.subject && <div className="who"><strong>{row.subject}</strong></div>}
            {row.error && <p className="error" role="alert">{row.error}</p>}
            <pre className="body-text">{row.body ?? '(no body stored)'}</pre>
          </li>
        );
      })}
    </ul>
  );
}
