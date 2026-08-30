/**
 * The search box and the filters, as a plain GET form.
 *
 * `method="get"` and no JavaScript at all: submitting puts the filter in the URL, which means a
 * filtered list is a link — shareable, bookmarkable, and correct in the back button. A React
 * onChange handler would give a slightly smoother feel and take all three of those away.
 *
 * GET is also the right verb on its own merits. This form reads; nothing about pressing Search
 * changes the firm's data, so there is nothing here for `SameSite=Lax` to have to protect.
 *
 * The filter is applied by the backend over the whole table, not by this component over the rows on
 * screen — see _data/load.ts. Every input below is named after a parameter the route accepts.
 */
import Link from 'next/link';
import type { ReactNode } from 'react';

export default function Toolbar({
  action, q, status, statuses, searchHint, newHref, newLabel, children,
}: {
  /** The list's own path. Submitting resets to the first page, which is what a new filter means. */
  action: string;
  q: string;
  status: string;
  statuses: readonly { value: string; label: string }[];
  searchHint: string;
  newHref?: string;
  newLabel?: string;
  /** Extra selects a screen has of its own — a due-date window, a source. */
  children?: ReactNode;
}) {
  return (
    <form className="toolbar" method="get" action={action}>
      <input
        type="search"
        name="q"
        defaultValue={q}
        placeholder={`Search ${searchHint}`}
        aria-label={`Search ${searchHint}`}
        maxLength={160}
      />

      <select name="status" defaultValue={status} aria-label="Status">
        <option value="">Any status</option>
        {statuses.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>

      {children}

      <button type="submit">Search</button>

      {/* A link, not a submit: the new-row form is a different page and this button must not
          carry the current filter into it as default values. */}
      {newHref && <Link className="button-link" href={newHref}>{newLabel ?? 'Add'}</Link>}
    </form>
  );
}
