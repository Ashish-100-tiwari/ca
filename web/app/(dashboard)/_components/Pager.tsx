/**
 * "26–50 of 118", with the two links that move between pages.
 *
 * The count is the point, more than the links are. A list that shows twenty-five rows and says
 * nothing about the rest reads as the whole of the firm's work, and a partner who has seen the
 * screen twice stops scrolling — so the sentence states the total behind the filter even when there
 * is only one page of it.
 *
 * Links carry the current filter forward. Losing `?q=` on "next" would silently page through
 * something other than what is on screen, which is worse than having no pager.
 */
import Link from 'next/link';
import type { Query } from '../_data/load';
import { first } from '../_data/load';

const href = (path: string, search: Query, offset: number): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (key === 'offset') continue;
    const one = first(value).trim();
    if (one !== '') params.set(key, one);
  }
  if (offset > 0) params.set('offset', String(offset));
  const qs = params.toString();
  return qs === '' ? path : `${path}?${qs}`;
};

export default function Pager({
  path, search, total, limit, offset, noun,
}: {
  path: string;
  search: Query;
  total: number;
  limit: number;
  offset: number;
  /** Plural. "invoices", "filings" — the sentence reads better naming the thing than "rows". */
  noun: string;
}) {
  if (total === 0) return null;

  const shown = Math.min(limit, Math.max(total - offset, 0));
  const from = offset + 1;
  const to = offset + shown;
  const hasPrev = offset > 0;
  const hasNext = to < total;

  return (
    <div className="pager">
      <span>
        {total <= limit && offset === 0
          ? `${total} ${total === 1 ? noun.replace(/s$/, '') : noun}`
          : `${from}–${to} of ${total} ${noun}`}
      </span>
      <span className="pager-links">
        {hasPrev && (
          <Link href={href(path, search, Math.max(offset - limit, 0))} rel="prev">← Previous</Link>
        )}
        {hasNext && <Link href={href(path, search, offset + limit)} rel="next">Next →</Link>}
      </span>
    </div>
  );
}
