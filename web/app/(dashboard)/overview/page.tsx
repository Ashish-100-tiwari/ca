/**
 * Where the work is. The screen Phase 0 could not have.
 *
 * The spreadsheet had seven tabs and no summary, so "what needs doing today" was seven scrolls and a
 * mental tally — which in practice meant it was answered on the day somebody remembered to ask. Every
 * number here is a count the database can produce in one statement, and each one is a link to the
 * rows behind it: a figure a partner cannot click through to is a figure they cannot act on.
 *
 * The numbers that lead are the ones that mean somebody is waiting — overdue, unanswered, stalled —
 * not the totals. A dashboard whose largest number is "412 clients" is a dashboard that gets glanced
 * at; one whose largest number is "9 returns overdue" gets read.
 *
 * Every date comparison behind these figures was made by Postgres in the *firm's* timezone, against
 * the same "today" the scheduler uses. This page renders that date rather than computing one, so the
 * dashboard cannot call a filing overdue at 18:30 IST because the server has ticked over in UTC and
 * then disagree with the reminder emails the product has just sent.
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { callAsUser, requireSession } from '@/lib/session';
import { day, money, stamp } from '@/lib/format';
import type { Envelope, Summary } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Overview' };

export default async function OverviewPage() {
  const user = await requireSession();
  const res = await callAsUser<Envelope<Summary>>('/app/summary');

  if (!res.ok && res.status === 401) redirect('/login');
  if (!res.ok) {
    return (
      <main>
        <h1>Overview</h1>
        <p className="error" role="alert">Could not load the summary: {res.error}</p>
      </main>
    );
  }

  const s = res.data.data;
  const attention = s.compliance.overdue + s.documents.waitingOverTwoWeeks
    + s.invoices.overdue + s.queries.awaitingApproval + s.leads.followupDue;

  return (
    <main>
      <h1>{s.firmName ?? 'Overview'}</h1>
      <p className="sub">
        {day(s.today)} in {s.timezone}
        {' — '}
        {attention === 0
          ? 'nothing is overdue and nothing is waiting on a decision.'
          : `${attention} ${attention === 1 ? 'thing needs' : 'things need'} attention.`}
      </p>

      {/* First, and separately, because these are the ones with a person on the other end of them. */}
      <h2>Needs attention</h2>
      <section className="tiles">
        <Tile
          href="/compliance?due=overdue&status=open"
          n={s.compliance.overdue}
          label="returns overdue"
          tone={s.compliance.overdue > 0 ? 'bad' : 'good'}
          note={`${s.compliance.dueSoon} more due within a week`}
        />
        <Tile
          href="/invoices?due=overdue&status=unpaid"
          n={s.invoices.overdue}
          label="invoices overdue"
          tone={s.invoices.overdue > 0 ? 'bad' : 'good'}
          note={s.invoices.escalated > 0
            ? `${s.invoices.escalated} escalated to a partner`
            : 'none escalated'}
        />
        <Tile
          href="/documents?status=outstanding"
          n={s.documents.waitingOverTwoWeeks}
          label="documents chased out"
          tone={s.documents.waitingOverTwoWeeks > 0 ? 'warn' : 'good'}
          // The follow-up ladder in documentChase.ts stops after a fortnight. Past that the
          // automation has given up, so if anyone is going to get the document, it is a person.
          note="asked for over two weeks ago — the automation has stopped chasing these"
        />
        <Tile
          href="/approvals"
          n={s.queries.awaitingApproval}
          label="replies awaiting approval"
          tone={s.queries.awaitingApproval > 0 ? 'warn' : 'good'}
          note="nothing here has been sent to a client"
        />
        <Tile
          href="/leads?status=open"
          n={s.leads.followupDue}
          label="leads to follow up"
          tone={s.leads.followupDue > 0 ? 'warn' : 'good'}
          note={`${s.leads.new + s.leads.qualifying} still open`}
        />
        <Tile
          href="/errors?since=24h"
          n={s.errors.last24Hours}
          label="failures in 24 hours"
          tone={s.errors.last24Hours > 0 ? 'bad' : 'good'}
          note={s.errors.lastAt
            ? `last: ${s.errors.lastSource ?? 'unknown'}, ${stamp(s.errors.lastAt, user.timezone)}`
            : 'nothing in the log'}
        />
      </section>

      <h2>What the firm is owed</h2>
      {s.invoices.outstanding.length === 0 ? (
        <p className="sub">Nothing is outstanding.</p>
      ) : (
        <div className="card">
          {/* Grouped by currency and never added across them: a total with a mixed unit is not a
              total, and "4,20,000 outstanding" with a fifth of it in dollars is worse than
              silence. Most firms here have one currency and see one line. */}
          <ul className="facts">
            {s.invoices.outstanding.map((row) => (
              <li key={row.currency}>
                <span className="fact-n">{money(row.amount, row.currency)}</span>
                {' unpaid across '}{row.count}{row.count === 1 ? ' invoice' : ' invoices'}
                {row.overdueCount > 0 && (
                  <>
                    {' — of which '}
                    <strong>{money(row.overdueAmount, row.currency)}</strong>
                    {' is overdue ('}{row.overdueCount}{')'}
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <h2>The seven records</h2>
      <p className="sub">
        The same seven lists the firm kept in a spreadsheet before this product existed. The first
        five can be edited here; a question and an error are records of something that happened, so
        they are read-only.
      </p>
      <div className="table-wrap">
        <table className="grid">
          <thead>
            <tr>
              <th scope="col">Record</th>
              <th scope="col" className="num">Total</th>
              <th scope="col">Where it stands</th>
            </tr>
          </thead>
          <tbody>
            <Row href="/clients" name="Clients" total={s.clients.total}>
              {s.clients.active} active · {s.clients.inactive} inactive
            </Row>
            <Row href="/compliance" name="Compliance calendar" total={s.compliance.total}>
              {s.compliance.open} open · {s.compliance.filed} filed · {s.compliance.waived} waived
            </Row>
            <Row href="/documents" name="Documents" total={s.documents.total}>
              {s.documents.pending} pending · {s.documents.stalled} stalled
              {' · '}{s.documents.received} received · {s.documents.cancelled} cancelled
            </Row>
            <Row href="/invoices" name="Invoices" total={s.invoices.total}>
              {s.invoices.unpaid} unpaid · {s.invoices.paid} paid
              {' · '}{s.invoices.writtenOff} written off
            </Row>
            <Row href="/leads" name="Leads" total={s.leads.total}>
              {s.leads.new} new · {s.leads.qualifying} qualifying · {s.leads.converted} converted
              {' · '}{s.leads.lost + s.leads.coldClosed} closed
            </Row>
            <Row href="/queries" name="Client questions" total={s.queries.last7Days}>
              in the last 7 days · {s.queries.awaitingApproval} replies awaiting approval
            </Row>
            <Row href="/errors" name="Error log" total={s.errors.last7Days}>
              in the last 7 days · read-only, by database grant
            </Row>
          </tbody>
        </table>
      </div>
    </main>
  );
}

function Tile({
  href, n, label, note, tone,
}: {
  href: string; n: number; label: string; note: string; tone: 'good' | 'warn' | 'bad';
}) {
  return (
    <Link href={href} className={`tile tone-${n === 0 ? 'good' : tone}`}>
      <span className="tile-n">{n}</span>
      <span className="tile-label">{label}</span>
      <span className="tile-note">{note}</span>
    </Link>
  );
}

function Row({
  href, name, total, children,
}: {
  href: string; name: string; total: number; children: ReactNode;
}) {
  return (
    <tr>
      <th scope="row"><Link href={href}>{name}</Link></th>
      <td className="num">{total}</td>
      <td className="soft">{children}</td>
    </tr>
  );
}
