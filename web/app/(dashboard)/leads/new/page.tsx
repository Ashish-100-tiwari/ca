/**
 * Add an enquiry that arrived some way other than by email — a phone call somebody typed up, a
 * walk-in, a referral. An enquiry that came by email is already here without anyone doing this.
 *
 * The email address is the only field it cannot be without: it is how the firm replies, and it is
 * what matches a later email from the same person onto this lead rather than opening a second one.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import EntityForm from '../../_components/EntityForm';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Add an enquiry' };

export default async function NewLeadPage() {
  await requireSession();

  return (
    <main>
      <p className="sub"><Link href="/leads">← Leads</Link></p>
      <h1>Add an enquiry</h1>
      <p className="sub">
        Saving this sends nothing. The first email to them is a button on the next screen, and it
        goes out once per lead however they came in.
      </p>
      <div className="card">
        <EntityForm
          entity="leads"
          mode="create"
          defaults={{ source: 'manual' }}
          cancelHref="/leads"
        />
      </div>
    </main>
  );
}
