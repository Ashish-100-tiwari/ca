/**
 * One invoice: what is owed, what has been sent to chase it, and the button that records payment.
 *
 * The acknowledgement goes out on the *transition* only. `WHERE status = 'unpaid'` on the update is
 * what makes that true, so a second press finds nothing to update and sends nothing — two "we have
 * received your payment" emails for one payment is worse than none. The thank-you can also be
 * declined outright, for a payment recorded three weeks late or one already acknowledged on the
 * phone; an email that says "we have just received your payment" long afterwards reads as if the
 * firm has only now noticed.
 *
 * It threads under `invoice:<id>`, so it lands in the same conversation as the reminders that
 * preceded it — the message that closes the thread the firm has been chasing in.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { day, money, stamp, statusOf, whenDue } from '@/lib/format';
import type { Envelope, InvoiceDetail } from '@/lib/types';
import Activity from '../../_components/Activity';
import EntityForm from '../../_components/EntityForm';
import RowActions from '../../_components/RowActions';
import StatusTag from '../../_components/StatusTag';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Invoice' };

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireSession();

  const res = await callAsUser<Envelope<InvoiceDetail>>(`/app/invoices/${id}`);
  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <main>
        <p className="error" role="alert">Could not load this invoice: {res.error}</p>
        <p><Link href="/invoices">Back to the invoices</Link></p>
      </main>
    );
  }

  const i = res.data.data;
  const unpaid = i.status === 'unpaid';
  const late = unpaid && i.dueDate < i.today;

  return (
    <main>
      <p className="sub"><Link href="/invoices">← Invoices</Link></p>
      <h1>{i.invoiceRef}</h1>
      <p className="sub">
        <StatusTag status={i.status} />
        {i.escalated && <span className="tag tone-bad">escalated</span>}
        {i.client
          ? <Link href={`/clients/${i.client.id}`}>{i.client.name}</Link>
          : '(client not visible)'}
        {' · '}{money(i.amount, i.currency)}
        {' · due '}{day(i.dueDate)}
        {unpaid && <> · <span className={late ? 'bad' : undefined}>{whenDue(i.today, i.dueDate)}</span></>}
        {i.paidAt && ` · paid ${stamp(i.paidAt, user.timezone)}`}
      </p>

      {i.escalated && (
        <p className="notice">
          The reminder schedule has run out on this one and it was escalated to a partner
          {i.lastReminderAt ? ` after ${i.reminderCount} reminders, the last on ${stamp(i.lastReminderAt, user.timezone)}` : ''}.
          Nothing further will be sent to the client automatically.
        </p>
      )}

      <h2>Record it</h2>
      <div className="card">
        {/* Always rendered. This is the one that matters most: recording a payment can queue the
            thank-you or deliberately skip it, and the reason for a skip arrives in this component's
            own state — which would be discarded if the paid button's disappearance unmounted it. */}
        <RowActions
          entity="invoices"
          id={i.id}
          ops={unpaid ? ['paid'] : []}
          isPartner={user.role === 'partner'}
          idle={`This invoice is ${statusOf(i.status).label.toLowerCase()} and there is nothing left `
            + 'to record.'
            + (i.status === 'paid' ? ' Recording payment again would send nothing and move no date.' : '')}
        />
      </div>

      <h2>Details</h2>
      <div className="card">
        <EntityForm
          entity="invoices"
          mode="edit"
          id={i.id}
          defaults={{
            amount: i.amount,
            dueDate: i.dueDate,
            status: i.status,
          }}
          cancelHref="/invoices"
        />
        <p className="hint">
          The invoice number, the currency and the client are fixed: they are what the client&rsquo;s
          copy and the firm&rsquo;s reminders refer to. A genuinely different invoice is a new row.
        </p>
      </div>

      <h2>What has been sent</h2>
      <p className="sub">
        {i.reminderCount === 0
          ? 'No reminders yet.'
          : `${i.reminderCount} ${i.reminderCount === 1 ? 'reminder' : 'reminders'} sent by the scheduler.`}
      </p>
      <Activity rows={i.activity} timezone={user.timezone} subject="invoice" />

      <h2 className="danger-head">Danger</h2>
      <div className="card">
        <RowActions
          entity="invoices"
          id={i.id}
          ops={['delete']}
          isPartner={user.role === 'partner'}
        />
        {user.role !== 'partner' && (
          <p className="notice">
            Deleting is a partner&rsquo;s. If it will never be paid, set the status to written off —
            that stops the chasing and keeps the record that the work was billed.
          </p>
        )}
      </div>
    </main>
  );
}
