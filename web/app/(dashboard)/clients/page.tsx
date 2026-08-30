/**
 * The client list, with the work outstanding against each one.
 *
 * The three counts are the reason this is not just a contact list. "Priya Nair, active" tells a
 * partner nothing they cannot get from their own memory; "Priya Nair — 2 returns open, 1 document
 * pending, 1 invoice unpaid" is the state of the relationship in one line, and it is the join the
 * spreadsheet could not do at all.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { ENTITIES } from '@/lib/entities';
import type { ClientRow, Page } from '@/lib/types';
import DataTable, { type Column } from '../_components/DataTable';
import Pager from '../_components/Pager';
import StatusTag from '../_components/StatusTag';
import Toolbar from '../_components/Toolbar';
import { LIST_KEYS, fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Clients' };

const meta = ENTITIES.clients;

const columns: readonly Column<ClientRow>[] = [
  {
    header: 'Client',
    cell: (row) => (
      <>
        <Link href={`/clients/${row.id}`} className="row-name">{row.name}</Link>
        <span className="soft"> · {row.clientRef}</span>
      </>
    ),
  },
  {
    header: 'Contact',
    hideNarrow: true,
    cell: (row) => (
      <>
        <span className="soft">{row.email}</span>
        {row.phone && <span className="soft"> · {row.phone}</span>}
      </>
    ),
  },
  { header: 'Status', cell: (row) => <StatusTag status={row.status} /> },
  {
    header: 'Outstanding',
    cell: (row) => {
      const parts: string[] = [];
      if (row.openFilings > 0) parts.push(`${row.openFilings} filing${row.openFilings === 1 ? '' : 's'}`);
      if (row.pendingDocuments > 0) parts.push(`${row.pendingDocuments} document${row.pendingDocuments === 1 ? '' : 's'}`);
      if (row.unpaidInvoices > 0) parts.push(`${row.unpaidInvoices} invoice${row.unpaidInvoices === 1 ? '' : 's'}`);
      // "—" rather than "0, 0, 0": a client with nothing outstanding is the normal case and should
      // read as quiet, not as three zeroes to check.
      return parts.length === 0 ? <span className="soft">—</span> : <span>{parts.join(' · ')}</span>;
    },
  },
];

export default async function ClientsPage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const search = await searchParams;
  const res = await fetchList<Page<ClientRow>>('/app/clients', search, LIST_KEYS);

  return (
    <main>
      <h1>{meta.title}</h1>
      <p className="sub">{meta.blurb}</p>

      <Toolbar
        action="/clients"
        q={first(search.q)}
        status={first(search.status)}
        statuses={meta.filters}
        searchHint={meta.searchHint}
        newHref="/clients/new"
        newLabel="Add a client"
      />

      {!res.ok ? (
        <p className="error" role="alert">Could not load the clients: {res.error}</p>
      ) : (
        <>
          <DataTable
            rows={res.data.data}
            columns={columns}
            empty={first(search.q) || first(search.status)
              ? 'No client matches that.'
              : 'No clients yet. Add the first one, or import the firm’s spreadsheet.'}
          />
          <Pager
            path="/clients"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="clients"
          />
        </>
      )}
    </main>
  );
}
