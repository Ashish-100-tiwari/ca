/**
 * Invoices: what the firm is owed. Unpaid first, soonest due first.
 *
 * Amounts are right-aligned and rendered in each invoice's own currency, never converted and never
 * totalled here — the total is on the overview, grouped by currency, for the reason given there.
 *
 * `escalated` is its own tag rather than a status, because it is orthogonal to one: an escalated
 * invoice is still unpaid. It means the reminder ladder ran out and the firm's own partner was
 * written to, which is the point at which the product stops chasing and a person takes over.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { ENTITIES } from '@/lib/entities';
import { day, money, whenDue } from '@/lib/format';
import type { Dated, InvoiceRow, Page } from '@/lib/types';
import DataTable, { type Column } from '../_components/DataTable';
import Pager from '../_components/Pager';
import StatusTag from '../_components/StatusTag';
import Toolbar from '../_components/Toolbar';
import { LIST_KEYS, fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Invoices' };

const meta = ENTITIES.invoices;
const KEYS = [...LIST_KEYS, 'due', 'escalated'] as const;

const columns = (today: string): readonly Column<InvoiceRow>[] => [
  {
    header: 'Invoice',
    cell: (row) => <Link href={`/invoices/${row.id}`} className="row-name">{row.invoiceRef}</Link>,
  },
  {
    header: 'Client',
    cell: (row) => (
      <Link href={`/clients/${row.clientId}`}>{row.clientName ?? '(client not visible)'}</Link>
    ),
  },
  { header: 'Amount', align: 'right', cell: (row) => money(row.amount, row.currency) },
  {
    header: 'Due',
    cell: (row) => (
      <>
        {day(row.dueDate)}
        {row.status === 'unpaid' && (
          <span className={row.dueDate < today ? 'soft bad' : 'soft'}>
            {' · '}{whenDue(today, row.dueDate)}
          </span>
        )}
      </>
    ),
  },
  {
    header: 'Status',
    cell: (row) => (
      <>
        <StatusTag status={row.status} />
        {row.escalated && <span className="tag tone-bad">escalated</span>}
      </>
    ),
  },
  {
    header: 'Reminders',
    align: 'right',
    hideNarrow: true,
    cell: (row) => <span className="soft">{row.reminderCount}</span>,
  },
];

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const search = await searchParams;
  const res = await fetchList<Page<InvoiceRow> & Dated>('/app/invoices', search, KEYS);

  return (
    <main>
      <h1>{meta.title}</h1>
      <p className="sub">{meta.blurb}</p>

      <Toolbar
        action="/invoices"
        q={first(search.q)}
        status={first(search.status)}
        statuses={meta.filters}
        searchHint={meta.searchHint}
        newHref="/invoices/new"
        newLabel="Record an invoice"
      >
        <select name="due" defaultValue={first(search.due)} aria-label="Deadline">
          <option value="">Any due date</option>
          <option value="overdue">Overdue and unpaid</option>
        </select>
        <select name="escalated" defaultValue={first(search.escalated)} aria-label="Escalated">
          <option value="">Escalated or not</option>
          <option value="true">Escalated to a partner</option>
          <option value="false">Not escalated</option>
        </select>
      </Toolbar>

      {!res.ok ? (
        <p className="error" role="alert">Could not load the invoices: {res.error}</p>
      ) : (
        <>
          <DataTable
            rows={res.data.data}
            columns={columns(res.data.today)}
            empty={first(search.q) || first(search.status) || first(search.due)
              ? 'No invoice matches that.'
              : 'No invoices recorded yet.'}
          />
          <Pager
            path="/invoices"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="invoices"
          />
        </>
      )}
    </main>
  );
}
