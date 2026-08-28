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
  if (await currentSession()) redirect('/approvals');

  return (
    <main className="login">
      <h1>Sign in</h1>
      <LoginForm />
    </main>
  );
}
