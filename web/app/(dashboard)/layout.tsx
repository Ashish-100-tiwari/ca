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
 *
 * The chrome itself is a sidebar. Nine sections across the top of a laptop either wrap to two rows
 * or scroll out of sight; down the left they are all visible at once and always in the same place,
 * and the work keeps the full height of the window. On a narrow screen the same markup unwraps into
 * a header — CSS only, no second layout and no JavaScript to open a drawer.
 */
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { signOut } from '../actions';
import SideNav from './_components/SideNav';

/**
 * "Nimbus & Co" -> "NC". Two letters of the firm's own name, which is a mark without asking anybody
 * to upload one — and a placeholder that is right for every firm rather than a logo that is right
 * for none.
 */
const initials = (name: string): string =>
  name
    .split(/\s+/)
    .filter((word) => /[a-z0-9]/i.test(word))
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? '')
    .join('') || '·';

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requireSession();
  const firm = user.firmName ?? 'The firm';

  return (
    <div className="app">
      <aside className="side">
        <Link href="/overview" className="brand">
          <span className="brand-mark" aria-hidden="true">{initials(firm)}</span>
          <span className="brand-text">
            <span className="brand-name">{firm}</span>
            <span className="brand-sub">Practice dashboard</span>
          </span>
        </Link>

        <SideNav />

        {/* A div rather than a span, because a form is flow content and cannot live inside one. */}
        <div className="side-foot">
          <span className="who">
            <span className="who-name">{user.name ?? user.email}</span>
            <span className="who-role">{user.role === 'partner' ? 'Partner' : 'Staff'}</span>
          </span>
          {/* A form, not a link: signing out is a state change, and a GET that logs you out can be
              triggered by anything that can make your browser fetch a URL — including an <img> on
              a page you happen to be reading. */}
          <form action={signOut}>
            <button type="submit" className="link">Sign out</button>
          </form>
        </div>
      </aside>

      <div className="main">
        <div className="shell">{children}</div>
      </div>
    </div>
  );
}
