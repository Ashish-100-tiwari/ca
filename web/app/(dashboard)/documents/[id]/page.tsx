/**
 * One document: whether it has arrived, what has been sent to chase it, and the two buttons.
 *
 * "Ask the client for it" is the only button on these screens that sends a first email rather than a
 * reply, and it does two things beyond the mail. It sets `requested_at`, which is where the
 * follow-up ladder counts from; and it threads the message under `document:<id>`, which is what makes
 * a client's reply-with-attachment resolvable to *this* document rather than to "something they
 * sent". That threading is the whole of Phase 2's receipt detection, and it is why the request is per
 * document instead of one email listing five.
 *
 * "Mark as received" is idempotent by design: a second press returns the existing row rather than
 * moving `received_at`, so nothing here can rewrite when the document actually arrived.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { ago, stamp, statusOf } from '@/lib/format';
import type { DocumentDetail, Envelope } from '@/lib/types';
import Activity from '../../_components/Activity';
import EntityForm from '../../_components/EntityForm';
import RowActions from '../../_components/RowActions';
import StatusTag from '../../_components/StatusTag';
import type { Op } from '@/lib/entities';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Document' };

export default async function DocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireSession();

  const res = await callAsUser<Envelope<DocumentDetail>>(`/app/documents/${id}`);
  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <main>
        <p className="error" role="alert">Could not load this document: {res.error}</p>
        <p><Link href="/documents">Back to the documents</Link></p>
      </main>
    );
  }

  const d = res.data.data;
  const outstanding = d.status === 'pending' || d.status === 'stalled';

  // Only what the row can actually do. The backend answers 409 to a request on a document that is
  // not pending — a screen that offers the button anyway is a screen that teaches people to expect
  // errors.
  const ops: Op[] = [];
  if (d.status === 'pending') ops.push('request');
  if (outstanding) ops.push('received');

  // Nothing has been sent yet: the row exists but the client has never been asked. Worth saying,
  // because the status reads 'pending' either way and "pending" looks like "in progress".
  const neverAsked = d.attempts === 0 && d.activity.length === 0;

  return (
    <main>
      <p className="sub"><Link href="/documents">← Documents</Link></p>
      <h1>{d.name}</h1>
      <p className="sub">
        <StatusTag status={d.status} />
        {d.client
          ? <Link href={`/clients/${d.client.id}`}>{d.client.name}</Link>
          : '(client not visible)'}
        {' · for '}{d.complianceType}
        {d.receivedAt
          ? ` · received ${stamp(d.receivedAt, user.timezone)}`
          : ` · asked ${ago(d.requestedAt)}`}
      </p>

      {neverAsked && outstanding && (
        <p className="notice">
          The client has not been asked for this yet. Pressing the button below emails them and
          starts the follow-up schedule from today.
        </p>
      )}

      {d.status === 'stalled' && (
        <p className="notice">
          The follow-up schedule has run out on this one — {d.attempts}{' '}
          {d.attempts === 1 ? 'chase' : 'chases'} sent
          {d.lastFollowupAt ? `, the last on ${stamp(d.lastFollowupAt, user.timezone)}` : ''}.
          Nothing further will be sent automatically.
        </p>
      )}

      <h2>Record it</h2>
      <div className="card">
        {/* Always rendered — see the note on RowActions. Recording a document received takes both
            of its buttons away, and the confirmation must not go with them. */}
        <RowActions
          entity="documents"
          id={d.id}
          ops={ops}
          isPartner={user.role === 'partner'}
          idle={`This document is ${statusOf(d.status).label.toLowerCase()} and there is nothing `
            + 'left to record.'}
        />
      </div>

      <h2>Details</h2>
      <div className="card">
        <EntityForm
          entity="documents"
          mode="edit"
          id={d.id}
          defaults={{
            name: d.name,
            complianceType: d.complianceType,
            status: d.status,
          }}
          cancelHref="/documents"
        />
      </div>

      <h2>What has been sent</h2>
      <p className="sub">
        {d.attempts === 0
          ? 'No chases yet.'
          : `${d.attempts} ${d.attempts === 1 ? 'chase' : 'chases'} sent by the scheduler.`}
        {' A reply from the client with an attachment lands in this thread too.'}
      </p>
      <Activity rows={d.activity} timezone={user.timezone} subject="document" />

      <h2 className="danger-head">Danger</h2>
      <div className="card">
        <RowActions
          entity="documents"
          id={d.id}
          ops={['delete']}
          isPartner={user.role === 'partner'}
        />
        {user.role !== 'partner' && (
          <p className="notice">
            Deleting is a partner&rsquo;s. If it is no longer needed, set the status to cancelled —
            that keeps the record of having asked.
          </p>
        )}
      </div>
    </main>
  );
}
