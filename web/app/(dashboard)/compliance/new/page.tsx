/**
 * Add a filing to the calendar.
 *
 * `clientId` may arrive in the URL, from the "add a filing" link on a client's own page. It is only
 * a default for the select — the backend takes the id from the posted form and the composite foreign
 * key checks it belongs to this firm, so a URL cannot put a filing on another firm's client.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import EntityForm from '../../_components/EntityForm';
import { fetchClientOptions, first, type Query } from '../../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Add a filing' };

export default async function NewFilingPage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const [search, clients] = await Promise.all([searchParams, fetchClientOptions()]);

  return (
    <main>
      <p className="sub"><Link href="/compliance">← Compliance calendar</Link></p>
      <h1>Add a filing</h1>
      <p className="sub">
        Once it is here the scheduler reminds the client as the deadline approaches, and a document
        request for the same filing type quotes this date.
      </p>
      {clients.length === 0 && (
        <p className="notice">
          There are no clients yet, and a filing belongs to one.{' '}
          <Link href="/clients/new">Add a client first</Link>.
        </p>
      )}
      <div className="card">
        <EntityForm
          entity="compliance"
          mode="create"
          clients={clients}
          defaults={{ clientId: first(search.clientId) }}
          cancelHref="/compliance"
        />
      </div>
    </main>
  );
}
