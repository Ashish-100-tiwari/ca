'use server';

/**
 * Sign out. Shared, because the header renders on every dashboard page.
 *
 * Two steps and both are needed. Revoking at the backend is what actually ends the session — the
 * row in Postgres is the truth, and a token the browser merely forgot still works if it was ever
 * captured. Clearing the cookie is what stops this browser sending a dead one on every request.
 *
 * Revoke first, then clear, and clear *even if the revoke failed*. The trade being made: an
 * unreachable backend means the session row survives until its idle deadline, which is bad, but
 * refusing to clear the cookie would leave a live token in the browser of someone who has just
 * said "get me out of this" — often on a machine that is not theirs. The local secret goes first;
 * the surviving row expires on its own.
 */
import { redirect } from 'next/navigation';
import { callAsUser, clearSessionCookie } from '@/lib/session';

export async function signOut(): Promise<void> {
  try {
    // 204 whether or not there was anything to revoke, so a non-ok status here is not a case to
    // handle — only an unreachable backend throws.
    await callAsUser('/app/logout', { method: 'POST' });
  } catch (cause) {
    console.error('[auth] logout could not reach the backend; clearing the cookie anyway:', cause);
  }
  await clearSessionCookie();
  // Outside the try: redirect() signals by throwing, and catching it would swallow the navigation.
  redirect('/login');
}
