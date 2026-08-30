/**
 * The dashboard's data screens — the seven things a CA firm actually works on.
 *
 * Phase 0 was one Google spreadsheet with seven tabs, and a partner's whole view of the product
 * was those tabs: Clients, Compliance_Calendar, Documents_Tracker, Leads, Invoices, Query_Log,
 * Error_Log. Phases 1–4 replaced the *machinery* behind them with seventeen tables, RLS and a
 * scheduler, and left the firm with no way to look at any of it except `curl` with an internal
 * token. This file is what gives the tabs back.
 *
 * Everything is registered inside the session scope, so — as in app.ts — no route takes a tenant
 * or a user id. Both come from the session row.
 *
 * ## Why this is not `registerCrud`
 *
 * `src/api/crud.ts` generates `/v1`'s five endpoints per entity and is deliberately reused for six
 * tables. It is the wrong shape here, in three ways that all point the same direction:
 *
 *   * **The reads are different.** `/v1` returns rows. A screen needs the client's *name* next to
 *     a document, a total for the pager, and a text search — so each list here is an explicit
 *     query with a join, not a generic `select *`.
 *   * **The writes are narrower on purpose.** `/v1` lets a caller PATCH `reminder_count` and
 *     `last_reminder_at`, because the scheduler legitimately owns those columns and has to write
 *     them. A person editing them by hand desynchronises the reminder ladder from what was
 *     actually sent — silently, and in the direction of chasing a client who has already been
 *     chased five times. So the schemas below omit every pass-managed column.
 *   * **The identity is different.** A `/v1` caller is our own infrastructure holding a token. An
 *     `/app` caller is a person with a role, and deleting a client is not the same act as editing
 *     their phone number.
 *
 * ## Who may do what
 *
 * Reading and editing: anybody signed in. Data entry is what staff are for, and a firm whose
 * junior cannot add a filing will keep the spreadsheet.
 *
 * Deleting: a partner only. Not because a delete is dangerous to the system — the composite
 * foreign keys make an orphan impossible, and the database refuses to delete a client who still
 * has invoices — but because it is the one operation that destroys the firm's own record of work
 * it did. The status columns (`inactive`, `cancelled`, `waived`, `written_off`, `lost`) exist so
 * that the normal way to make a row go away leaves it readable.
 *
 * `errors` is read-only for everyone, and that is enforced one level below this file: 0002 grants
 * `ca_app` only SELECT and INSERT on it. A log a firm can edit is not a log, and rather than
 * writing a route that would earn a 42501 from Postgres, there is no route.
 *
 * `queries` is read-only for a different reason: it is not a table. Phase 0's Query_Log had a
 * `query_text` column and an `ai_response` column on one row; here an inbound question and the
 * outbound answer are two rows in `messages`, joined by `thread_id`. So the screen is a view over
 * that, and the thing you *do* to a query — approve the reply — already has a screen of its own.
 */
import {
  and, asc, desc, eq, gte, ilike, inArray, lt, lte, or, sql, type SQL,
} from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTenant, type Tx } from '../../db/client.ts';
import { loadAiConfig } from '../../config.ts';
import {
  clients, complianceItems, documents, errors, invoices, leads, messages, tenants,
} from '../../db/schema.ts';
import { addDaysToDate } from '../../domain/dates.ts';
import { markDocumentReceived } from '../../domain/documents.ts';
import { todayInTimezone } from '../../domain/jobRuns.ts';
import {
  markComplianceFiled, markInvoicePaid, openLead, requestDocument,
} from '../../domain/transitions.ts';
import { userOf } from '../appAuth.ts';
import { findPgError } from '../pgErrors.ts';

const uuid = z.uuid();
const emailAddress = z.email();
const isoDate = z.iso.date();
const nonEmpty = z.string().trim().min(1);

/** Same rule as /v1: a decimal string all the way to numeric(14,2), never a float. */
const money = z.union([
  z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, 'must be an amount like 12500 or 12500.00'),
  z.number().nonnegative().max(1e12),
]).transform((v) => (typeof v === 'number' ? v.toFixed(2) : v));

/**
 * A blank string from an HTML form means "leave this empty", not "set this to the empty string".
 *
 * Every optional text input in the dashboard posts `''` when untouched, and `''` in `clients.phone`
 * is a value that looks like a phone number to every `IS NOT NULL` in the codebase. Wrapping the
 * field rather than trimming in the browser is deliberate: the browser is not where a data rule
 * gets to live.
 *
 * It also covers the numeric case, where the alternative is worse than a stray empty string:
 * `z.coerce.number()` turns `''` into **0**, so an untouched lead score would be saved as a
 * confident zero rather than as "not scored".
 */
const blankToNull = <T extends z.ZodType>(inner: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), inner.nullable());

