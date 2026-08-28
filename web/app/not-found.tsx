/**
 * The 404. Reached from `notFound()` in the detail page, which is what a message id belonging to
 * another firm produces — RLS makes "does not exist" and "is not yours" the same answer, so this
 * page must not hint at a difference it does not know about.
 */
import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="login">
      <h1>Not found</h1>
      <p className="sub">That page or draft is not here.</p>
      <p><Link href="/approvals">Back to the queue</Link></p>
    </main>
  );
}
