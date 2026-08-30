/**
 * One filing: when it is due, who it is for, what has been sent about it, and the button that
 * records it as filed.
 *
 * "Mark as filed" is a button and not a value in the status select for a reason that lives in the
 * schema: `(status = 'filed') = (filed_at IS NOT NULL)` is a CHECK constraint, so the status and its
 * timestamp have to move in one statement. A PATCH that set the status alone would be rejected by
 * Postgres, and rightly — a filing recorded as filed with no record of when is not a record.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { day, stamp, statusOf, whenDue } from '@/lib/format';
import type { ComplianceDetail, Envelope } from '@/lib/types';
import Activity from '../../_components/Activity';
import EntityForm from '../../_components/EntityForm';
import RowActions from '../../_components/RowActions';
import StatusTag from '../../_components/StatusTag';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Filing' };

export default async function FilingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireSession();

  const res = await callAsUser<Envelope<ComplianceDetail>>(`/app/compliance-items/${id}`);
  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <main>
        <p className="error" role="alert">Could not load this filing: {res.error}</p>
        <p><Link href="/compliance">Back to the calendar</Link></p>
      </main>
    );
  }

  const f = res.data.data;
  const open = f.status === 'open';
  const late = open && f.dueDate < f.today;

  return (
    <main>
      <p className="sub"><Link href="/compliance">← Compliance calendar</Link></p>
      <h1>{f.filingType} · {f.period}</h1>
      <p className="sub">
        <StatusTag status={f.status} />
        {f.client
          ? <Link href={`/clients/${f.client.id}`}>{f.client.name}</Link>
          : '(client not visible)'}
        {' · due '}{day(f.dueDate)}
        {open && <> · <span className={late ? 'bad' : undefined}>{whenDue(f.today, f.dueDate)}</span></>}
        {f.filedAt && ` · filed ${stamp(f.filedAt, user.timezone)}`}
      </p>

      {late && (
        <p className="notice">
          This deadline has passed and the return is still open. The scheduler has sent{' '}
          {f.reminderCount === 0 ? 'no reminders' : `${f.reminderCount} reminder${f.reminderCount === 1 ? '' : 's'}`}
          {f.lastReminderAt ? `, the last on ${stamp(f.lastReminderAt, user.timezone)}` : ''}.
        </p>
      )}

      <h2>Record it</h2>
      <div className="card">
        {/* Always rendered, with `ops` empty rather than the component replaced — marking a filing
            filed removes its own button, and this is where the answer to that click appears. */}
        <RowActions
          entity="compliance"
          id={f.id}
          ops={open ? ['filed'] : []}
          isPartner={user.role === 'partner'}
          idle={`This filing is ${statusOf(f.status).label.toLowerCase()} and there is nothing left `
            + 'to record.'
            + (f.status === 'filed' ? ' Marking it filed again would not move the date it was filed.' : '')}
        />
      </div>

      <h2>Details</h2>
      <div className="card">
        <EntityForm
          entity="compliance"
          mode="edit"
          id={f.id}
          defaults={{
            filingType: f.filingType,
            period: f.period,
            dueDate: f.dueDate,
            status: f.status,
          }}
          cancelHref="/compliance"
        />
      </div>

      <h2>Reminders sent</h2>
      <p className="sub">
        {f.reminderCount === 0
          ? 'The scheduler has not written to the client about this yet.'
          : `${f.reminderCount} sent by the scheduler.`}
        {' The count and the wording come from the same place, so this is the whole record.'}
      </p>
      <Activity rows={f.activity} timezone={user.timezone} subject="filing" />

      <h2 className="danger-head">Danger</h2>
      <div className="card">
        <RowActions
          entity="compliance"
          id={f.id}
          ops={['delete']}
          isPartner={user.role === 'partner'}
        />
        {user.role !== 'partner' && (
          <p className="notice">
            Deleting is a partner&rsquo;s. If the return was never required, set the status to
            waived — that keeps the record and stops the reminders.
          </p>
        )}
      </div>
    </main>
  );
}
