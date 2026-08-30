/**
 * Client questions, and what the firm said back. Phase 0's Query_Log tab.
 *
 * **Read-only, and not because a feature is missing.** The sheet had a `query_text` column and an
 * `ai_response` column on one row, which quietly asserted two things that are not true: that every
 * question gets exactly one answer, and that the answer exists at the moment the question is logged.
 * Here the question is an inbound `messages` row and the answer is an outbound one in the same
 * thread, so a question nobody has answered yet shows up *as* unanswered — which is the state a firm
 * most needs to see and the one the spreadsheet could not represent.
 *
 * There is nothing to create: a question is created by a client sending an email. There is nothing to
 * edit either — editing what a client asked, after the fact, would make this screen worthless as a
 * record. The thing you actually *do* to a question is approve the reply, and that has its own
 * screen: every unsent draft below links to it.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { ago, stamp, statusOf } from '@/lib/format';
import type { QueryPage } from '@/lib/types';
import Pager from '../_components/Pager';
import { fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Client questions' };

const KEYS = ['q', 'answered', 'limit', 'offset'] as const;

export default async function QueriesPage({ searchParams }: { searchParams: Promise<Query> }) {
  const user = await requireSession();
  const search = await searchParams;
  const res = await fetchList<QueryPage>('/app/queries', search, KEYS);
  const now = new Date();

  return (
    <main>
      <h1>Client questions</h1>
      <p className="sub">
        Everything clients have emailed in, newest first, with the firm&rsquo;s answer beside it.
        This screen is a record: questions arrive by email and cannot be added or edited here.
      </p>

      <form className="toolbar" method="get" action="/queries">
        <input
          type="search"
          name="q"
          defaultValue={first(search.q)}
          placeholder="Search the sender, subject or text"
          aria-label="Search the sender, subject or text"
          maxLength={160}
        />
        <select name="answered" defaultValue={first(search.answered)} aria-label="Answered">
          <option value="">Answered or not</option>
          <option value="no">Not answered yet</option>
          <option value="yes">Answered</option>
        </select>
        <button type="submit">Search</button>
      </form>

      {!res.ok ? (
        <p className="error" role="alert">Could not load the questions: {res.error}</p>
      ) : (
        <>
          {res.data.filteredInPage && (
            // Said plainly rather than papered over. Whether a question has an answer is decided
            // from a second query, page by page — see the backend's /app/queries — so this filter
            // narrows the page in front of you and the total below still counts every question that
            // matched the search. A screen that quietly showed "3 of 300" would be lying twice.
            <p className="notice">
              The answered filter applies to this page only. The count below is every question
              matching the search.
            </p>
          )}

          {res.data.data.length === 0 ? (
            <p className="empty">
              {first(search.q) || first(search.answered)
                ? 'No question matches that.'
                : 'No client has emailed a question in yet.'}
            </p>
          ) : (
            <ul className="queue">
              {res.data.data.map((row) => {
                const reply = row.reply;
                const status = reply ? statusOf(reply.status) : null;
                return (
                  <li key={row.id} className={reply ? undefined : 'attention'}>
                    <div className="qa">
                      <div className="meta">
                        <strong>{row.contact}</strong>
                        {' · '}{ago(row.createdAt, now)}
                        {row.subject ? ` · ${row.subject}` : ''}
                      </div>
                      {/* Unrendered, always. This is text a stranger emailed the firm. */}
                      <pre className="body-text">{row.body ?? '(no body stored)'}</pre>

                      {reply && status ? (
                        <div className="answer">
                          <div className="meta">
                            <span className={`tag tone-${status.tone}`}>{status.label}</span>
                            {reply.status === 'draft' && (
                              <Link href={`/approvals/${reply.id}`}>read and approve it →</Link>
                            )}
                            {reply.sentAt
                              ? ` sent ${stamp(reply.sentAt, user.timezone)}`
                              : ` written ${ago(reply.createdAt, now)}`}
                            {reply.aiModel ? ` · ${reply.aiModel}` : ''}
                          </div>
                          <pre className="body-text">{reply.body ?? '(no body stored)'}</pre>
                        </div>
                      ) : (
                        <p className="unanswered">
                          Nothing has been sent back in this conversation yet.
                        </p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <Pager
            path="/queries"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="questions"
          />
        </>
      )}
    </main>
  );
}
