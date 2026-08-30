/**
 * The login page. Outside the dashboard's route group, so nothing here requires a session.
 *
 * It does the opposite check: someone who already has one is sent to the queue rather than shown a
 * form they do not need. That also means a stale bookmark to /login is harmless.
 *
 * There is no "forgot password" link, because there is no password reset yet — that needs outbound
 * email from the platform's own address rather than a firm's, which is a piece of Phase 5 that has
 * not been built. A link to a page that does not exist is worse than no link; the partner who
 * provisioned the firm can set a new password through the operator route in the meantime.
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { currentSession } from '@/lib/session';
import LoginForm from './LoginForm';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage() {
  if (await currentSession()) redirect('/overview');

  return (
    <main className="login">
      {/* A span, not a link: there is nowhere to go from here that does not need a session, and a
          brand that navigates to the page you are already on is a dead control. */}
      <span className="brand">
        <span className="brand-mark" aria-hidden="true">CA</span>
        <span className="brand-text">
          <span className="brand-name">Practice dashboard</span>
          <span className="brand-sub">Compliance, documents and billing</span>
        </span>
      </span>

      <div className="login-card">
        <h1>Sign in</h1>
        <p className="sub">Use the address your firm was set up with.</p>
        <LoginForm />
      </div>

      <p className="login-foot">
        Only the firm&rsquo;s own people can be signed in here. Ask a partner for an account.
      </p>
    </main>
  );
}
