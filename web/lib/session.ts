/**
 * The session cookie, and every call made on a person's behalf. One file, because "who is this
 * request from" is exactly the decision that must not be spread out.
 *
 * The backend hands back a cookie *value* from POST /app/login and refuses to set the cookie
 * itself (see backend/src/api/routes/app.ts). This is the tier that sets it, because the flags
 * that make it safe depend on how the dashboard is served, and that is knowledge this process has
 * and the backend does not:
 *
 *   HttpOnly  — no script can read it. The value is a bearer credential for a firm's client data;
 *               a single injected string that could read `document.cookie` would otherwise be a
 *               silent, permanent session theft.
 *   SameSite=Lax — the primary CSRF defence. A cross-site POST does not carry it, which is what
 *               makes "approve this draft" un-forgeable from another page. Not Strict, because
 *               Strict also drops the cookie on a plain link into the dashboard from an email —
 *               and the approval queue is a thing partners reach from a notification.
 *   Secure    — in production. Off in development on purpose; see COOKIE_SECURE below.
 *   Path=/    — the whole dashboard is behind it.
 *   no Domain — host-only. A cookie scoped to `.example.com` is a cookie every subdomain can
 *               read and, worse, overwrite.
 *
 * `expires` mirrors the backend's idle deadline. It is a courtesy, not a control: the browser
 * dropping the cookie is convenience, and the session actually ending is a row in Postgres that
 * this process cannot influence. A tampered `expires` gains nothing.
 */
import { cache } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { apiFetch, type ApiResult, type Method } from './api';
import type { Envelope, SessionUser } from './types';

/**
 * Must match backend/src/auth/sessions.ts. Three places read this name and a literal in any of
 * them is a silent "you are never signed in", which is why both sides have a test asserting it.
 */
export const COOKIE_NAME = 'ca_session';

/**
 * Secure defaults on in production and off in development, and both halves matter.
 *
 * On plain http a Secure cookie is accepted by the browser and then never sent back, so login
 * looks like it worked and every page immediately bounces to the login form — a loop with no
 * error message anywhere. Off in production would put a session token on the wire in clear.
 */
const cookieSecure = (): boolean => (
  process.env.COOKIE_SECURE !== undefined
    ? process.env.COOKIE_SECURE === 'true'
    : process.env.NODE_ENV === 'production'
);

/** Server Actions and Route Handlers only — Next forbids writing cookies while rendering. */
export async function setSessionCookie(value: string, expiresAt: string): Promise<void> {
  const jar = await cookies();
  const expires = new Date(expiresAt);
  jar.set({
    name: COOKIE_NAME,
    value,
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure(),
    path: '/',
    // A malformed date from the backend would otherwise become `Invalid Date` and throw here, in
    // a login action, which is the least useful place to fail. Fall back to a session cookie.
    ...(Number.isFinite(expires.getTime()) ? { expires } : {}),
  });
}

export async function clearSessionCookie(): Promise<void> {
  const jar = await cookies();
  // Deleting by name only clears a cookie set with the same path, which is why path is repeated
  // here rather than assumed.
  jar.set({ name: COOKIE_NAME, value: '', httpOnly: true, sameSite: 'lax', secure: cookieSecure(), path: '/', maxAge: 0 });
}

export async function sessionCookie(): Promise<string | undefined> {
  const jar = await cookies();
  return jar.get(COOKIE_NAME)?.value;
}

/**
 * A backend call as the signed-in person. The cookie is read here and nowhere else, so no page can
 * reach the API without one — the closest this tier can get to the backend's trick of making an
 * unauthenticated route impossible to register.
 */
export async function callAsUser<T>(
  path: string,
  init: { method?: Method; body?: unknown } = {},
): Promise<ApiResult<T>> {
  return apiFetch<T>(path, { ...init, cookie: await sessionCookie() });
}

/**
 * Who is signed in, or null. Used by the login page to bounce someone who already is.
 *
 * Note that this asks the backend rather than reading anything out of the cookie: the cookie is
 * opaque and says nothing, which is the whole point of the design. One round trip on loopback per
 * page load is the price of a suspended user losing access immediately.
 *
 * Wrapped in React's `cache` so a layout and the page inside it share one call instead of making
 * two. Per-request, not a cache across requests — `no-store` means the fetch itself is never
 * reused, and this only collapses the duplicates within a single render.
 */
export const currentSession = cache(async (): Promise<SessionUser | null> => {
  if (!await sessionCookie()) return null;
  const res = await callAsUser<Envelope<SessionUser>>('/app/session');
  return res.ok ? res.data.data : null;
});

/**
 * Who is signed in, or off to the login form. The first line of every page behind the login.
 *
 * Deliberately *not* a middleware. A middleware can see that a cookie exists but cannot check
 * that its session is live without a backend call on the edge runtime, so an auth middleware
 * tends to become a cookie-presence check — which passes for a revoked session and turns the real
 * check into "whatever the page happened to do". Doing it in the page is one line and cannot be
 * satisfied by a cookie alone.
 *
 * Does not clear the stale cookie: writing one is illegal during render, and the login action
 * overwrites it on the next successful sign-in anyway.
 */
export async function requireSession(): Promise<SessionUser> {
  const user = await currentSession();
  if (!user) redirect('/login');
  return user;
}
