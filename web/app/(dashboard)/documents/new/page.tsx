/**
 * Add a document the firm needs from a client.
 *
 * Saving it does not ask for it. That separation is deliberate and the page says so: `requested_at`
 * is where the follow-up ladder counts from, so a row that was created in January and asked for in
 * March would otherwise be two months overdue for its first chase the moment it was requested. The
 * button on the row is what starts the clock, and it is the button that sends the email.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import EntityForm from '../../_components/EntityForm';
import { fetchClientOptions, first, type Query } from '../../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Add a document' };

export default async function NewDocumentPage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const [search, clients] = await Promise.all([searchParams, fetchClientOptions()]);

  return (
    <main>
      <p className="sub"><Link href="/documents">← Documents</Link></p>
      <h1>Add a document</h1>
      <p className="sub">
        This records what is needed. Nothing goes to the client until you press
        &ldquo;Ask the client for it&rdquo; on the next screen.
      </p>
      {clients.length === 0 && (
        <p className="notice">
          There are no clients yet, and a document belongs to one.{' '}
          <Link href="/clients/new">Add a client first</Link>.
        </p>
      )}
      <div className="card">
        <EntityForm
          entity="documents"
          mode="create"
          clients={clients}
          defaults={{ clientId: first(search.clientId) }}
          cancelHref="/documents"
        />
      </div>
    </main>
  );
}
