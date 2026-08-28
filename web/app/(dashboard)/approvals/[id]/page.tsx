/**
 * One draft, with everything needed to decide about it and nothing else.
 *
 * The thread is not decoration. Approving a reply without the client's question in front of you is
 * not review, it is clicking — and the question is a different row, joined by `thread_id` in the
 * backend. Newest first, because the message being answered is the one that matters and scrolling
 * past six months of history to reach it is how a reviewer stops reading.
 *
 * The screen shows a decided draft too (`status !== 'draft'`), read-only, because a partner asking
 * later "what did we say, and who released it?" should get an answer rather than a 404. The backend
 * looks the row up by id without filtering on status for exactly that reason.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { kindLabel, needsAttention, stamp } from '@/lib/format';
import type { ApprovalDetail, Envelope } from '@/lib/types';
import ReviewForm from './ReviewForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Review a reply' };

export default async function ApprovalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireSession();

  const res = await callAsUser<Envelope<ApprovalDetail>>(`/app/approvals/${id}`);
  if (!res.ok && res.status === 401) redirect('/login');
  // 404 covers both "no such id" and "another firm's message", because RLS makes them the same
  // answer — the row is not visible in this tenant's transaction, so there is nothing to
  // distinguish and nothing leaked by not distinguishing it.
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <main>
        <p className="error" role="alert">Could not load this draft: {res.error}</p>
        <p><Link href="/approvals">Back to the queue</Link></p>
      </main>
    );
  }

  const draft = res.data.data;
  const awaiting = draft.status === 'draft';
  const canDecide = awaiting && user.role === 'partner';

  return (
    <main>
      <p className="sub" style={{ marginBottom: '1rem' }}>
        <Link href="/approvals">← Back to the queue</Link>
      </p>

      <h1>{draft.subject || '(no subject)'}</h1>
      <p className="sub">
        <span className="tag">{kindLabel(draft.draftKind)}</span>
        {needsAttention(draft.draftStatus) && <span className="tag attention">template wording</span>}
        To {draft.client?.name ?? draft.contact}
        {draft.client?.name ? ` <${draft.contact}>` : ''}
        {' · drafted '}{stamp(draft.draftedAt ?? draft.createdAt, user.timezone)}
        {draft.aiModel ? ` · ${draft.aiModel}` : ' · no model'}
      </p>

      {needsAttention(draft.draftStatus) && (
        // The single most important warning on the screen. `draft_status` other than 'drafted'
        // means no model wrote this text for this client — it is the fallback template, and it may
        // be generic where the client asked something specific.
        <p className="notice">
          The model did not produce this wording
          {draft.draftStatus ? ` (${draft.draftStatus})` : ''}
          {draft.error ? `: ${draft.error}` : '.'}
          {' '}What is below is the fallback template. Read it as a starting point.
        </p>
      )}

      {!awaiting && (
        <p className="notice">
          This draft is <strong>{draft.status}</strong> and can no longer be decided here.
          {draft.error ? ` ${draft.error}.` : ''}
        </p>
      )}

      {awaiting && !canDecide && (
        <p className="notice">
          Approving or declining a reply is a partner&rsquo;s decision, because these messages state
          a client&rsquo;s tax position. You can read it here.
        </p>
      )}

      {canDecide ? (
        <div className="card">
          <ReviewForm id={draft.id} body={draft.body ?? ''} />
        </div>
      ) : (
        <div className="card">
          <h2 style={{ marginTop: 0 }}>Proposed reply</h2>
          {/* <pre> and not a rendered body: this text was written by a model from a client's own
              email, and the one thing it must never be is interpreted. React escapes it, and
              whitespace is preserved because the paragraph breaks are the formatting. */}
          <pre className="body-text">{draft.body ?? '(empty)'}</pre>
        </div>
      )}

      {draft.thread.length > 0 && (
        <>
          <h2>The conversation so far</h2>
          <ul className="thread">
            {draft.thread.map((msg) => (
              <li key={msg.id} className={msg.direction === 'inbound' ? 'inbound' : undefined}>
                <div className="who">
                  {msg.direction === 'inbound' ? 'From the client' : 'From the firm'}
                  {' · '}{stamp(msg.sentAt ?? msg.createdAt, user.timezone)}
                  {msg.subject && msg.subject !== draft.subject ? ` · ${msg.subject}` : ''}
                </div>
                <pre className="body-text">{msg.body ?? '(no body stored)'}</pre>
              </li>
            ))}
          </ul>
        </>
      )}

      {draft.thread.length === 0 && (
        <p className="sub" style={{ marginTop: '1.5rem' }}>
          No earlier messages are stored against this conversation.
        </p>
      )}
    </main>
  );
}
