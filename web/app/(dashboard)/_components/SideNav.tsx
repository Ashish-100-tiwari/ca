'use client';

/**
 * The sections, with the current one marked.
 *
 * A client component for one reason: `usePathname`. It costs a couple of kilobytes and buys the
 * single thing a nav of nine items most needs, which is telling you which of them you are looking
 * at. The earlier version of this file did not exist and the layout rendered plain links with a
 * comment explaining that highlighting one would need the pathname — this is that, paid for.
 *
 * It still renders correctly with JavaScript switched off. `usePathname` is available while a client
 * component is being rendered on the server, so the highlight is in the HTML that arrives; hydration
 * only takes over the updating of it.
 *
 * `aria-current="page"` is the actual marker and the CSS keys off it. A screen reader announces the
 * current link either way, and the styling cannot drift out of step with the semantics because there
 * is only one thing to get right.
 */
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { NAV } from '@/lib/entities';
import { NAV_ICON } from './navIcons';

/**
 * Whether a section owns the current URL.
 *
 * `startsWith` on the segment, so /clients stays lit on /clients/new and on a client's own page —
 * the detail page of a row is still that section. The trailing slash matters: without it /error
 * would light /errors.
 */
const isCurrent = (href: string, pathname: string): boolean =>
  pathname === href || pathname.startsWith(`${href}/`);

export default function SideNav() {
  const pathname = usePathname();

  return (
    <nav className="side-nav" aria-label="Sections">
      {NAV.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={isCurrent(item.href, pathname) ? 'page' : undefined}
        >
          {NAV_ICON[item.href]}
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
