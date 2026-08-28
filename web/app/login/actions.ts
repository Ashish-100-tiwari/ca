'use server';

/**
 * The sign-in action.
 *
 * The password crosses this process and is not kept: it goes into one fetch body and the frame is
 * gone. Nothing here logs the form, which is the usual way a password ends up in a log file — note
 * that even the failure path below logs only the email and the reason.
 *
 * The backend decides everything. It rate-limits, it hashes, it distinguishes suspended from
 * wrong, and it returns a cookie value; this action's whole job is to turn its answer into a
 * cookie and a redirect. That split is deliberate: a check duplicated here would be a check that
 * can disagree, and the one in front of the database is the one that counts.
 */
import { redirect } from 'next/navigation';
import { apiFetch } from '@/lib/api';
import { setSessionCookie } from '@/lib/session';
import type { LoginResponse } from '@/lib/types';

export type LoginState = { error: string | null; email: string };

export async function signIn(_prev: LoginState, form: FormData): Promise<LoginState> {
  const email = String(form.get('email') ?? '').trim();
  const password = String(form.get('password') ?? '');

  // Checked here only to avoid a pointless round trip on an empty form. Everything else — length,
  // shape, whether the account exists — is the backend's to answer, and answering it here would
  // mean this tier knowing the password policy too.
  if (!email || !password) {
    return { error: 'Enter your email and password.', email };
  }

  // apiFetch, not callAsUser: this is the one call made without a session, since there is not one
  // yet. It is also why no cookie is forwarded — an old cookie must not influence a new login.
  const res = await apiFetch<LoginResponse>('/app/login', {
    method: 'POST',
    body: { email, password },
  });

  if (!res.ok) {
    // Repeating the backend's message rather than inventing one, because it is deliberately vague
    // where it needs to be ("wrong email or password", never "no such account") and specific where
    // that is safe (suspended, throttled). Re-wording it here would leak or lose that distinction.
    console.warn(`[auth] sign-in refused for ${email}: ${res.status}`);
    if (res.status === 429) {
      // The one message worth rewriting, because "shortly" is not actionable and the backend
      // already sent the number of seconds in Retry-After.
      const seconds = Number(res.headers.get('retry-after'));
      const minutes = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : null;
      return {
        error: minutes
          ? `Too many attempts. Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
          : 'Too many attempts. Try again shortly.',
        email,
      };
    }
    return { error: `${capitalise(res.error)}.`, email };
  }

  await setSessionCookie(res.data.cookie.value, res.data.cookie.expiresAt);
  // Outside any try: redirect() signals by throwing.
  redirect('/approvals');
}

const capitalise = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
