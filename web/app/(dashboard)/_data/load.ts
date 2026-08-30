/**
 * Reading a list: the query string, and the two failures every list screen has to handle.
 *
 * The filtering is done by the backend, in SQL, over the whole table — not in this tier over a page
 * of rows. That is the difference between a search box and a decoration: a firm with four hundred
 * invoices searching for "INV-2026-041" needs the row found, not the current twenty-five scanned.
 *
 * Which is why `keys` exists. Only the parameters a screen declares are forwarded, and empty ones
 * are dropped. Both halves matter: an unfiltered pass-through would forward anything anybody put in
 * the URL to the API, and an empty `?limit=` forwarded as it stands is a 400, because
 * `z.coerce.number()` reads `''` as 0 and the backend's minimum is 1. A browser submitting a form
 * with an untouched search box produces exactly that.
 */
import { redirect } from 'next/navigation';
import { callAsUser } from '@/lib/session';
import type { ClientOption, Envelope } from '@/lib/types';

/** What Next hands a page as `searchParams`, once awaited. */
export type Query = Record<string, string | string[] | undefined>;

/** One value. A repeated parameter is somebody's URL, not a screen's doing — take the first. */
export const first = (value: string | string[] | undefined): string => {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
};

export function buildQuery(search: Query, keys: readonly string[]): string {
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = first(search[key]).trim();
    if (value !== '') params.set(key, value);
  }
  const qs = params.toString();
  return qs === '' ? '' : `?${qs}`;
}

export type Loaded<T> = { ok: true; data: T } | { ok: false; error: string };

/**
 * A list, or a sentence explaining why not.
 *
 * The 401 redirect is here rather than in each page because it is the same in all of them and it is
 * the one that must not be forgotten: the session was live a moment ago in `requireSession`, so a
 * 401 now means it ended in between — revoked, or the user suspended — and the honest response is
 * the login form rather than an empty table that looks like an empty firm.
 */
export async function fetchList<T>(
  path: string, search: Query, keys: readonly string[],
): Promise<Loaded<T>> {
  const res = await callAsUser<T>(`${path}${buildQuery(search, keys)}`);
  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, data: res.data };
}

/** The parameters every list screen accepts. Individual screens add their own. */
export const LIST_KEYS = ['q', 'status', 'clientId', 'limit', 'offset'] as const;

/**
 * The firm's clients, for the one form field that is a choice between rows.
 *
 * Returns an empty list rather than failing the page if the call does not answer. The form is still
 * useful — every other field can be filled in — and an empty select with the rest of the form beside
 * it explains itself better than an error page instead of the form.
 */
export async function fetchClientOptions(): Promise<ClientOption[]> {
  const res = await callAsUser<Envelope<ClientOption[]>>('/app/client-options');
  if (!res.ok && res.status === 401) redirect('/login');
  return res.ok ? res.data.data : [];
}
