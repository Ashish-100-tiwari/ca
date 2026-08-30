/**
 * Transport to the backend, and nothing else.
 *
 * Deliberately knows nothing about cookies or Next.js: the caller passes the session value it
 * read, so this file cannot accidentally become the thing that decides who a request is from.
 * That decision lives in one place, lib/session.ts.
 *
 * Two properties worth stating because they are easy to lose in a refactor:
 *
 *   * `cache: 'no-store'` on every call. A response here is one firm's client data keyed on a
 *     cookie, and a cached one is the worst bug this application could have — the second visitor
 *     seeing the first visitor's queue. Next 15+ does not cache fetches by default, but "the
 *     default changed back" is not something to bet a tenancy boundary on.
 *   * a timeout. The backend is on loopback, so a request that has not answered in ten seconds is
 *     not slow, it is gone, and a hung server component holds a connection until the browser
 *     gives up.
 */

/** Loopback by default, because the backend binds 127.0.0.1 and both live on one host. */
const BACKEND_URL = (process.env.BACKEND_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');

const TIMEOUT_MS = 10_000;

export type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string; headers: Headers };

/**
 * PATCH and DELETE are here for the data screens, and they are the reason `SameSite=Lax` on the
 * session cookie is load-bearing rather than a nicety: an edit is now reachable from a form.
 * GET is never used for a write anywhere in this tier — see the note on the sign-out form.
 */
export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type ApiRequest = {
  method?: Method;
  /** The raw `ca_session` value, or undefined for the login route. */
  cookie?: string | undefined;
  body?: unknown;
};

/**
 * One call. Never throws for an HTTP status — a 401 and a 409 are both normal answers that a page
 * has to render — but does throw if the backend is unreachable, because that is not a state any
 * page can sensibly display and an error boundary says so better than an empty queue would.
 */
export async function apiFetch<T>(path: string, req: ApiRequest = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (req.body !== undefined) headers['content-type'] = 'application/json';
  // Sent as a Cookie header rather than by the fetch cookie jar, because this is a server-to-
  // server call: there is no browser here and nothing to store it in.
  if (req.cookie) headers['cookie'] = `ca_session=${req.cookie}`;

  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}${path}`, {
      method: req.method ?? 'GET',
      headers,
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    // The message, not the stack: it is rendered by an error boundary and BACKEND_URL is
    // infrastructure detail the browser has no business with. Logged in full below.
    console.error(`[api] ${req.method ?? 'GET'} ${path} failed:`, cause);
    throw new Error('the service is not responding');
  }

  if (res.status === 204) return { ok: true, status: 204, data: undefined as T };

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      // A non-JSON body from our own API means something upstream answered instead of it — a
      // proxy error page, most likely. Saying so beats "unexpected token < in JSON".
      return {
        ok: false, status: res.status, headers: res.headers,
        error: `the service returned a ${res.status} that was not JSON`,
      };
    }
  }

  if (!res.ok) {
    const error = typeof (parsed as { error?: unknown } | null)?.error === 'string'
      ? (parsed as { error: string }).error
      : `request failed (${res.status})`;
    return { ok: false, status: res.status, error, headers: res.headers };
  }

  return { ok: true, status: res.status, data: parsed as T };
}
