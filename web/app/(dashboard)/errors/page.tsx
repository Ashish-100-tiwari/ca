/**
 * The error log. Phase 0's Error_Log tab, and the seventh of the seven.
 *
 * **Read-only, and enforced one layer below this screen.** Migration 0002 grants the application
 * role `SELECT, INSERT` on `errors` and nothing else — no UPDATE, no DELETE. A log a firm can edit is
 * not a log, and rather than offering a button that would earn a 42501 from Postgres, there is no
 * button. What a firm can do about a row here is fix the cause.
 *
 * Only this firm's failures appear. A platform-level failure is recorded with `tenant_id IS NULL`,
 * and the row-level policy compares `tenant_id = app_current_tenant()`, which is never true of NULL —
 * so our own infrastructure's errors are invisible here by the same mechanism that keeps one firm's
 * clients invisible to another.
 *
 * `payload` is shown as it was stored. It is the context that makes an error actionable — which
 * message, which client, which pass — and pretty-printing it is the most useful thing this screen
 * can do with it.
 */
import type { Metadata } from 'next';
import { requireSession } from '@/lib/session';
import { ago, stamp } from '@/lib/format';
import type { ErrorPage } from '@/lib/types';
import Pager from '../_components/Pager';
import { fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Error log' };

const KEYS = ['q', 'source', 'since', 'limit', 'offset'] as const;

/** Two-space JSON, or the value as it stands if it is not an object. */
function payloadText(payload: unknown): string | null {
  if (payload === null || payload === undefined) return null;
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    // A cycle cannot survive a trip through JSON.parse, so this is close to unreachable — but a
    // throw here would take the whole page down over one bad row.
    return String(payload);
  }
}

export default async function ErrorsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const user = await requireSession();
  const search = await searchParams;
  const res = await fetchList<ErrorPage>('/app/errors', search, KEYS);
  const now = new Date();

  return (
    <main>
      <h1>Error log</h1>
      <p className="sub">
        What has failed in the firm&rsquo;s automation — a send that was refused, a pass that could
        not finish. Newest first. Nothing here can be edited or cleared: it is a record, and the
        database itself refuses the firm write access to it.
      </p>

      <form className="toolbar" method="get" action="/errors">
        <input
          type="search"
          name="q"
          defaultValue={first(search.q)}
          placeholder="Search the message or source"
          aria-label="Search the message or source"
          maxLength={160}
        />
        <select name="source" defaultValue={first(search.source)} aria-label="Source">
          <option value="">Any source</option>
          {res.ok && res.data.sources.map((row) => (
            <option key={row.source} value={row.source}>{row.source} ({row.count})</option>
          ))}
        </select>
        <select name="since" defaultValue={first(search.since)} aria-label="Since">
          <option value="">All time</option>
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
        </select>
        <button type="submit">Search</button>
      </form>

      {!res.ok ? (
        <p className="error" role="alert">Could not load the log: {res.error}</p>
      ) : res.data.data.length === 0 ? (
        <p className="empty">
          {first(search.q) || first(search.source) || first(search.since)
            ? 'Nothing in the log matches that.'
            : 'Nothing has failed. This is the screen you want to be empty.'}
        </p>
      ) : (
        <>
          <ul className="queue">
            {res.data.data.map((row) => {
              const payload = payloadText(row.payload);
              return (
                <li key={row.id}>
                  <div className="qa">
                    <div className="meta">
                      <span className="tag tone-bad">{row.source}</span>
                      {stamp(row.occurredAt, user.timezone)}
                      {' · '}{ago(row.occurredAt, now)}
                    </div>
                    <pre className="body-text">{row.message}</pre>
                    {payload && (
                      <details>
                        <summary className="hint">Context</summary>
                        <pre className="body-text">{payload}</pre>
                      </details>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          <Pager
            path="/errors"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="failures"
          />
        </>
      )}
    </main>
  );
}
