/**
 * One client, and everything the firm is doing for them.
 *
 * Three lists rather than three links, because "what is open for this client" is the question a
 * partner has with the client on the phone, and a screen that answers it in one load is worth the
 * three extra queries the backend spends on it. Each row links to the screen where something can be
 * done about it.
 *
 * Deleting is a partner's, and the button says what the alternative is: `inactive` keeps the whole
 * record and the composite foreign keys mean a client with invoices cannot be deleted anyway — the
 * database refuses it, and the 409 explains that rather than a stack trace.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { callAsUser, requireSession } from '@/lib/session';
import { day, money, stamp, whenDue } from '@/lib/format';
import type { ClientDetail, Envelope } from '@/lib/types';
import Activity from '../../_components/Activity';
import EntityForm from '../../_components/EntityForm';
import RowActions from '../../_components/RowActions';
import StatusTag from '../../_components/StatusTag';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Client' };

export default async function ClientPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireSession();

  const res = await callAsUser<Envelope<ClientDetail>>(`/app/clients/${id}`);
  if (!res.ok && res.status === 401) redirect('/login');
  // 404 covers "no such id" and "another firm's client" alike, because RLS makes them the same
  // answer: the row is not visible in this tenant's transaction, so there is nothing to tell apart.
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <main>
        <p className="error" role="alert">Could not load this client: {res.error}</p>
        <p><Link href="/clients">Back to the clients</Link></p>
      </main>
    );
  }

  const c = res.data.data;

  return (
    <main>
      <p className="sub"><Link href="/clients">← Clients</Link></p>
      <h1>{c.name}</h1>
      <p className="sub">
        {c.clientRef} · <StatusTag status={c.status} /> {c.email}
        {c.phone ? ` · ${c.phone}` : ''}
      </p>

      <h2>Open filings</h2>
      {c.filings.length === 0 ? (
        <p className="sub">
          Nothing in the calendar for this client.{' '}
          <Link href={`/compliance/new?clientId=${c.id}`}>Add a filing</Link>.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Filing</th>
                <th scope="col">Period</th>
                <th scope="col">Due</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">Reminders</th>
              </tr>
            </thead>
            <tbody>
              {c.filings.map((f) => (
                <tr key={f.id}>
                  <th scope="row">
                    <Link href={`/compliance/${f.id}`}>{f.filingType}</Link>
                  </th>
                  <td>{f.period}</td>
                  <td>
                    {day(f.dueDate)}
                    {f.status === 'open' && (
                      <span className="soft"> · {whenDue(c.today, f.dueDate)}</span>
                    )}
                  </td>
                  <td><StatusTag status={f.status} /></td>
                  <td className="num">{f.reminderCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Documents</h2>
      {c.documents.length === 0 ? (
        <p className="sub">
          Nothing has been asked of this client.{' '}
          <Link href={`/documents/new?clientId=${c.id}`}>Ask for a document</Link>.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Document</th>
                <th scope="col">For</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">Chases</th>
                <th scope="col">Asked</th>
              </tr>
            </thead>
            <tbody>
              {c.documents.map((d) => (
                <tr key={d.id}>
                  <th scope="row"><Link href={`/documents/${d.id}`}>{d.name}</Link></th>
                  <td>{d.complianceType}</td>
                  <td><StatusTag status={d.status} /></td>
                  <td className="num">{d.attempts}</td>
                  <td className="soft">{stamp(d.requestedAt, user.timezone)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Invoices</h2>
      {c.invoices.length === 0 ? (
        <p className="sub">
          Nothing billed.{' '}
          <Link href={`/invoices/new?clientId=${c.id}`}>Record an invoice</Link>.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th scope="col">Invoice</th>
                <th scope="col" className="num">Amount</th>
                <th scope="col">Due</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">Reminders</th>
              </tr>
            </thead>
            <tbody>
              {c.invoices.map((i) => (
                <tr key={i.id}>
                  <th scope="row"><Link href={`/invoices/${i.id}`}>{i.invoiceRef}</Link></th>
                  <td className="num">{money(i.amount, i.currency)}</td>
                  <td>
                    {day(i.dueDate)}
                    {i.status === 'unpaid' && (
                      <span className="soft"> · {whenDue(c.today, i.dueDate)}</span>
                    )}
                  </td>
                  <td>
                    <StatusTag status={i.status} />
                    {i.escalated && <span className="tag tone-bad">escalated</span>}
                  </td>
                  <td className="num">{i.reminderCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Details</h2>
      <div className="card">
        <EntityForm
          entity="clients"
          mode="edit"
          id={c.id}
          defaults={{
            name: c.name,
            email: c.email,
            phone: c.phone ?? '',
            status: c.status,
          }}
          cancelHref="/clients"
        />
      </div>

      <h2>Emails about this client</h2>
      <p className="sub">
        Only messages recorded against the client themselves. A reminder about an invoice or a
        document is on that row.
      </p>
      <Activity rows={c.activity} timezone={user.timezone} subject="client" />

      <h2 className="danger-head">Danger</h2>
      <div className="card">
        <RowActions
          entity="clients"
          id={c.id}
          ops={['delete']}
          isPartner={user.role === 'partner'}
        />
        {user.role !== 'partner' ? (
          <p className="notice">
            Deleting a client is a partner&rsquo;s decision. Setting the status to inactive is the
            usual way to close one, and it keeps the record.
          </p>
        ) : (
          <p className="sub">
            A client with filings, document requests or invoices against them cannot be deleted —
            the backend refuses it and names what is attached, because those rows would go with the
            client and the emails already sent about them would point at nothing. Inactive is the
            way to close a client: it stops every scheduled pass and keeps all of the above readable.
          </p>
        )}
      </div>
    </main>
  );
}
