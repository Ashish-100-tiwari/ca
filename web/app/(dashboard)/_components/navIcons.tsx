/**
 * One line drawing per section.
 *
 * Inline SVG rather than an icon package: nine glyphs is not a dependency, and drawn here they
 * inherit `currentColor` — which is what makes the current section's icon change colour with its
 * label instead of staying a fixed blue.
 *
 * `aria-hidden` on every one of them. Each icon sits next to the word it means, and a screen reader
 * announcing "chart, Overview" is reading the decoration out loud.
 *
 * Keyed by href rather than by label so the lookup cannot silently miss when a section is renamed;
 * a missing key renders nothing and the label still reads, which is the right way for this to fail.
 */
import type { ReactNode } from 'react';

const wrap = (children: ReactNode): ReactNode => (
  <svg
    width="17"
    height="17"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

export const NAV_ICON: Record<string, ReactNode> = {
  // Overview: four panes of a summary.
  '/overview': wrap(
    <>
      <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
    </>,
  ),
  // Approvals: a tick, because that is the only thing the screen asks for.
  '/approvals': wrap(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12.2l2.6 2.6L16 9.4" />
    </>,
  ),
  // Calendar: dates with a deadline in them.
  '/compliance': wrap(
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M3 10h18M8 3v4M16 3v4" />
    </>,
  ),
  // Documents: a sheet asked for from a client.
  '/documents': wrap(
    <>
      <path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </>,
  ),
  // Invoices: money.
  '/invoices': wrap(
    <>
      <rect x="2.5" y="6" width="19" height="12" rx="2" />
      <circle cx="12" cy="12" r="2.4" />
      <path d="M6 12h.01M18 12h.01" />
    </>,
  ),
  // Clients: the people the firm acts for.
  '/clients': wrap(
    <>
      <circle cx="9" cy="8" r="3.4" />
      <path d="M2.8 20c0-3.2 2.8-5.2 6.2-5.2s6.2 2 6.2 5.2" />
      <path d="M16.5 5.2a3.4 3.4 0 010 6.4M18 14.9c2 .6 3.4 2.2 3.4 4.4" />
    </>,
  ),
  // Leads: somebody who is not a client yet.
  '/leads': wrap(
    <>
      <circle cx="10" cy="8" r="3.4" />
      <path d="M3.5 20c0-3.2 2.9-5.2 6.5-5.2 1 0 1.9.15 2.7.44" />
      <path d="M17.5 14v6M14.5 17h6" />
    </>,
  ),
  // Questions: something a client asked, and a reply.
  '/queries': wrap(
    <>
      <path d="M20.5 12.4c0 4-3.8 7.2-8.5 7.2-1 0-2-.15-2.9-.42L4 21l1.4-3.7A6.8 6.8 0 013.5 12.4C3.5 8.4 7.3 5.2 12 5.2s8.5 3.2 8.5 7.2z" />
      <path d="M10.2 10.1a1.9 1.9 0 013.6.9c0 1.3-1.8 1.5-1.8 2.7M12 16.1h.01" />
    </>,
  ),
  // Errors: the thing that failed.
  '/errors': wrap(
    <>
      <path d="M10.3 3.9L2.6 17.1A2 2 0 004.3 20h15.4a2 2 0 001.7-2.9L13.7 3.9a2 2 0 00-3.4 0z" />
      <path d="M12 9v4.2M12 16.6h.01" />
    </>,
  ),
};
