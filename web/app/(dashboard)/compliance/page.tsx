/**
 * The compliance calendar. Soonest due first, and on this screen that ordering *is* the product —
 * Phase 0's sheet was in whatever order somebody typed the rows into it.
 *
 * "Overdue" means open **and** past due. A return filed last month whose deadline has passed is not
 * overdue, it is done, and a calendar that flags it anyway is a calendar people learn to ignore
 * within a week. The `due=overdue` filter carries that pairing, so the link from the overview lands
 * on exactly the rows the number counted.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { ENTITIES } from '@/lib/entities';
import { day, whenDue } from '@/lib/format';
import type { ComplianceRow, Dated, Page } from '@/lib/types';
import DataTable, { type Column } from '../_components/DataTable';
import Pager from '../_components/Pager';
import StatusTag from '../_components/StatusTag';
import Toolbar from '../_components/Toolbar';
import { LIST_KEYS, fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Compliance calendar' };

const meta = ENTITIES.compliance;
const KEYS = [...LIST_KEYS, 'due'] as const;

const columns = (today: string): readonly Column<ComplianceRow>[] => [
  {
    header: 'Due',
    cell: (row) => (
      <>
        <Link href={`/compliance/${row.id}`} className="row-name">{day(row.dueDate)}</Link>
        {row.status === 'open' && (
          <span className={overdue(today, row) ? 'soft bad' : 'soft'}>
            {' · '}{whenDue(today, row.dueDate)}
          </span>
        )}
      </>
    ),
  },
  { header: 'Filing', cell: (row) => <>{row.filingType} <span className="soft">{row.period}</span></> },
  {
    header: 'Client',
    cell: (row) => (
      <Link href={`/clients/${row.clientId}`}>{row.clientName ?? '(client not visible)'}</Link>
    ),
  },
  { header: 'Status', cell: (row) => <StatusTag status={row.status} /> },
  {
    header: 'Reminders',
    align: 'right',
    hideNarrow: true,
    // The count and nothing to edit it with: the scheduler owns this column, and a hand-typed
    // value would desynchronise the ladder from what was actually sent — silently, and in the
    // direction of chasing a client who has already been chased five times.
    cell: (row) => <span className="soft">{row.reminderCount}</span>,
  },
];

const overdue = (today: string, row: ComplianceRow): boolean =>
  row.status === 'open' && row.dueDate < today;

export default async function CompliancePage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const search = await searchParams;
  const res = await fetchList<Page<ComplianceRow> & Dated>('/app/compliance-items', search, KEYS);

  return (
    <main>
      <h1>{meta.title}</h1>
      <p className="sub">{meta.blurb}</p>

      <Toolbar
        action="/compliance"
        q={first(search.q)}
        status={first(search.status)}
        statuses={meta.filters}
        searchHint={meta.searchHint}
        newHref="/compliance/new"
        newLabel="Add a filing"
      >
        <select name="due" defaultValue={first(search.due)} aria-label="Deadline">
          <option value="">Any deadline</option>
          <option value="overdue">Overdue and open</option>
          <option value="week">Due within a week</option>
          <option value="month">Due within a month</option>
        </select>
      </Toolbar>

      {!res.ok ? (
        <p className="error" role="alert">Could not load the calendar: {res.error}</p>
      ) : (
        <>
          <DataTable
            rows={res.data.data}
            columns={columns(res.data.today)}
            empty={first(search.q) || first(search.status) || first(search.due)
              ? 'Nothing in the calendar matches that.'
              : 'The calendar is empty. Add the returns the firm owes.'}
          />
          <Pager
            path="/compliance"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="filings"
          />
        </>
      )}
    </main>
  );
}
