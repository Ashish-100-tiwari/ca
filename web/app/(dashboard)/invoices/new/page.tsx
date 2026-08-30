/**
 * Record an invoice the firm has issued.
 *
 * The invoice number is quoted in every reminder that goes out about it, so it has to match the
 * invoice the client actually received — which is why it cannot be changed afterwards. Saving this
 * sends nothing; the reminders start when the due date approaches, on the scheduler's pass.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import EntityForm from '../../_components/EntityForm';
import { fetchClientOptions, first, type Query } from '../../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Record an invoice' };

export default async function NewInvoicePage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const [search, clients] = await Promise.all([searchParams, fetchClientOptions()]);

  return (
    <main>
      <p className="sub"><Link href="/invoices">← Invoices</Link></p>
      <h1>Record an invoice</h1>
      <p className="sub">
        This is the firm&rsquo;s record for chasing payment, not the invoice document itself. The
        number and amount are quoted to the client in every reminder, so they must match what you
        sent them.
      </p>
      {clients.length === 0 && (
        <p className="notice">
          There are no clients yet, and an invoice belongs to one.{' '}
          <Link href="/clients/new">Add a client first</Link>.
        </p>
      )}
      <div className="card">
        <EntityForm
          entity="invoices"
          mode="create"
          clients={clients}
          defaults={{ clientId: first(search.clientId), currency: 'INR' }}
          cancelHref="/invoices"
        />
      </div>
    </main>
  );
}
