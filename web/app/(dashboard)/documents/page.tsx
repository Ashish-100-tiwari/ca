/**
 * The documents tracker: what the firm is waiting on from clients.
 *
 * Outstanding first, oldest request first inside that. The backend orders on `received_at IS NOT
 * NULL` rather than the timestamp itself, because Postgres sorts NULLs last on an ascending sort and
 * the naive ordering would put every document already in hand at the top of a screen whose entire
 * purpose is the ones that are not.
 *
 * `Chases` is the follow-up ladder's own count. It stops at a fortnight — past that the automation
 * has given up, and the row is a person's job.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { ENTITIES } from '@/lib/entities';
import { ago, stamp } from '@/lib/format';
import type { DocumentRow, Page } from '@/lib/types';
import DataTable, { type Column } from '../_components/DataTable';
import Pager from '../_components/Pager';
import StatusTag from '../_components/StatusTag';
import Toolbar from '../_components/Toolbar';
import { LIST_KEYS, fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Documents' };

const meta = ENTITIES.documents;

const columns = (timezone: string, now: Date): readonly Column<DocumentRow>[] => [
  {
    header: 'Document',
    cell: (row) => (
      <>
        <Link href={`/documents/${row.id}`} className="row-name">{row.name}</Link>
        <span className="soft"> · for {row.complianceType}</span>
      </>
    ),
  },
  {
    header: 'Client',
    cell: (row) => (
      <Link href={`/clients/${row.clientId}`}>{row.clientName ?? '(client not visible)'}</Link>
    ),
  },
  { header: 'Status', cell: (row) => <StatusTag status={row.status} /> },
  {
    header: 'Waiting',
    cell: (row) => (row.receivedAt
      ? <span className="soft">in {stamp(row.receivedAt, timezone)}</span>
      : <span className="soft">{ago(row.requestedAt, now)}</span>),
  },
  {
    header: 'Chases',
    align: 'right',
    hideNarrow: true,
    cell: (row) => <span className="soft">{row.attempts}</span>,
  },
];

export default async function DocumentsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const user = await requireSession();
  const search = await searchParams;
  const res = await fetchList<Page<DocumentRow>>('/app/documents', search, LIST_KEYS);
  const now = new Date();

  return (
    <main>
      <h1>{meta.title}</h1>
      <p className="sub">{meta.blurb}</p>

      <Toolbar
        action="/documents"
        q={first(search.q)}
        status={first(search.status)}
        statuses={meta.filters}
        searchHint={meta.searchHint}
        newHref="/documents/new"
        newLabel="Ask for a document"
      />

      {!res.ok ? (
        <p className="error" role="alert">Could not load the documents: {res.error}</p>
      ) : (
        <>
          <DataTable
            rows={res.data.data}
            columns={columns(user.timezone, now)}
            empty={first(search.q) || first(search.status)
              ? 'No document matches that.'
              : 'Nothing is outstanding. Add a document when the firm needs something from a client.'}
          />
          <Pager
            path="/documents"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="documents"
          />
        </>
      )}
    </main>
  );
}
