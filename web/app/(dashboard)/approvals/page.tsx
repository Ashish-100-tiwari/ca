/**
 * The queue. The first screen of Phase 5 and the reason the phase exists: until now the only way
 * to release an AI-written reply was a POST with an internal token.
 *
 * Oldest first, because the oldest row is the client who has been waiting longest — the backend
 * orders it that way and this page deliberately offers no way to re-sort. A queue you can sort
 * newest-first is a queue whose tail never gets read.
 *
 * Server-rendered on every request, no client JavaScript at all. `force-dynamic` because the
 * default for a page with no dynamic APIs is to prerender it at build time, and a build-time
 * snapshot of one firm's queue served to everyone is the worst bug this product could have.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { ago, kindLabel, needsAttention } from '@/lib/format';
import type { QueuePage } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Approvals' };

export default async function ApprovalsPage() {
  const user = await requireSession();
  const res = await callAsUser<QueuePage>('/app/approvals?limit=50');

  // The session was live a moment ago in requireSession, so a 401 here means it ended between the
  // two calls — revoked, or the user suspended. Back to the login form rather than an error.
  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok) {
    return (
      <main>
        <h1>Awaiting approval</h1>
        <p className="error" role="alert">Could not load the queue: {res.error}</p>
      </main>
    );
  }

  const { data: rows, total, limit } = res.data;
  const now = new Date();

  return (
    <main>
      <h1>Awaiting approval</h1>
      <p className="sub">
        {total === 0
          ? 'Nothing is waiting. Replies appear here when a client asks something that needs an answer.'
          : `${total} ${total === 1 ? 'reply' : 'replies'} written and not yet sent${
            total > rows.length ? `, showing the ${limit} oldest` : ''
          }.`}
        {' '}
        {/* Said once, here, because it is the fact that makes the queue safe to leave alone:
            nothing on this screen has been sent, and nothing on it will be until it is approved. */}
        Nothing here has been sent to a client.
      </p>

      {rows.length === 0 ? (
        <p className="empty">The queue is empty.</p>
      ) : (
        <ul className="queue">
          {rows.map((row) => (
            <li key={row.id} className={needsAttention(row.draftStatus) ? 'attention' : undefined}>
              <Link href={`/approvals/${row.id}`}>
                <div className="subject">{row.subject || '(no subject)'}</div>
                <div className="meta">
                  <span className="tag">{kindLabel(row.draftKind)}</span>
                  {needsAttention(row.draftStatus) && (
                    // Named rather than coloured only, because colour alone is not a signal to
                    // everyone reading this screen.
                    <span className="tag attention">template wording</span>
                  )}
                  {row.contact} · waiting {ago(row.createdAt, now)}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {user.role !== 'partner' && (
        // The backend refuses both approve and reject for a non-partner (see domain/approval.ts),
        // so saying so up front is kinder than a 403 after typing a reply.
        <p className="notice">
          You can read everything here. Approving or declining a reply is a partner&rsquo;s
          decision, because these messages state a client&rsquo;s tax position.
        </p>
      )}
    </main>
  );
}
