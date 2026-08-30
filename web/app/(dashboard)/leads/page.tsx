/**
 * Leads: enquiries that have not become clients yet. Newest first, because an enquiry answered
 * within the hour and an enquiry answered on Thursday are different businesses.
 *
 * `Score` and `Urgency` are the classifier's reading of what they wrote, not a judgement typed by
 * anybody — and both are editable, because a model that has misread an enquiry should be corrected
 * rather than argued with. Clearing the urgency puts the lead back in front of the classifier.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireSession } from '@/lib/session';
import { ENTITIES } from '@/lib/entities';
import { ago, day, whenDue } from '@/lib/format';
import type { Dated, LeadRow, Page } from '@/lib/types';
import DataTable, { type Column } from '../_components/DataTable';
import Pager from '../_components/Pager';
import StatusTag from '../_components/StatusTag';
import Toolbar from '../_components/Toolbar';
import { LIST_KEYS, fetchList, first, type Query } from '../_data/load';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Leads' };

const meta = ENTITIES.leads;
const KEYS = [...LIST_KEYS, 'source', 'urgency'] as const;

const columns = (today: string, now: Date): readonly Column<LeadRow>[] => [
  {
    header: 'Enquiry',
    cell: (row) => (
      <>
        <Link href={`/leads/${row.id}`} className="row-name">{row.name ?? row.email}</Link>
        {row.name && <span className="soft"> · {row.email}</span>}
        {row.requirement && (
          // One line of what they asked for. The full text is on the detail screen; a table cell
          // that grows to four hundred characters makes every other row unreadable.
          <div className="soft clip">{row.requirement}</div>
        )}
      </>
    ),
  },
  {
    header: 'Urgency',
    cell: (row) => (row.urgency
      ? <span className={`tag tone-${row.urgency === 'high' ? 'bad' : row.urgency === 'medium' ? 'warn' : 'plain'}`}>
        {row.urgency}
      </span>
      : <span className="soft">not read yet</span>),
  },
  { header: 'Score', align: 'right', cell: (row) => (row.score === null ? <span className="soft">—</span> : row.score) },
  { header: 'Status', cell: (row) => <StatusTag status={row.status} /> },
  {
    header: 'Follow up',
    cell: (row) => {
      if (!row.followupDate) return <span className="soft">{ago(row.createdAt, now)}</span>;
      const due = row.followupDate <= today
        && (row.status === 'new' || row.status === 'qualifying');
      return (
        <>
          {day(row.followupDate)}
          <span className={due ? 'soft bad' : 'soft'}> · {whenDue(today, row.followupDate)}</span>
        </>
      );
    },
  },
];

export default async function LeadsPage({ searchParams }: { searchParams: Promise<Query> }) {
  await requireSession();
  const search = await searchParams;
  const res = await fetchList<Page<LeadRow> & Dated>('/app/leads', search, KEYS);
  const now = new Date();

  return (
    <main>
      <h1>{meta.title}</h1>
      <p className="sub">{meta.blurb}</p>

      <Toolbar
        action="/leads"
        q={first(search.q)}
        status={first(search.status)}
        statuses={meta.filters}
        searchHint={meta.searchHint}
        newHref="/leads/new"
        newLabel="Add an enquiry"
      >
        <select name="urgency" defaultValue={first(search.urgency)} aria-label="Urgency">
          <option value="">Any urgency</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
          <option value="unclear">Unclear</option>
        </select>
        <select name="source" defaultValue={first(search.source)} aria-label="Source">
          <option value="">Any source</option>
          <option value="email">Email</option>
          <option value="website">Website form</option>
          <option value="manual">Typed in by hand</option>
        </select>
      </Toolbar>

      {!res.ok ? (
        <p className="error" role="alert">Could not load the leads: {res.error}</p>
      ) : (
        <>
          <DataTable
            rows={res.data.data}
            columns={columns(res.data.today, now)}
            empty={first(search.q) || first(search.status) || first(search.urgency)
              ? 'No enquiry matches that.'
              : 'No enquiries yet. One arriving by email appears here on its own.'}
          />
          <Pager
            path="/leads"
            search={search}
            total={res.data.total}
            limit={res.data.limit}
            offset={res.data.offset}
            noun="leads"
          />
        </>
      )}
    </main>
  );
}
