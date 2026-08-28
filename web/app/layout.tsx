/**
 * The root layout. Holds no session and no chrome on purpose: the login page lives under it too,
 * and a header that says "signed in as" has nothing to say there.
 *
 * The chrome is in app/(dashboard)/layout.tsx, which is also where `requireSession` runs — so the
 * pages that need a person are grouped under something that guarantees one, and the pages that do
 * not are outside it.
 */
import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Approvals',
  description: 'Review and approve client replies before they are sent.',
  // A firm's dashboard has no business in a search index, and this is the cheap half of saying so
  // (the other half is the reverse proxy, which should not expose it at all).
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