const listQuery = z.object({
  /** Free text. Matched against the columns a person would recognise a row by. */
  q: z.string().trim().max(160).optional(),
  status: z.string().trim().max(40).optional(),
  clientId: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * `LIKE` pattern for a user's search box.
 *
 * The escaping is the whole point: a search for `50%` with `%` left alone is a wildcard in the
 * middle of the pattern and matches every invoice in the firm, which reads as a broken filter
 * rather than as a subtle SQL detail. Backslash goes first — it is Postgres's default LIKE escape
 * character, so escaping it last would escape the escapes.
 */
const contains = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** "two filings, one invoice and three document requests" — for a sentence a person reads. */
const sentenceList = (parts: readonly string[]): string =>
  (parts.length <= 1 ? parts[0] ?? '' : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** `undefined` when nothing was searched for, so the result can be spread into `where()`. */
function search(q: string | undefined, columns: readonly unknown[]): SQL | undefined {
  if (!q) return undefined;
  const pattern = contains(q);
  const parts = columns.map((c) => ilike(c as never, pattern));
  return parts.length === 1 ? parts[0] : or(...parts);
}

/** `and()` over the conditions that are actually present. */
const where = (...parts: (SQL | undefined)[]): SQL | undefined => {
  const present = parts.filter((p): p is SQL => p !== undefined);
  if (present.length === 0) return undefined;
  return present.length === 1 ? present[0] : and(...present);
};

/** The row count behind a page, so a screen can say "25 of 118" instead of implying 25 is all. */
const countRows = async (tx: Tx, table: PgTable, cond: SQL | undefined): Promise<number> => {
  const q = tx.select({ n: sql<number>`count(*)::int` }).from(table as never).$dynamic();
  if (cond) q.where(cond);
  // The cast is on the *result*, not on the query: `from(table as never)` erases drizzle's row
  // type, and the shape being asserted here is the one literally selected two lines up.
  const rows = await q as unknown as { n: number }[];
  return rows[0]?.n ?? 0;
};

/**
 * The messages sent and received about one row.
 *
 * This is the answer to the question a partner actually has in front of an overdue invoice —
 * "have we chased this, and what did we say?" — and it is the fact the spreadsheet could never
 * hold: Phase 0 had a `reminder_count` and no record of the reminders themselves.
 */
function activityFor(tx: Tx, entityRef: string, limit = 20) {
  return tx.select({
    id: messages.id,
    direction: messages.direction,
    subject: messages.subject,
    body: messages.body,
    status: messages.status,
    error: messages.error,
    draftKind: messages.draftKind,
    draftStatus: messages.draftStatus,
    sentAt: messages.sentAt,
    createdAt: messages.createdAt,
  }).from(messages)
    .where(eq(messages.entityRef, entityRef))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
}

/** The client a row belongs to, by name. A uuid on screen tells a partner nothing. */
async function clientOf(tx: Tx, clientId: string) {
  const [row] = await tx.select({
    id: clients.id, clientRef: clients.clientRef, name: clients.name,
    email: clients.email, phone: clients.phone, status: clients.status,
  }).from(clients).where(eq(clients.id, clientId)).limit(1);
  return row ?? null;
}

/** The join every screen that hangs off a client needs, spelled out once. */
const clientJoin = (tenantCol: unknown, clientCol: unknown): SQL => and(
  eq(clients.tenantId, tenantCol as never), eq(clients.id, clientCol as never),
) as SQL;

/**
 * Refuses a non-partner. Returns true when the reply has been sent and the handler must stop.
 *
 * Decided here and not in the dashboard: a hidden button is a hint, and the hint is not what makes
 * the rule hold.
 */
function refusedForRole(req: FastifyRequest, reply: FastifyReply, what: string): boolean {
  if (userOf(req).role === 'partner') return false;
  void reply.code(403).send({ error: `only a partner may ${what}` });
  return true;
}

// --------------------------------------------------------------------- writes

/**
 * The five editable entities, and exactly which fields a person may set.
 *
 * `create` and `update` are separate schemas rather than one with everything optional, because they
 * differ in more than optionality: `clients.client_ref` and `invoices.invoice_ref` are the firm's
 * own identifiers, unique per tenant, and changing one after the fact orphans every reference to it
 * in the firm's records and correspondence. So they are create-only.
 */
type WriteSpec = {
  path: string;
  table: PgTable;
  /** For the messages these routes produce. Lower case, no article. */
  singular: string;
  create: z.ZodType<Record<string, unknown>>;
  update: z.ZodType<Record<string, unknown>>;
  /**
   * Rows that would be destroyed along with this one, and must not be — see the DELETE handler.
   * Plural noun, because it appears in a sentence a partner reads.
   */
  dependents?: readonly { table: PgTable; column: unknown; plural: string }[];
};

const WRITABLE: readonly WriteSpec[] = [
  {
    path: 'clients',
    table: clients,
    singular: 'client',
    // `clients` is the parent of three tables, and all three foreign keys are ON DELETE CASCADE
    // (migrations/0001). That is right for removing a whole tenant and wrong for one click on a
    // dashboard, so the delete is stopped above the database rather than relying on a 23503 that
    // will never be raised.
    dependents: [
      { table: complianceItems, column: complianceItems.clientId, plural: 'filings' },
      { table: documents, column: documents.clientId, plural: 'document requests' },
      { table: invoices, column: invoices.clientId, plural: 'invoices' },
    ],
    create: z.strictObject({
      clientRef: nonEmpty.max(64),
      name: nonEmpty.max(200),
      email: emailAddress,
      phone: blankToNull(z.string().trim().max(40)).optional(),
      status: z.enum(['active', 'inactive']).optional(),
    }),
    update: z.strictObject({
      name: nonEmpty.max(200).optional(),
      email: emailAddress.optional(),
      phone: blankToNull(z.string().trim().max(40)).optional(),
      status: z.enum(['active', 'inactive']).optional(),
    }),
  },
  {
    path: 'compliance-items',
    table: complianceItems,
    singular: 'filing',
    create: z.strictObject({
      clientId: uuid,
      filingType: nonEmpty.max(80),
      period: nonEmpty.max(40),
      dueDate: isoDate,
    }),
    update: z.strictObject({
      filingType: nonEmpty.max(80).optional(),
      period: nonEmpty.max(40).optional(),
      dueDate: isoDate.optional(),
      // 'filed' is absent on purpose: it has to move `filed_at` in the same statement to satisfy
      // the paired CHECK, so it goes through POST .../filed. 'waived' is a decision a person
      // makes and needs no timestamp.
      status: z.enum(['open', 'waived']).optional(),
    }),
  },
  {
    path: 'documents',
    table: documents,
    singular: 'document',
    create: z.strictObject({
      clientId: uuid,
      complianceType: nonEmpty.max(80),
      name: nonEmpty.max(200),
    }),
    update: z.strictObject({
      name: nonEmpty.max(200).optional(),
      complianceType: nonEmpty.max(80).optional(),
      // 'received' is absent for the same reason as 'filed' above — POST .../received.
      status: z.enum(['pending', 'stalled', 'cancelled']).optional(),
    }),
  },
  {
    path: 'invoices',
    table: invoices,
    singular: 'invoice',
    create: z.strictObject({
      clientId: uuid,
      invoiceRef: nonEmpty.max(64),
      amount: money,
      currency: z.string().trim().length(3).toUpperCase().optional(),
      dueDate: isoDate,
    }),
    update: z.strictObject({
      amount: money.optional(),
      dueDate: isoDate.optional(),
      // 'paid' goes through POST .../paid, which also sends the acknowledgement.
      status: z.enum(['unpaid', 'written_off']).optional(),
    }),
  },
  {
    path: 'leads',
    table: leads,
    singular: 'lead',
    create: z.strictObject({
      email: emailAddress,
      name: blankToNull(z.string().trim().max(200)).optional(),
      phone: blankToNull(z.string().trim().max(40)).optional(),
      source: z.enum(['email', 'website', 'manual']).optional(),
      requirement: blankToNull(z.string().trim().max(4000)).optional(),
      businessType: blankToNull(z.string().trim().max(120)).optional(),
      urgency: blankToNull(z.enum(['low', 'medium', 'high', 'unclear'])).optional(),
      followupDate: blankToNull(isoDate).optional(),
      notes: blankToNull(z.string().trim().max(8000)).optional(),
    }),
    update: z.strictObject({
      name: blankToNull(z.string().trim().max(200)).optional(),
      phone: blankToNull(z.string().trim().max(40)).optional(),
      requirement: blankToNull(z.string().trim().max(4000)).optional(),
      businessType: blankToNull(z.string().trim().max(120)).optional(),
      // Clearing it is meaningful: it puts the lead back in front of the classifier, which is what
      // a partner wants after correcting a wrong requirement. See migrations/0006.
      urgency: blankToNull(z.enum(['low', 'medium', 'high', 'unclear'])).optional(),
      score: blankToNull(z.coerce.number().int().min(0).max(100)).optional(),
      status: z.enum(['new', 'qualifying', 'converted', 'lost', 'cold_closed']).optional(),
      followupDate: blankToNull(isoDate).optional(),
      notes: blankToNull(z.string().trim().max(8000)).optional(),
    }),
  },
];

/**
 * POST, PATCH and DELETE for one entity.
 *
 * Generic over the table in the same way and for the same reason as crud.ts: drizzle's types do not
 * survive being made generic over "any table", so the builders take a cast, while every value
 * reaching SQL is still parameterised and every column name comes from the schema rather than from
 * the request.
 */
function registerWrites(app: FastifyInstance, spec: WriteSpec): void {
  const base = `/app/${spec.path}`;
  const table = spec.table as never;
  const idColumn = (spec.table as unknown as { id: unknown }).id as never;

  app.post(base, async (req, reply) => {
    const parsed = spec.create.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    const user = userOf(req);
    // tenantId is ours to set and the schema is strict, so there is no field a form could carry to
    // write into another firm. RLS would refuse it as well; this stops it earlier and says why.
    const rows = await withTenant(user.tenantId, (tx) =>
      tx.insert(table).values({ ...parsed.data, tenantId: user.tenantId } as never).returning());
    req.log.info({ userId: user.userId, entity: spec.path }, 'row created from the dashboard');
    return reply.code(201).send({ data: rows[0] });
  });

  app.patch(`${base}/:id`, async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const parsed = spec.update.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    if (Object.keys(parsed.data).length === 0) {
      return reply.code(400).send({ error: 'nothing to change' });
    }

    // `updated_at` is set here rather than by a trigger, matching the rest of the codebase: the
    // column exists so a person can see when a row was last touched, and a PATCH that leaves it at
    // the creation time makes it a lie.
    const rows = await withTenant(userOf(req).tenantId, (tx) => tx.update(table)
      .set({ ...parsed.data, updatedAt: new Date() } as never)
      .where(eq(idColumn, params.data.id as never))
      .returning());
    const row = rows[0];
    // RLS makes "another firm's row" and "no such row" the same answer here, and correctly so: a
    // 404 leaks nothing about what other firms hold.
    if (!row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: row });
  });

  app.delete(`${base}/:id`, async (req, reply) => {
    if (refusedForRole(req, reply, `delete a ${spec.singular}`)) return reply;
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    // Counted first, and refused if anything is attached.
    //
    // The cascade would succeed. That is the problem: one click would take a client's filings, its
    // document requests and its unpaid invoices with it, and the emails already sent about them
    // would be left pointing at ids that no longer resolve. Nothing in the dashboard could show a
    // partner what had just gone, because it would be gone. So a client with work on it is not
    // deletable, and `status = 'inactive'` is the operation that means "we no longer act for them" —
    // it keeps every record readable and takes them out of every scheduled pass.
    //
    // Emptying the client by hand first is still possible: each of these rows has its own delete.
    // That path is slower and each step is individually reversible in the only sense that matters,
    // which is that you can see what you are about to lose.
    if (spec.dependents && spec.dependents.length > 0) {
      const id = params.data.id;
      const counted = await withTenant(userOf(req).tenantId, async (tx) => {
        const found: string[] = [];
        for (const dep of spec.dependents ?? []) {
          const n = await countRows(tx, dep.table, eq(dep.column as never, id as never));
          if (n > 0) found.push(`${n} ${n === 1 ? dep.plural.replace(/s$/, '') : dep.plural}`);
        }
        return found;
      });
      if (counted.length > 0) {
        return reply.code(409).send({
          error: `this ${spec.singular} has ${sentenceList(counted)} attached to it, so deleting it `
            + 'would delete those too. Set the status to inactive instead: the record of the work '
            + 'stays readable and nothing more is sent to them.',
          attached: counted,
        });
      }
    }

    let rows: unknown[];
    try {
      rows = await withTenant(userOf(req).tenantId, (tx) =>
        tx.delete(table).where(eq(idColumn, params.data.id as never)).returning());
    } catch (raw) {
      // A backstop for a foreign key that is not ON DELETE CASCADE — a table added later, or one the
      // count above does not know about. Left to the shared error handler a 23503 would come back as
      // 422 "references a row that does not exist in this tenant", which is true of an insert and
      // backwards for a delete, where the problem is the rows that *do* exist.
      const pg = findPgError(raw);
      if (pg?.code === '23503') {
        return reply.code(409).send({
          error: `this ${spec.singular} still has records attached to it, so it cannot be deleted. `
            + 'Change its status instead — the firm\'s record of the work stays readable that way.',
          ...(pg.constraint ? { constraint: pg.constraint } : {}),
        });
      }
      throw raw;
    }

    if (!rows[0]) return reply.code(404).send({ error: 'not found' });
    req.log.warn(
      { userId: userOf(req).userId, entity: spec.path, id: params.data.id },
      'row deleted from the dashboard',
    );
    return reply.send({ data: { id: params.data.id }, deleted: true });
  });
}

// ------------------------------------------------------------------- the routes

export function registerAppTableRoutes(app: FastifyInstance): void {
  // Read once at registration; every field has a default, so this cannot fail a boot that would
  // otherwise have succeeded. Only used to decide whether a queued message waits for the drafter.
  const aiCfg = loadAiConfig();

  for (const spec of WRITABLE) registerWrites(app, spec);

  /** The firm's local date, for every "is this overdue" comparison on these screens. */
  const localToday = async (tx: Tx): Promise<string> => {
    const [firm] = await tx.select({ timezone: tenants.timezone }).from(tenants).limit(1);
    return todayInTimezone(tx, firm?.timezone ?? 'UTC');
  };

  /**
   * The overview. What the seven screens would tell you, in the numbers that mean "there is work
   * here" — which is the question the spreadsheet's seven tabs could never answer without seven
   * scrolls and a mental tally.
   *
   * Every date comparison is against the *firm's* today, from `todayInTimezone` — the same value
   * the scheduler uses. A dashboard that called a filing overdue at 18:30 IST because the server
   * had ticked over to tomorrow in UTC would disagree with the reminder emails the product had
   * just sent, and the partner would be right to trust neither.
   */
  app.get('/app/summary', async (req) => {
    const user = userOf(req);
    return withTenant(user.tenantId, async (tx) => {
      const [firm] = await tx.select({ firmName: tenants.firmName, timezone: tenants.timezone })
        .from(tenants).limit(1);
      const timezone = firm?.timezone ?? 'UTC';
      const today = await todayInTimezone(tx, timezone);
      const soon = addDaysToDate(today, 7);

      const byStatus = async (table: PgTable, column: unknown): Promise<Record<string, number>> => {
        const rows = await tx
          .select({ key: column as never, n: sql<number>`count(*)::int` })
          .from(table as never)
          .groupBy(column as never) as unknown as { key: string | null; n: number }[];
        return Object.fromEntries(rows.map((r) => [r.key ?? 'none', r.n]));
      };
      const sum = (counts: Record<string, number>): number =>
        Object.values(counts).reduce((a, b) => a + b, 0);
      const count = (table: PgTable, cond: SQL | undefined): Promise<number> =>
        countRows(tx, table, cond);

      const [clientStatus, filingStatus, documentStatus, invoiceStatus, leadStatus] =
        await Promise.all([
          byStatus(clients, clients.status),
          byStatus(complianceItems, complianceItems.status),
          byStatus(documents, documents.status),
          byStatus(invoices, invoices.status),
          byStatus(leads, leads.status),
        ]);

      const [
        filingsOverdue, filingsDueSoon, documentsWaitingLong, invoicesOverdue, invoicesEscalated,
        leadsFollowupDue, queriesLast7d, awaitingApproval, errors24h, errors7d,
      ] = await Promise.all([
        count(complianceItems, and(
          eq(complianceItems.status, 'open'), lt(complianceItems.dueDate, today),
        )),
        count(complianceItems, and(
          eq(complianceItems.status, 'open'),
          gte(complianceItems.dueDate, today),
          lte(complianceItems.dueDate, soon),
        )),
        // A document requested a fortnight ago and still not in has run off the end of its
        // follow-up ladder (documentChase.ts): the automation has stopped chasing it, so if anyone
        // is going to get it, it is a person.
        count(documents, and(
          inArray(documents.status, ['pending', 'stalled']),
          lt(documents.requestedAt, sql`now() - interval '14 days'`),
        )),
        count(invoices, and(eq(invoices.status, 'unpaid'), lt(invoices.dueDate, today))),
        count(invoices, eq(invoices.escalated, true)),
        count(leads, and(
          inArray(leads.status, ['new', 'qualifying']),
          lte(leads.followupDate, today),
        )),
        count(messages, and(
          eq(messages.direction, 'inbound'),
          gte(messages.createdAt, sql`now() - interval '7 days'`),
        )),
        count(messages, eq(messages.status, 'draft')),
        count(errors, gte(errors.occurredAt, sql`now() - interval '24 hours'`)),
        count(errors, gte(errors.occurredAt, sql`now() - interval '7 days'`)),
      ]);

      /**
       * Money, grouped by currency and never added across them.
       *
       * A `sum()` over a mixed-currency column is a number with no unit, and a dashboard showing
       * "4,20,000 outstanding" when a fifth of it is in dollars is worse than showing nothing.
       * Almost every firm here has one currency and will see one row.
       */
      const outstanding = await tx.select({
        currency: invoices.currency,
        count: sql<number>`count(*)::int`,
        amount: sql<string>`coalesce(sum(${invoices.amount}), 0)::text`,
        overdueCount: sql<number>`(count(*) filter (where ${invoices.dueDate} < ${today}))::int`,
        overdueAmount: sql<string>`coalesce(sum(${invoices.amount}) filter (where ${invoices.dueDate} < ${today}), 0)::text`,
      }).from(invoices)
        .where(eq(invoices.status, 'unpaid'))
        .groupBy(invoices.currency)
        .orderBy(desc(sql`sum(${invoices.amount})`));

      const [lastError] = await tx.select({ occurredAt: errors.occurredAt, source: errors.source })
        .from(errors).orderBy(desc(errors.occurredAt)).limit(1);

      return {
        data: {
          firmName: firm?.firmName ?? null,
          timezone,
          today,
          clients: {
            total: sum(clientStatus),
            active: clientStatus['active'] ?? 0,
            inactive: clientStatus['inactive'] ?? 0,
          },
          compliance: {
            total: sum(filingStatus),
            open: filingStatus['open'] ?? 0,
            filed: filingStatus['filed'] ?? 0,
            waived: filingStatus['waived'] ?? 0,
            overdue: filingsOverdue,
            dueSoon: filingsDueSoon,
          },
          documents: {
            total: sum(documentStatus),
            pending: documentStatus['pending'] ?? 0,
            stalled: documentStatus['stalled'] ?? 0,
            received: documentStatus['received'] ?? 0,
            cancelled: documentStatus['cancelled'] ?? 0,
            waitingOverTwoWeeks: documentsWaitingLong,
          },
          invoices: {
            total: sum(invoiceStatus),
            unpaid: invoiceStatus['unpaid'] ?? 0,
            paid: invoiceStatus['paid'] ?? 0,
            writtenOff: invoiceStatus['written_off'] ?? 0,
            overdue: invoicesOverdue,
            escalated: invoicesEscalated,
            outstanding,
          },
          leads: {
            total: sum(leadStatus),
            new: leadStatus['new'] ?? 0,
            qualifying: leadStatus['qualifying'] ?? 0,
            converted: leadStatus['converted'] ?? 0,
            lost: leadStatus['lost'] ?? 0,
            coldClosed: leadStatus['cold_closed'] ?? 0,
            followupDue: leadsFollowupDue,
          },
          queries: { last7Days: queriesLast7d, awaitingApproval },
          errors: {
            last24Hours: errors24h,
            last7Days: errors7d,
            lastAt: lastError?.occurredAt ?? null,
            lastSource: lastError?.source ?? null,
          },
        },
      };
    });
  });

  /**
   * The clients a form needs to offer, for the four entities that hang off one.
   *
   * A `<select>` and not a free-text uuid: `(tenant_id, client_id)` is a composite foreign key, so
   * a mistyped id is a 422 from Postgres rather than a lost row — but "references a row that does
   * not exist in this tenant" is not something to make a person read when the list is right here.
   * Active clients first; an inactive one is still selectable, because a client the firm has closed
   * can still have a return to file for the year they were open.
   */
  app.get('/app/client-options', async (req) => {
    const rows = await withTenant(userOf(req).tenantId, (tx) => tx.select({
      id: clients.id,
      clientRef: clients.clientRef,
      name: clients.name,
      email: clients.email,
      status: clients.status,
    }).from(clients)
      .orderBy(
        asc(sql`case when ${clients.status} = 'active' then 0 else 1 end`),
        asc(clients.name),
      )
      .limit(2000));
    return { data: rows };
  });

  // ------------------------------------------------------------------- clients

  /**
   * Clients, with the work outstanding against each one.
   *
   * The three counts are correlated subqueries rather than a grouped join, because a client with no
   * filings must still appear — and three left joins with a GROUP BY multiply out against each
   * other, so a client with two filings and three invoices reports six of each. Bounded by the page
   * size: at most 3 × 25 index lookups.
   */
  app.get('/app/clients', async (req, reply) => {
    const parsed = listQuery.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, status, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const cond = where(
        status ? eq(clients.status, status) : undefined,
        search(q, [clients.name, clients.email, clients.clientRef, clients.phone]),
      );
      const rows = await tx.select({
        id: clients.id,
        clientRef: clients.clientRef,
        name: clients.name,
        email: clients.email,
        phone: clients.phone,
        status: clients.status,
        createdAt: clients.createdAt,
        openFilings: sql<number>`(select count(*) from compliance_items ci
          where ci.tenant_id = ${clients.tenantId} and ci.client_id = ${clients.id}
            and ci.status = 'open')::int`,
        pendingDocuments: sql<number>`(select count(*) from documents d
          where d.tenant_id = ${clients.tenantId} and d.client_id = ${clients.id}
            and d.status in ('pending', 'stalled'))::int`,
        unpaidInvoices: sql<number>`(select count(*) from invoices i
          where i.tenant_id = ${clients.tenantId} and i.client_id = ${clients.id}
            and i.status = 'unpaid')::int`,
      }).from(clients)
        .where(cond)
        .orderBy(asc(clients.name))
        .limit(limit).offset(offset);

      return { data: rows, total: await countRows(tx, clients, cond), limit, offset };
    });
  });

  /** One client, and everything the firm is doing for them. */
  app.get('/app/clients/:id', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const found = await withTenant(userOf(req).tenantId, async (tx) => {
      const row = await clientOf(tx, params.data.id);
      if (!row) return null;
      const [filings, docs, bills, activity, today] = await Promise.all([
        tx.select({
          id: complianceItems.id,
          filingType: complianceItems.filingType,
          period: complianceItems.period,
          dueDate: complianceItems.dueDate,
          status: complianceItems.status,
          reminderCount: complianceItems.reminderCount,
          filedAt: complianceItems.filedAt,
        }).from(complianceItems)
          .where(eq(complianceItems.clientId, row.id))
          .orderBy(asc(complianceItems.dueDate)).limit(50),
        tx.select({
          id: documents.id,
          name: documents.name,
          complianceType: documents.complianceType,
          status: documents.status,
          attempts: documents.attempts,
          requestedAt: documents.requestedAt,
          receivedAt: documents.receivedAt,
        }).from(documents)
          .where(eq(documents.clientId, row.id))
          .orderBy(desc(documents.requestedAt)).limit(50),
        tx.select({
          id: invoices.id,
          invoiceRef: invoices.invoiceRef,
          amount: invoices.amount,
          currency: invoices.currency,
          dueDate: invoices.dueDate,
          status: invoices.status,
          reminderCount: invoices.reminderCount,
          escalated: invoices.escalated,
          paidAt: invoices.paidAt,
        }).from(invoices)
          .where(eq(invoices.clientId, row.id))
          .orderBy(asc(invoices.dueDate)).limit(50),
        activityFor(tx, `client:${params.data.id}`),
        localToday(tx),
      ]);
      return { ...row, filings, documents: docs, invoices: bills, activity, today };
    });

    if (!found) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: found });
  });

  // ---------------------------------------------------------- compliance items

  /**
   * The compliance calendar. Soonest due first, and on this screen that order *is* the product —
   * Phase 0's sheet was in whatever order somebody typed the rows.
   *
   * `due=overdue` means `status = 'open'` **and** past due. A filed return whose due date was last
   * month is not overdue, it is done, and a calendar that says otherwise gets ignored within a week.
   */
  app.get('/app/compliance-items', async (req, reply) => {
    const parsed = listQuery.extend({
      due: z.enum(['overdue', 'week', 'month']).optional(),
    }).safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, status, clientId, due, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const today = await localToday(tx);
      const join = clientJoin(complianceItems.tenantId, complianceItems.clientId);

      const cond = where(
        status ? eq(complianceItems.status, status) : undefined,
        clientId ? eq(complianceItems.clientId, clientId) : undefined,
        due === 'overdue'
          ? and(eq(complianceItems.status, 'open'), lt(complianceItems.dueDate, today))
          : due
            ? and(
              eq(complianceItems.status, 'open'),
              gte(complianceItems.dueDate, today),
              lte(complianceItems.dueDate, addDaysToDate(today, due === 'week' ? 7 : 30)),
            )
            : undefined,
        search(q, [
          complianceItems.filingType, complianceItems.period, clients.name, clients.clientRef,
        ]),
      );

      const rows = await tx.select({
        id: complianceItems.id,
        clientId: complianceItems.clientId,
        clientName: clients.name,
        clientEmail: clients.email,
        filingType: complianceItems.filingType,
        period: complianceItems.period,
        dueDate: complianceItems.dueDate,
        status: complianceItems.status,
        reminderCount: complianceItems.reminderCount,
        lastReminderAt: complianceItems.lastReminderAt,
        filedAt: complianceItems.filedAt,
      }).from(complianceItems)
        .leftJoin(clients, join)
        .where(cond)
        .orderBy(asc(complianceItems.dueDate), asc(complianceItems.filingType))
        .limit(limit).offset(offset);

      // Counted over the same join, because `q` reaches the client's name through it.
      const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` })
        .from(complianceItems).leftJoin(clients, join).where(cond);

      return { data: rows, total: n, limit, offset, today };
    });
  });

  app.get('/app/compliance-items/:id', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const found = await withTenant(userOf(req).tenantId, async (tx) => {
      const [row] = await tx.select().from(complianceItems)
        .where(eq(complianceItems.id, params.data.id)).limit(1);
      if (!row) return null;
      return {
        ...row,
        client: await clientOf(tx, row.clientId),
        activity: await activityFor(tx, `compliance:${row.id}`),
        today: await localToday(tx),
      };
    });

    if (!found) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: found });
  });

  /** Mark a filing filed. Idempotent — see markComplianceFiled(). */
  app.post('/app/compliance-items/:id/filed', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const row = await withTenant(userOf(req).tenantId, (tx) =>
      markComplianceFiled(tx, params.data.id, new Date()));
    if (!row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: row });
  });

  // ----------------------------------------------------------------- documents

  /**
   * The documents tracker. Outstanding first, oldest request first inside that — the ordering is
   * `received_at IS NOT NULL`, not `asc(receivedAt)`, because Postgres sorts NULLs last on an
   * ascending sort and that would put every document already in hand at the top of a screen whose
   * entire purpose is the ones that are not.
   */
  app.get('/app/documents', async (req, reply) => {
    const parsed = listQuery.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, status, clientId, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const join = clientJoin(documents.tenantId, documents.clientId);
      const cond = where(
        // 'outstanding' covers the two statuses that both mean "not in yet": 'stalled' is the
        // follow-up ladder giving up, not a different kind of missing.
        status === 'outstanding'
          ? inArray(documents.status, ['pending', 'stalled'])
          : status ? eq(documents.status, status) : undefined,
        clientId ? eq(documents.clientId, clientId) : undefined,
        search(q, [documents.name, documents.complianceType, clients.name, clients.clientRef]),
      );

      const rows = await tx.select({
        id: documents.id,
        clientId: documents.clientId,
        clientName: clients.name,
        clientEmail: clients.email,
        name: documents.name,
        complianceType: documents.complianceType,
        status: documents.status,
        attempts: documents.attempts,
        requestedAt: documents.requestedAt,
        lastFollowupAt: documents.lastFollowupAt,
        receivedAt: documents.receivedAt,
      }).from(documents)
        .leftJoin(clients, join)
        .where(cond)
        .orderBy(sql`${documents.receivedAt} is not null`, asc(documents.requestedAt))
        .limit(limit).offset(offset);

      const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` })
        .from(documents).leftJoin(clients, join).where(cond);

      return { data: rows, total: n, limit, offset };
    });
  });

  app.get('/app/documents/:id', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const found = await withTenant(userOf(req).tenantId, async (tx) => {
      const [row] = await tx.select().from(documents)
        .where(eq(documents.id, params.data.id)).limit(1);
      if (!row) return null;
      return {
        ...row,
        client: await clientOf(tx, row.clientId),
        activity: await activityFor(tx, `document:${row.id}`),
      };
    });

    if (!found) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: found });
  });

  /** Tick the box. Phase 2's attachment detector will do this on its own; until then, a person. */
  app.post('/app/documents/:id/received', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const result = await withTenant(userOf(req).tenantId, (tx) =>
      markDocumentReceived(tx, params.data.id, new Date()));
    if (!result.row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: result.row, alreadyReceived: result.alreadyReceived });
  });

  /**
   * Ask the client for it. **This sends an email** — the one write on these screens that leaves the
   * building, and the dashboard says so on the button.
   *
   * It is also what makes a document row real: `requested_at` is where the follow-up ladder counts
   * from, so a document created here and never requested gets chased from its creation date without
   * the client ever having been asked for it.
   */
  app.post('/app/documents/:id/request', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const user = userOf(req);
    const outcome = await withTenant(user.tenantId, (tx) =>
      requestDocument(tx, user.tenantId, params.data.id, new Date(), { ai: aiCfg }));
    req.log.info(
      { userId: user.userId, documentId: params.data.id, code: outcome.code },
      'document requested from the dashboard',
    );
    return reply.code(outcome.code).send(outcome.payload);
  });

  // ------------------------------------------------------------------ invoices

  /** Unpaid first, soonest due first. Same NULL-ordering reasoning as the documents list. */
  app.get('/app/invoices', async (req, reply) => {
    const parsed = listQuery.extend({
      escalated: z.enum(['true', 'false']).optional(),
      due: z.enum(['overdue']).optional(),
    }).safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, status, clientId, escalated, due, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const today = await localToday(tx);
      const join = clientJoin(invoices.tenantId, invoices.clientId);
      const cond = where(
        status ? eq(invoices.status, status) : undefined,
        clientId ? eq(invoices.clientId, clientId) : undefined,
        escalated ? eq(invoices.escalated, escalated === 'true') : undefined,
        due === 'overdue'
          ? and(eq(invoices.status, 'unpaid'), lt(invoices.dueDate, today))
          : undefined,
        search(q, [invoices.invoiceRef, clients.name, clients.clientRef]),
      );

      const rows = await tx.select({
        id: invoices.id,
        clientId: invoices.clientId,
        clientName: clients.name,
        clientEmail: clients.email,
        invoiceRef: invoices.invoiceRef,
        amount: invoices.amount,
        currency: invoices.currency,
        dueDate: invoices.dueDate,
        status: invoices.status,
        reminderCount: invoices.reminderCount,
        lastReminderAt: invoices.lastReminderAt,
        escalated: invoices.escalated,
        paidAt: invoices.paidAt,
      }).from(invoices)
        .leftJoin(clients, join)
        .where(cond)
        .orderBy(sql`${invoices.paidAt} is not null`, asc(invoices.dueDate))
        .limit(limit).offset(offset);

      const [{ n } = { n: 0 }] = await tx.select({ n: sql<number>`count(*)::int` })
        .from(invoices).leftJoin(clients, join).where(cond);

      return { data: rows, total: n, limit, offset, today };
    });
  });

  app.get('/app/invoices/:id', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const found = await withTenant(userOf(req).tenantId, async (tx) => {
      const [row] = await tx.select().from(invoices)
        .where(eq(invoices.id, params.data.id)).limit(1);
      if (!row) return null;
      return {
        ...row,
        client: await clientOf(tx, row.clientId),
        activity: await activityFor(tx, `invoice:${row.id}`),
        today: await localToday(tx),
      };
    });

    if (!found) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: found });
  });

  /**
   * Record a payment. Sends the acknowledgement on the transition only — see markInvoicePaid().
   *
   * `notify: false` is offered because a payment recorded three weeks late, or one already thanked
   * for on the phone, should not produce a "we have received your payment" email that reads as if
   * the firm has only just noticed.
   */
  app.post('/app/invoices/:id/paid', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({ notify: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }
    const user = userOf(req);

    const outcome = await withTenant(user.tenantId, (tx) => markInvoicePaid(
      tx, user.tenantId, params.data.id, new Date(),
      { notify: body.data.notify !== false, ai: aiCfg },
    ));
    if (!outcome.row) return reply.code(404).send({ error: 'not found' });
    req.log.info(
      { userId: user.userId, invoiceId: params.data.id, thanked: outcome.thankYou !== null },
      'invoice marked paid from the dashboard',
    );
    return reply.send({ data: outcome.row, thankYou: outcome.thankYou });
  });

  // --------------------------------------------------------------------- leads

  app.get('/app/leads', async (req, reply) => {
    const parsed = listQuery.extend({
      source: z.enum(['email', 'website', 'manual']).optional(),
      urgency: z.enum(['low', 'medium', 'high', 'unclear']).optional(),
    }).safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, status, source, urgency, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const cond = where(
        // 'open' is the pair that are still worth a partner's time. The other three are outcomes.
        status === 'open'
          ? inArray(leads.status, ['new', 'qualifying'])
          : status ? eq(leads.status, status) : undefined,
        source ? eq(leads.source, source) : undefined,
        urgency ? eq(leads.urgency, urgency) : undefined,
        search(q, [
          leads.name, leads.email, leads.phone, leads.requirement, leads.businessType, leads.notes,
        ]),
      );
      const rows = await tx.select({
        id: leads.id,
        sourceRef: leads.sourceRef,
        name: leads.name,
        email: leads.email,
        phone: leads.phone,
        source: leads.source,
        requirement: leads.requirement,
        businessType: leads.businessType,
        urgency: leads.urgency,
        score: leads.score,
        status: leads.status,
        followupDate: leads.followupDate,
        attempts: leads.attempts,
        createdAt: leads.createdAt,
      }).from(leads)
        .where(cond)
        .orderBy(desc(leads.createdAt))
        .limit(limit).offset(offset);

      return {
        data: rows,
        total: await countRows(tx, leads, cond),
        limit,
        offset,
        today: await localToday(tx),
      };
    });
  });

  app.get('/app/leads/:id', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const found = await withTenant(userOf(req).tenantId, async (tx) => {
      const [row] = await tx.select().from(leads).where(eq(leads.id, params.data.id)).limit(1);
      if (!row) return null;
      return { ...row, activity: await activityFor(tx, `lead:${row.id}`) };
    });

    if (!found) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: found });
  });

  /** Write to a lead who did not arrive by email. **Sends an email**, once per lead — openLead(). */
  app.post('/app/leads/:id/opener', async (req, reply) => {
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const user = userOf(req);
    const outcome = await withTenant(user.tenantId, (tx) =>
      openLead(tx, user.tenantId, params.data.id, { ai: aiCfg }));
    req.log.info(
      { userId: user.userId, leadId: params.data.id, code: outcome.code },
      'lead opener sent from the dashboard',
    );
    return reply.code(outcome.code).send(outcome.payload);
  });

  // ------------------------------------------------------------------- queries

  /**
   * Phase 0's Query_Log, rebuilt as what it always was: a conversation.
   *
   * The sheet had one row per question with the answer in the next column, which quietly asserted
   * that every question gets exactly one answer and that the answer exists at the moment the
   * question is logged. Neither is true. Here the question is an inbound `messages` row and the
   * answer is an outbound one in the same thread, so a question nobody has answered yet is visible
   * *as* unanswered — the state a firm most needs to see, and the one the spreadsheet could not
   * represent.
   *
   * The reply is a second query rather than three correlated subqueries, because "the latest
   * outbound message in this thread" is several columns of one row and a subquery per column would
   * re-do the same sort each time. Bounded at `limit * 8` outbound rows — for a page of 25
   * conversations that is 200, and a support thread with eight of our own messages in it has
   * stopped being a query and become an escalation.
   */
  app.get('/app/queries', async (req, reply) => {
    const parsed = listQuery.extend({
      answered: z.enum(['yes', 'no']).optional(),
    }).safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, answered, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const cond = where(
        eq(messages.direction, 'inbound'),
        search(q, [messages.contact, messages.subject, messages.body]),
      );
      const rows = await tx.select({
        id: messages.id,
        contact: messages.contact,
        subject: messages.subject,
        body: messages.body,
        threadId: messages.threadId,
        entityRef: messages.entityRef,
        attachments: messages.attachments,
        createdAt: messages.createdAt,
      }).from(messages)
        .where(cond)
        .orderBy(desc(messages.createdAt))
        .limit(limit).offset(offset);

      const threadIds = [...new Set(rows.map((r) => r.threadId).filter((t): t is string => !!t))];
      const replies = threadIds.length === 0 ? [] : await tx.select({
        id: messages.id,
        threadId: messages.threadId,
        body: messages.body,
        status: messages.status,
        draftKind: messages.draftKind,
        draftStatus: messages.draftStatus,
        aiModel: messages.aiModel,
        sentAt: messages.sentAt,
        createdAt: messages.createdAt,
      }).from(messages)
        .where(and(eq(messages.direction, 'outbound'), inArray(messages.threadId, threadIds)))
        .orderBy(desc(messages.createdAt))
        .limit(limit * 8);

      // First wins: `replies` is newest-first, so the first row for a thread is its latest reply.
      const latest = new Map<string, (typeof replies)[number]>();
      for (const r of replies) if (r.threadId && !latest.has(r.threadId)) latest.set(r.threadId, r);

      const withReplies = rows.map((row) => ({
        ...row,
        reply: row.threadId ? latest.get(row.threadId) ?? null : null,
      }));

      return {
        data: answered
          ? withReplies.filter((r) => (answered === 'yes' ? r.reply !== null : r.reply === null))
          : withReplies,
        total: await countRows(tx, messages, cond),
        limit,
        offset,
        // Reported, because the answered/unanswered filter runs over the page rather than in the
        // query — see the note above about the reply being a second read. A screen that showed
        // "3 of 300" after filtering nine of twelve away would be lying about both numbers.
        filteredInPage: answered !== undefined,
      };
    });
  });

  // -------------------------------------------------------------------- errors

  /**
   * The error log. Read-only, and not by this file's choice: `ca_app` holds SELECT and INSERT on
   * `errors` and nothing else (0002). What a firm can do about a row here is fix the cause.
   *
   * Only this firm's rows are visible. A platform-level failure is stored with `tenant_id IS NULL`
   * and the policy compares `tenant_id = app_current_tenant()`, which is never true of NULL — so
   * our own infrastructure's errors do not appear on a customer's screen.
   */
  app.get('/app/errors', async (req, reply) => {
    const parsed = listQuery.extend({
      source: z.string().trim().max(80).optional(),
      since: z.enum(['24h', '7d', '30d']).optional(),
    }).safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsed.error.issues });
    }
    const { q, source, since, limit, offset } = parsed.data;

    return withTenant(userOf(req).tenantId, async (tx) => {
      const window = since === '24h' ? sql`now() - interval '24 hours'`
        : since === '7d' ? sql`now() - interval '7 days'`
          : since === '30d' ? sql`now() - interval '30 days'`
            : null;
      const cond = where(
        source ? eq(errors.source, source) : undefined,
        window ? gte(errors.occurredAt, window) : undefined,
        search(q, [errors.message, errors.source]),
      );
      const rows = await tx.select({
        id: errors.id,
        source: errors.source,
        message: errors.message,
        payload: errors.payload,
        occurredAt: errors.occurredAt,
      }).from(errors)
        .where(cond)
        .orderBy(desc(errors.occurredAt))
        .limit(limit).offset(offset);

      // What has actually failed, so the filter is a list of real sources rather than a free-text
      // box that only helps someone who already knows the answer.
      const sources = await tx.select({
        source: errors.source,
        count: sql<number>`count(*)::int`,
      }).from(errors)
        .groupBy(errors.source)
        .orderBy(desc(sql`count(*)`))
        .limit(30);

      return { data: rows, total: await countRows(tx, errors, cond), limit, offset, sources };
    });
  });
}
