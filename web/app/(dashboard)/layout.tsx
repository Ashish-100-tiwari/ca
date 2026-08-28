/**
 * The dashboard's chrome, and its front door.
 *
 * `requireSession` here is the authentication for everything in this route group. A page added
 * under `(dashboard)/` cannot be unauthenticated by omission, which is the same guarantee the
 * backend gets from registering `/app/*` inside a Fastify scope that carries the session hook —
 * the structure enforces it rather than a reviewer noticing.
 *
 * The group is in parentheses so it contributes nothing to the URL: these pages are /approvals,
 * not /dashboard/approvals.
 *
 * It costs one backend call per page load, deduplicated with the page's own `requireSession` by
 * React's `cache` (see lib/session.ts). Not free, and worth it: reading the user row on every
 * request is what makes suspending someone take effect now rather than whenever their token
 * happened to expire.
 */
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { signOut } from '../actions';

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requireSession();

  return (
    <>
      <header className="topbar">
        <Link href="/approvals" className="brand" style={{ textDecoration: 'none', color: 'inherit' }}>
          Approvals
        </Link>
        {/* A div rather than a span, because a form is flow content and cannot live inside one. */}
        <div className="who">
          {user.name ?? user.email}
          {user.role === 'partner' ? ' · partner' : ' · staff'}
          {' · '}
          {/* A form, not a link: signing out is a state change, and a GET that logs you out can be
              triggered by anything that can make your browser fetch a URL — including an <img> on
              a page you happen to be reading. */}
          <form action={signOut}>
            <button type="submit" className="link">sign out</button>
          </form>
        </div>
      </header>
      <div className="shell">{children}</div>
    </>
  );
}
