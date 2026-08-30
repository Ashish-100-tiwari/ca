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
  // A template rather than a fixed string: every page sets its own `title` and this puts the product
  // behind it, so a browser with nine tabs open shows "Invoices · Practice dashboard" and not nine
  // tabs all called the same thing.
  title: { default: 'Practice dashboard', template: '%s · Practice dashboard' },
  description: 'Compliance deadlines, document chasing, billing and client questions in one place.',
  // A firm's dashboard has no business in a search index, and this is the cheap half of saying so
  // (the other half is the reverse proxy, which should not expose it at all).
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // The colour the browser paints its own chrome with, per scheme, so the address bar matches the
  // page instead of framing a dark dashboard in white.
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#151d29' },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
