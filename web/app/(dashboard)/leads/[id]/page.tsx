/**
 * One enquiry: what they asked for, what the classifier made of it, and the button that writes back.
 *
 * "Send the first email" goes out once per lead, whichever door they came in by. A prospect who
 * fills in the website form and then emails the firm gets one acknowledgement, not two — the backend
 * checks for either kind against this lead before queueing (`lead_opener` and `lead_reply` are the
 * same acknowledgement arriving two ways), and answers 409 rather than sending a second.
 *
 * What they wrote is shown in a `<pre>`, unrendered. It arrived from outside the firm and reached a
 * model's prompt on the way here; interpreting it as markup on the screen is the one thing that must
 * not happen to it.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { ago, day, stamp, statusOf } from '@/lib/format';
import type { Envelope, LeadDetail } from '@/lib/types';
import Activity from '../../_components/Activity';
import EntityForm from '../../_components/EntityForm';
import RowActions from '../../_components/RowActions';
import StatusTag from '../../_components/StatusTag';
import type { Op } from '@/lib/entities';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Enquiry' };

export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireSession();

  const res = await callAsUser<Envelope<LeadDetail>>(`/app/leads/${id}`);
  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <main>
        <p className="error" role="alert">Could not load this enquiry: {res.error}</p>
        <p><Link href="/leads">Back to the leads</Link></p>
      </main>
    );
  }

  const l = res.data.data;
  const open = l.status === 'new' || l.status === 'qualifying';
  const written = l.activity.some((row) => row.direction === 'outbound');
  const ops: Op[] = open && !written ? ['opener'] : [];

  return (
    <main>
      <p className="sub"><Link href="/leads">← Leads</Link></p>
      <h1>{l.name ?? l.email}</h1>
      <p className="sub">
        <StatusTag status={l.status} />
        {l.email}
        {l.phone ? ` · ${l.phone}` : ''}
        {' · came in by '}{l.source}
        {' · '}{ago(l.createdAt)}
        {l.businessType ? ` · ${l.businessType}` : ''}
      </p>

      <div className="card">
        <dl className="pairs">
          <dt>Urgency</dt>
          <dd>
            {l.urgency ?? <span className="soft">nothing has read this enquiry yet</span>}
          </dd>
          <dt>Score</dt>
          <dd>{l.score === null ? <span className="soft">not scored</span> : `${l.score} out of 100`}</dd>
          <dt>Follow up</dt>
          <dd>
            {l.followupDate
              ? day(l.followupDate)
              : <span className="soft">no date set — the scheduler will not chase this</span>}
          </dd>
          <dt>Attempts</dt>
          <dd>{l.attempts}</dd>
          {l.sourceRef && (
            <>
              <dt>Arrived as</dt>
              <dd className="soft">{l.sourceRef}</dd>
            </>
          )}
          <dt>Last changed</dt>
          <dd className="soft">{stamp(l.updatedAt, user.timezone)}</dd>
        </dl>
      </div>

      <h2>What they asked for</h2>
      {l.requirement
        ? <pre className="body-text">{l.requirement}</pre>
        : <p className="sub">They did not say, or nobody has written it down.</p>}

      {l.notes && (
        <>
          <h2>Internal notes</h2>
          <p className="sub">
            The lead never sees this. The drafting pass does read it, so what is here shapes the
            wording of the first email.
          </p>
          <pre className="body-text">{l.notes}</pre>
        </>
      )}

      <h2>Write to them</h2>
      <div className="card">
        {/* Always rendered — see the note on RowActions. The opener is once per lead, so a
            successful send is exactly the moment the button goes. */}
        <RowActions
          entity="leads"
          id={l.id}
          ops={ops}
          isPartner={user.role === 'partner'}
          idle={written
            ? 'This enquiry has already been acknowledged — the email is below. A second opener is '
              + 'refused on purpose.'
            : `This lead is ${statusOf(l.status).label.toLowerCase()}, so nothing more is being sent `
              + 'to them.'}
        />
      </div>

      <h2>Details</h2>
      <div className="card">
        <EntityForm
          entity="leads"
          mode="edit"
          id={l.id}
          defaults={{
            name: l.name ?? '',
            phone: l.phone ?? '',
            requirement: l.requirement ?? '',
            businessType: l.businessType ?? '',
            urgency: l.urgency ?? '',
            score: l.score === null ? '' : String(l.score),
            status: l.status,
            followupDate: l.followupDate ?? '',
            notes: l.notes ?? '',
          }}
          cancelHref="/leads"
        />
      </div>

      <h2>Emails</h2>
      <Activity rows={l.activity} timezone={user.timezone} subject="enquiry" />

      <h2 className="danger-head">Danger</h2>
      <div className="card">
        <RowActions
          entity="leads"
          id={l.id}
          ops={['delete']}
          isPartner={user.role === 'partner'}
        />
        {user.role !== 'partner' && (
          <p className="notice">
            Deleting is a partner&rsquo;s decision. Setting the status to lost or closed keeps the
            record of the enquiry, which is what tells the firm where its enquiries come from.
          </p>
        )}
      </div>
    </main>
  );
}
