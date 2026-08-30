/**
 * A table. Server-rendered, no sorting, no column hiding, no client JavaScript.
 *
 * The ordering is the backend's and there is no way to change it, which is a deliberate limitation
 * on four of these screens: the compliance calendar sorted anything other than soonest-first is a
 * calendar whose tail never gets read, and the same is true of the oldest unanswered document
 * request. A screen that can be re-sorted is a screen someone leaves sorted the wrong way.
 *
 * Columns are passed in by the page rather than derived from the row, because the useful column set
 * genuinely differs — a client row shows three counts of outstanding work, an invoice row shows
 * money and a reminder count — and a generic renderer that guessed would produce five tables of
 * uuids.
 */
import type { ReactNode } from 'react';

export type Column<T> = {
  header: string;
  cell: (row: T) => ReactNode;
  /** Numbers right-align, so that a column of amounts can be compared down its edge. */
  align?: 'right';
  /** A column that would push the table wider than the shell on a narrow screen. */
  hideNarrow?: boolean;
};

export default function DataTable<T extends { id: string }>({
  rows, columns, empty,
}: {
  rows: readonly T[];
  columns: readonly Column<T>[];
  /** What to say when there is nothing — always about *this* filter, never "no data". */
  empty: string;
}) {
  if (rows.length === 0) return <p className="empty">{empty}</p>;

  return (
    <div className="table-wrap">
      <table className="grid">
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.header}
                className={[
                  column.align === 'right' ? 'num' : '',
                  column.hideNarrow ? 'narrow-hide' : '',
                ].filter(Boolean).join(' ') || undefined}
                scope="col"
              >
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              {columns.map((column) => (
                <td
                  key={column.header}
                  className={[
                    column.align === 'right' ? 'num' : '',
                    column.hideNarrow ? 'narrow-hide' : '',
                  ].filter(Boolean).join(' ') || undefined}
                >
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
