/**
 * Add a client. The row four of the other six screens hang off, by a composite foreign key.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import EntityForm from '../../_components/EntityForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Add a client' };

export default async function NewClientPage() {
  await requireSession();

  return (
    <main>
      <p className="sub"><Link href="/clients">← Clients</Link></p>
      <h1>Add a client</h1>
      <p className="sub">
        The email address is the one every reminder, request and acknowledgement goes to, so it is
        worth checking twice.
      </p>
      <div className="card">
        <EntityForm
          entity="clients"
          mode="create"
          defaults={{ status: 'active' }}
          cancelHref="/clients"
        />
      </div>
    </main>
  );
}
