/**
 * One slot, for one tenant: scan, decide, claim, queue.
 *
 * ---------------------------------------------------------------------------
 * The plan's rule is "claim the `job_runs` row **before** dispatching, never after", and the
 * reason is the failure it prevents: send first and record second, and a crash in between means
 * the client gets the same reminder again tomorrow.
 *
 * Phase 2 makes it possible to do better than the rule asks. Dispatching here does not mean
 * talking to Gmail — it means writing a row to the outbound queue, which `npm run email` drains
 * separately. Both the claim and the dispatch are therefore database writes, and they go in
 * **one transaction** along with the counter update. So the window the rule is guarding against
 * does not exist at all:
 *
 *   * killed before the commit → the claim, the queued message and the counter all roll back
 *     together, and the next pass finds the entity exactly as it was. Nothing lost.
 *   * killed after the commit → the claim is there, so no second claim is possible today.
 *     Nothing duplicated.
 *
 * There is no third case. That is the whole of the "kill it mid-run" exit criterion, and it is
 * worth understanding that the property comes from the queue rather than from cleverness here:
 * the moment an SMTP dialogue is on this path, atomicity is gone and the best available answer
 * becomes "claim first and accept that a crash loses one reminder".
 *
 * The other structural decision: one transaction **per entity**, not per slot. A tenant with
 * four hundred open compliance items should not have one unparseable row roll back the other
 * three hundred and ninety-nine, and a slot-wide transaction would also hold a connection open
 * for the whole scan.
 * ---------------------------------------------------------------------------
 */
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import {
  clients, complianceItems, documents, invoices, jobRuns, leads,
} from '../db/schema.ts';
import {
  COMPLIANCE_ESCALATION_STAGE, decideComplianceEscalation, decideComplianceReminder,
} from '../domain/compliance.ts';
import { decideDocumentChase } from '../domain/documentChase.ts';
import {
  INVOICE_ESCALATION_STAGE, decideInvoiceEscalation, decideInvoiceReminder,
} from '../domain/invoiceReminder.ts';
import { decideLeadFollowup, nextLeadState } from '../domain/leadFollowup.ts';
import { claimJobRun, settleJobRun } from '../domain/jobRuns.ts';
import { enqueue, type TxRunner } from '../email/send.ts';
import type { Slot, SlotName } from './slots.ts';
import {
  complianceReminderDraft, documentFollowupDraft, invoiceReminderDraft, leadFollowupDraft,
  partnerComplianceOverdueDraft, partnerDocumentEscalationDraft, partnerDocumentStalledDraft,
  partnerInvoiceEscalationDraft, type Draft,
} from './templates.ts';

/**
 * How many rows one slot will look at for one tenant.
 *
 * A bound is necessary — an importer mistake or a firm with a decade of history should not turn
 * one morning's scan into an unbounded read — but a silent bound would be worse than none: it
 * would look exactly like "everything was considered" while quietly ignoring the tail. So the
 * scans fetch one row more than this, report `truncated`, and the CLI prints it.
 *
 * The ordering is what makes the bound safe rather than arbitrary: every scan is ordered
 * most-urgent-first, so the rows that fall off the end are the least urgent ones.
 */
export const SCAN_LIMIT = 2000;

/** `job_runs.kind` for the slot bookkeeping itself, as opposed to the reminders it sends. */
export const SCHEDULE_KIND = 'schedule';

/** `job_runs.entity_ref` for a slot row. The tenant *is* the entity for a daily slot. */
const SCHEDULE_ENTITY_REF = 'daily';

const NO_STAGES: ReadonlySet<string> = new Set();

export type TenantContext = {
  id: string;
  firmName: string;
  partnerEmail: string;
  /** The tenant's own date, 'YYYY-MM-DD'. From nowInTimezone(), never from the server clock. */
  today: string;
  /**
   * How long a client message is held for the drafting pass, or absent when this firm has no
   * model configured — which is the default here on purpose. A scheduler that enrolled rows in
   * the AI pipeline without being told the firm has an AI would hold every reminder back for a
   * pass that will never run. Computed once per tenant by draftHoldForTenant().
   */
  draftHoldMs?: number | null;
};

export type RunOptions = {
  /** Injected so a whole pass is judged against one instant, and so tests are deterministic. */
  now?: Date;
  /** Decide and report, write nothing. What a human runs to answer "why no reminder?". */
  dryRun?: boolean;
  /** Per-line detail, used by --dry-run. */
  log?: (line: string) => void;
  limit?: number;
};

export type SlotReport = {
  slot: SlotName;
  /**
   * `ran` — this pass owned the slot. `resumed` — an earlier pass claimed it and did not
   * finish, so this one carried on. `already_done` — a previous pass completed it today.
   * `dry_run` — nothing was claimed or written.
   */
  status: 'ran' | 'resumed' | 'already_done' | 'dry_run';
  /** Rows the scan looked at. */
  considered: number;
  /** Client messages put on the outbound queue. */
  queued: number;
  /** Partner escalations queued, on top of `queued`. */
  escalated: number;
  /**
   * Decided to send, and the queue refused: the per-contact hourly limit, a role address, a
   * suspended tenant. Not lost — no `job_runs` row is settled as sent, so the next day's pass
   * reconsiders it.
   */
  refused: number;
  /** Another pass had already claimed this entity and stage today. */
  raced: number;
  /** Documents stalled and leads cold-closed: the termination rules firing. */
  closed: number;
  /** Nothing due. */
  quiet: number;
  /** Rows that threw. Their transaction rolled back, so they are retried on the next pass. */
  failed: number;
  truncated: boolean;
};

const emptyReport = (slot: SlotName): SlotReport => ({
  slot,
  status: 'ran',
  considered: 0,
  queued: 0,
  escalated: 0,
  refused: 0,
  raced: 0,
  closed: 0,
  quiet: 0,
  failed: 0,
  truncated: false,
});

export const reportLine = (r: SlotReport): string =>
  `${r.status}: considered ${r.considered}, queued ${r.queued} (+${r.escalated} to partner), `
  + `refused ${r.refused}, raced ${r.raced}, closed ${r.closed}, quiet ${r.quiet}, `
  + `failed ${r.failed}${r.truncated ? `, TRUNCATED at ${SCAN_LIMIT}` : ''}`;

// ------------------------------------------------------------------ dispatching one entity

/**
 * One entity's worth of work: what to claim, what to queue, what to change.
 *
 * `client` is null for a stage that only tells the partner — a stalled document — and `apply`
 * is the row update, which runs in the same transaction as the claim and the queue insert.
 */
type Dispatch = {
  kind: string;
  entityRef: string;
  stage: string;
  client: { contact: string; draft: Draft } | null;
  partner: Draft | null;
  /** Why nothing was mailed, for `job_runs.detail`, when this is a state change only. */
  note?: string;
  apply?: (tx: Tx) => Promise<void>;
};

type Outcome = 'queued' | 'refused' | 'raced' | 'state_only';

async function dispatch(
  runTx: TxRunner, tenant: TenantContext, d: Dispatch,
): Promise<{ outcome: Outcome; detail: string }> {
  return runTx(async (tx) => {
    // First write of the transaction, and the one that decides whether there is a transaction
    // worth continuing. UNIQUE (tenant_id, kind, entity_ref, stage, run_date) means exactly one
    // caller can get past this line for this entity, stage and tenant-local day.
    const claim = await claimJobRun(tx, {
      tenantId: tenant.id,
      kind: d.kind,
      entityRef: d.entityRef,
      stage: d.stage,
      runDate: tenant.today,
    });
    if (!claim.claimed) return { outcome: 'raced' as Outcome, detail: 'already claimed today' };

    const notes: string[] = [];
    let queuedClient = false;
    let queuedPartner = false;

    if (d.client) {
      const result = await enqueue(tx, tenant.id, {
        contact: d.client.contact,
        subject: d.client.draft.subject,
        body: d.client.draft.body,
        // Threading: every reminder about this entity joins the conversation the first one
        // started, which is what makes attempt three read as a follow-up rather than as a fourth
        // unrelated email. `enqueue` resolves the anchor from this ref alone.
        entityRef: d.entityRef,
        // The facts this wording was built from, carried to the drafting pass rather than
        // re-derived there: the prompt and the fallback in the row are then provably the same
        // set of facts, and cannot come to disagree about a due date. Absent on partner mail.
        ...(d.client.draft.ai === undefined ? {} : { ai: d.client.draft.ai }),
        ...(tenant.draftHoldMs === undefined ? {} : { draftHoldMs: tenant.draftHoldMs }),
      });
      queuedClient = result.queued;
      if (!result.queued) notes.push(`client: ${result.reason}`);
    }

    if (d.partner) {
      const result = await enqueue(tx, tenant.id, {
        contact: tenant.partnerEmail,
        subject: d.partner.subject,
        body: d.partner.body,
        // No entityRef, deliberately. Threading is resolved from entity_ref alone, so sharing
        // the client's ref here would splice the partner's escalation into the client's thread —
        // and then the client's *next* reminder would inherit the partner's subject line and be
        // sent as a reply to a message they have never seen.
        //
        // bypassRateLimit for the reason the flag exists: the partner of a firm with fifty
        // clients can legitimately receive several escalations in an hour, about different
        // people, and the per-contact limit is not protecting them from that.
        bypassRateLimit: true,
      });
      queuedPartner = result.queued;
      if (!result.queued) notes.push(`partner: ${result.reason}`);
    }

    // The counter moves only if the reminder was actually queued. Bumping `attempts` on a
    // message the rate limiter refused would spend one of the client's four chances on an email
    // that was never written — and, for a document, bring the stall forward by a day.
    const applies = d.client === null || queuedClient;
    if (applies && d.apply) await d.apply(tx);

    const queued = queuedClient || queuedPartner;
    const detail = notes.length > 0 ? notes.join('; ') : (d.note ?? '');
    await settleJobRun(
      tx, tenant.id, claim.id, queued ? 'sent' : 'skipped', detail === '' ? undefined : detail,
    );

    if (queued) return { outcome: 'queued' as Outcome, detail };
    // Nothing to queue in the first place — a lead closing, say — as opposed to something that
    // was meant to be queued and was refused. Only the second is worth anyone's attention.
    if (d.client === null && d.partner === null) {
      return { outcome: 'state_only' as Outcome, detail };
    }
    return { outcome: 'refused' as Outcome, detail };
  });
}

/**
 * Runs one entity's dispatch and folds the result into the report.
 *
 * The try/catch is per entity and it is the difference between "one client's compliance item has
 * a corrupt due date" and "this firm got no reminders this morning".
 */
async function dispatchInto(
  runTx: TxRunner,
  tenant: TenantContext,
  report: SlotReport,
  d: Dispatch,
  opts: RunOptions,
): Promise<void> {
  const label = `${d.entityRef} ${d.stage}`;
  if (opts.dryRun) {
    if (d.client) report.queued++;
    if (d.partner) report.escalated++;
    opts.log?.(`    would queue  ${label}`
      + (d.client ? ` -> ${d.client.contact}: ${d.client.draft.subject}` : ' (partner only)'));
    return;
  }

  try {
    const { outcome, detail } = await dispatch(runTx, tenant, d);
    if (outcome === 'queued') {
      if (d.client) report.queued++;
      if (d.partner) report.escalated++;
    } else if (outcome === 'refused') {
      report.refused++;
      opts.log?.(`    refused      ${label}: ${detail}`);
    } else if (outcome === 'raced') {
      report.raced++;
    }
    if (outcome === 'state_only') opts.log?.(`    state only   ${label}: ${detail}`);
  } catch (err) {
    report.failed++;
    opts.log?.(`    FAILED       ${label}: ${(err as Error).message}`);
  }
}

/**
 * Which stages each of these entities has already been sent.
 *
 * Read from `job_runs`, which is the only durable record of what left the building, and filtered
 * to `status = 'sent'` on purpose: a stage the queue refused settles as `skipped`, is therefore
 * absent here, and is reconsidered tomorrow rather than lost.
 */
async function sentStages(
  tx: Tx, tenantId: string, kind: string, refs: string[],
): Promise<Map<string, Set<string>>> {
  const byRef = new Map<string, Set<string>>();
  if (refs.length === 0) return byRef;

  const rows = await tx
    .select({ entityRef: jobRuns.entityRef, stage: jobRuns.stage })
    .from(jobRuns)
    .where(and(
      eq(jobRuns.tenantId, tenantId),
      eq(jobRuns.kind, kind),
      inArray(jobRuns.entityRef, refs),
      eq(jobRuns.status, 'sent'),
    ));

  for (const row of rows) {
    const set = byRef.get(row.entityRef) ?? new Set<string>();
    set.add(row.stage);
    byRef.set(row.entityRef, set);
  }
  return byRef;
}

/** Fetch one more row than the limit, so truncation is a fact rather than a guess. */
const takeLimit = (opts: RunOptions): number => (opts.limit ?? SCAN_LIMIT) + 1;

function trim<T>(rows: T[], opts: RunOptions, report: SlotReport): T[] {
  const limit = opts.limit ?? SCAN_LIMIT;
  report.truncated = rows.length > limit;
  const kept = report.truncated ? rows.slice(0, limit) : rows;
  report.considered = kept.length;
  return kept;
}

// ------------------------------------------------------------------ the four slots

async function runCompliance(
  runTx: TxRunner, tenant: TenantContext, slot: Slot, opts: RunOptions,
): Promise<SlotReport> {
  const report = emptyReport('compliance');
  const now = opts.now ?? new Date();

  const rows = await runTx((tx) => tx
    .select({
      id: complianceItems.id,
      filingType: complianceItems.filingType,
      period: complianceItems.period,
      dueDate: complianceItems.dueDate,
      status: complianceItems.status,
      reminderCount: complianceItems.reminderCount,
      clientName: clients.name,
      email: clients.email,
    })
    .from(complianceItems)
    // The tenant_id is in the join as well as the where. RLS already fences both tables, and the
    // composite foreign key already makes a cross-tenant client impossible; this is the third
    // layer and it costs nothing.
    .innerJoin(clients, and(
      eq(clients.id, complianceItems.clientId),
      eq(clients.tenantId, complianceItems.tenantId),
    ))
    .where(and(
      eq(complianceItems.tenantId, tenant.id),
      eq(complianceItems.status, 'open'),
      // An inactive client is one the firm has stopped acting for. Their filings stay on the
      // books — the firm may still need the history — but nothing is emailed to them.
      eq(clients.status, 'active'),
    ))
    .orderBy(asc(complianceItems.dueDate))
    .limit(takeLimit(opts)));

  const items = trim(rows, opts, report);
  const refs = items.map((r) => `compliance:${r.id}`);
  const sent = await runTx((tx) => sentStages(tx, tenant.id, slot.kind, refs));

  for (const item of items) {
    const entityRef = `compliance:${item.id}`;
    const state = { status: item.status, dueDate: item.dueDate };
    const alreadySent = sent.get(entityRef) ?? NO_STAGES;
    const decision = decideComplianceReminder(state, tenant.today, alreadySent);

    if (decision.action === 'send') {
      await dispatchInto(runTx, tenant, report, {
        kind: slot.kind,
        entityRef,
        stage: decision.stage,
        client: {
          contact: item.email,
          draft: complianceReminderDraft({
            firmName: tenant.firmName,
            clientName: item.clientName,
            filingType: item.filingType,
            period: item.period,
            dueDate: item.dueDate,
            stage: decision.stage,
            daysOverdue: decision.daysOverdue,
          }),
        },
        partner: null,
        apply: async (tx) => {
          await tx.update(complianceItems)
            .set({ reminderCount: sql`${complianceItems.reminderCount} + 1`, lastReminderAt: now })
            .where(and(eq(complianceItems.tenantId, tenant.id), eq(complianceItems.id, item.id)));
        },
      }, opts);
    }

    // Evaluated whether or not a client reminder went out, and claimed under its own stage. The
    // day the partner first needs to know — day 4 — is a day the ladder has nothing to say.
    const escalation = decideComplianceEscalation(state, tenant.today, alreadySent);
    if (escalation.escalate) {
      await dispatchInto(runTx, tenant, report, {
        kind: slot.kind,
        entityRef,
        stage: COMPLIANCE_ESCALATION_STAGE,
        client: null,
        partner: partnerComplianceOverdueDraft({
          clientName: item.clientName,
          filingType: item.filingType,
          period: item.period,
          dueDate: item.dueDate,
          daysOverdue: escalation.daysOverdue,
        }),
      }, opts);
    }

    if (decision.action === 'none' && !escalation.escalate) {
      report.quiet++;
      opts.log?.(`    quiet        ${entityRef}: ${decision.reason}`);
    }
  }

  return report;
}

async function runDocuments(
  runTx: TxRunner, tenant: TenantContext, slot: Slot, opts: RunOptions,
): Promise<SlotReport> {
  const report = emptyReport('documents');
  const now = opts.now ?? new Date();

  const rows = await runTx((tx) => tx
    .select({
      id: documents.id,
      name: documents.name,
      complianceType: documents.complianceType,
      status: documents.status,
      attempts: documents.attempts,
      requestedAt: documents.requestedAt,
      lastFollowupAt: documents.lastFollowupAt,
      clientName: clients.name,
      email: clients.email,
    })
    .from(documents)
    .innerJoin(clients, and(
      eq(clients.id, documents.clientId),
      eq(clients.tenantId, documents.tenantId),
    ))
    .where(and(
      eq(documents.tenantId, tenant.id),
      eq(documents.status, 'pending'),
      eq(clients.status, 'active'),
    ))
    // Oldest request first: if the scan is ever truncated, the documents that have been waiting
    // longest are the ones that get chased.
    .orderBy(asc(documents.requestedAt))
    .limit(takeLimit(opts)));

  const docs = trim(rows, opts, report);

  for (const doc of docs) {
    const entityRef = `document:${doc.id}`;
    // decideDocumentChase, imported and not re-derived — the cap, the interval and the
    // escalation attempt have exactly one definition, shared with the importer. Two copies is
    // how a firm ends up being told "we try four times" while documents try five.
    const decision = decideDocumentChase({
      status: doc.status,
      attempts: doc.attempts,
      lastFollowupAt: doc.lastFollowupAt,
      requestedAt: doc.requestedAt,
    }, now);

    if (decision.action === 'none' || decision.action === 'wait') {
      report.quiet++;
      opts.log?.(`    quiet        ${entityRef}: `
        + (decision.action === 'wait' ? `${decision.daysToWait} day(s) to wait` : decision.reason));
      continue;
    }

    if (decision.action === 'stall') {
      // The termination rule Phase 0 did not have. No more mail to the client, ever, for this
      // document; the partner is told once and it becomes a phone call.
      await dispatchInto(runTx, tenant, report, {
        kind: slot.kind,
        entityRef,
        stage: 'stalled',
        client: null,
        partner: partnerDocumentStalledDraft({
          clientName: doc.clientName,
          documentName: doc.name,
          complianceType: doc.complianceType,
          attempts: decision.attempts,
        }),
        note: `chase stopped after ${decision.attempts} attempts`,
        apply: async (tx) => {
          await tx.update(documents)
            .set({ status: 'stalled' })
            .where(and(eq(documents.tenantId, tenant.id), eq(documents.id, doc.id)));
        },
      }, opts);
      report.closed++;
      continue;
    }

    await dispatchInto(runTx, tenant, report, {
      kind: slot.kind,
      entityRef,
      stage: `followup_${decision.attempt}`,
      client: {
        contact: doc.email,
        draft: documentFollowupDraft({
          firmName: tenant.firmName,
          clientName: doc.clientName,
          documentName: doc.name,
          complianceType: doc.complianceType,
          attempt: decision.attempt,
        }),
      },
      partner: decision.escalate
        ? partnerDocumentEscalationDraft({
          clientName: doc.clientName,
          documentName: doc.name,
          complianceType: doc.complianceType,
          attempt: decision.attempt,
        })
        : null,
      apply: async (tx) => {
        await tx.update(documents)
          .set({ attempts: decision.attempt, lastFollowupAt: now })
          .where(and(eq(documents.tenantId, tenant.id), eq(documents.id, doc.id)));
      },
    }, opts);
  }

  return report;
}

async function runLeads(
  runTx: TxRunner, tenant: TenantContext, slot: Slot, opts: RunOptions,
): Promise<SlotReport> {
  const report = emptyReport('leads');

  const rows = await runTx((tx) => tx
    .select({
      id: leads.id,
      name: leads.name,
      email: leads.email,
      requirement: leads.requirement,
      status: leads.status,
      followupDate: leads.followupDate,
      attempts: leads.attempts,
    })
    .from(leads)
    .where(and(
      eq(leads.tenantId, tenant.id),
      // Exactly the predicate of leads_followup_idx, so this uses the partial index. The closed
      // statuses are the complement of these two.
      inArray(leads.status, ['new', 'qualifying']),
      isNotNull(leads.followupDate),
      lte(leads.followupDate, tenant.today),
    ))
    .orderBy(asc(leads.followupDate))
    .limit(takeLimit(opts)));

  const rowsKept = trim(rows, opts, report);

  for (const lead of rowsKept) {
    const entityRef = `lead:${lead.id}`;
    const decision = decideLeadFollowup({
      status: lead.status,
      followupDate: lead.followupDate,
      attempts: lead.attempts,
    }, tenant.today);

    if (decision.action === 'none' || decision.action === 'wait') {
      report.quiet++;
      continue;
    }

    if (decision.action === 'close') {
      // Nobody is emailed. Phase 0 closed a lead at the cap silently and that is right: an
      // enquiry that has not answered four messages is not a lead any more, and telling the
      // partner about each one would be noise rather than information.
      await dispatchInto(runTx, tenant, report, {
        kind: slot.kind,
        entityRef,
        stage: 'closed',
        client: null,
        partner: null,
        note: `cold-closed after ${decision.attempts} attempts`,
        apply: async (tx) => {
          await tx.update(leads)
            .set({ status: 'cold_closed', followupDate: null })
            .where(and(eq(leads.tenantId, tenant.id), eq(leads.id, lead.id)));
        },
      }, opts);
      report.closed++;
      continue;
    }

    const next = nextLeadState(
      { status: lead.status, followupDate: lead.followupDate, attempts: lead.attempts },
      tenant.today,
    );

    await dispatchInto(runTx, tenant, report, {
      kind: slot.kind,
      entityRef,
      stage: `followup_${decision.attempt}`,
      client: {
        contact: lead.email,
        draft: leadFollowupDraft({
          firmName: tenant.firmName,
          leadName: lead.name,
          requirement: lead.requirement,
          attempt: decision.attempt,
        }),
      },
      partner: null,
      apply: async (tx) => {
        await tx.update(leads)
          .set({
            attempts: next.attempts,
            status: next.status,
            followupDate: next.followupDate,
          })
          .where(and(eq(leads.tenantId, tenant.id), eq(leads.id, lead.id)));
      },
    }, opts);

    // The fourth follow-up is also the last: it goes out and the lead closes behind it.
    if (decision.closesAfter) report.closed++;
  }

  return report;
}

async function runInvoices(
  runTx: TxRunner, tenant: TenantContext, slot: Slot, opts: RunOptions,
): Promise<SlotReport> {
  const report = emptyReport('invoices');
  const now = opts.now ?? new Date();

  const rows = await runTx((tx) => tx
    .select({
      id: invoices.id,
      invoiceRef: invoices.invoiceRef,
      amount: invoices.amount,
      currency: invoices.currency,
      dueDate: invoices.dueDate,
      status: invoices.status,
      escalated: invoices.escalated,
      clientName: clients.name,
      email: clients.email,
    })
    .from(invoices)
    .innerJoin(clients, and(
      eq(clients.id, invoices.clientId),
      eq(clients.tenantId, invoices.tenantId),
    ))
    .where(and(
      eq(invoices.tenantId, tenant.id),
      eq(invoices.status, 'unpaid'),
      eq(clients.status, 'active'),
    ))
    .orderBy(asc(invoices.dueDate))
    .limit(takeLimit(opts)));

  const items = trim(rows, opts, report);
  const refs = items.map((r) => `invoice:${r.id}`);
  const sent = await runTx((tx) => sentStages(tx, tenant.id, slot.kind, refs));

  for (const invoice of items) {
    const entityRef = `invoice:${invoice.id}`;
    const state = { status: invoice.status, dueDate: invoice.dueDate };
    const alreadySent = sent.get(entityRef) ?? NO_STAGES;
    const decision = decideInvoiceReminder(state, tenant.today, alreadySent);

    if (decision.action === 'send') {
      await dispatchInto(runTx, tenant, report, {
        kind: slot.kind,
        entityRef,
        stage: decision.stage,
        client: {
          contact: invoice.email,
          draft: invoiceReminderDraft({
            firmName: tenant.firmName,
            clientName: invoice.clientName,
            invoiceRef: invoice.invoiceRef,
            amount: invoice.amount,
            currency: invoice.currency,
            dueDate: invoice.dueDate,
            stage: decision.stage,
            daysOverdue: decision.daysOverdue,
          }),
        },
        partner: null,
        apply: async (tx) => {
          await tx.update(invoices)
            .set({ reminderCount: sql`${invoices.reminderCount} + 1`, lastReminderAt: now })
            .where(and(eq(invoices.tenantId, tenant.id), eq(invoices.id, invoice.id)));
        },
      }, opts);
    }

    const escalation = decideInvoiceEscalation(state, tenant.today, alreadySent);
    if (escalation.escalate) {
      await dispatchInto(runTx, tenant, report, {
        kind: slot.kind,
        entityRef,
        stage: INVOICE_ESCALATION_STAGE,
        client: null,
        partner: partnerInvoiceEscalationDraft({
          clientName: invoice.clientName,
          invoiceRef: invoice.invoiceRef,
          amount: invoice.amount,
          currency: invoice.currency,
          daysOverdue: escalation.daysOverdue,
        }),
        // The flag and the partner's email are written together, in this transaction. A dashboard
        // showing "escalated" that nobody has been told about is a lie the firm will act on.
        // Set, never cleared here: `POST /v1/invoices/:id/paid` clears it, because the only thing
        // that un-escalates an invoice is the money arriving.
        apply: async (tx) => {
          await tx.update(invoices)
            .set({ escalated: true })
            .where(and(eq(invoices.tenantId, tenant.id), eq(invoices.id, invoice.id)));
        },
      }, opts);
    }

    if (decision.action === 'none' && !escalation.escalate) {
      report.quiet++;
      opts.log?.(`    quiet        ${entityRef}: ${decision.reason}`);
    }
  }

  return report;
}

// ------------------------------------------------------------------ the slot itself

/**
 * Claims the slot for today, or reports what has already happened to it.
 *
 * This claim is *not* what prevents duplicate reminders — the per-entity claims are, and they
 * have to be, because a pass can die halfway through a scan. That is exactly what `resumed`
 * means: an earlier pass claimed the slot, committed some entities and then stopped, so this
 * pass runs the scan again and every entity it already did comes back `raced`. The alternative
 * reading — "the slot row exists, so we are done here" — is the one that loses the second half
 * of a firm's reminders on any morning the process is restarted.
 */
async function claimSlot(
  runTx: TxRunner, tenant: TenantContext, slot: Slot,
): Promise<{ state: 'ran' | 'resumed' | 'already_done'; id: string | null }> {
  return runTx(async (tx) => {
    const claim = await claimJobRun(tx, {
      tenantId: tenant.id,
      kind: SCHEDULE_KIND,
      entityRef: SCHEDULE_ENTITY_REF,
      stage: slot.name,
      runDate: tenant.today,
    });
    if (claim.claimed) return { state: 'ran' as const, id: claim.id };

    const [existing] = await tx
      .select({ id: jobRuns.id, status: jobRuns.status })
      .from(jobRuns)
      .where(and(
        eq(jobRuns.tenantId, tenant.id),
        eq(jobRuns.kind, SCHEDULE_KIND),
        eq(jobRuns.entityRef, SCHEDULE_ENTITY_REF),
        eq(jobRuns.stage, slot.name),
        eq(jobRuns.runDate, tenant.today),
      ));

    // 'claimed' — a pass that never finished. 'failed' — one that finished with entities it could
    // not do. Both are resumable, and both must be: the second is the case where a row's
    // transaction rolled back, so its reminder has not been sent and has not been recorded either.
    // Only a slot that ran to completion is done for the day.
    if (existing?.status === 'claimed' || existing?.status === 'failed') {
      return { state: 'resumed' as const, id: existing.id };
    }
    return { state: 'already_done' as const, id: existing?.id ?? null };
  });
}

const RUNNERS: Record<SlotName, (
  runTx: TxRunner, tenant: TenantContext, slot: Slot, opts: RunOptions,
) => Promise<SlotReport>> = {
  compliance: runCompliance,
  documents: runDocuments,
  leads: runLeads,
  invoices: runInvoices,
};

/**
 * One slot for one tenant, end to end.
 *
 * Returns without doing anything if a previous pass finished this slot today. Everything it does
 * do is idempotent regardless, so a caller that ignores that answer is wasteful rather than
 * wrong.
 */
export async function runSlot(
  runTx: TxRunner, tenant: TenantContext, slot: Slot, opts: RunOptions = {},
): Promise<SlotReport> {
  if (opts.dryRun) {
    const report = await RUNNERS[slot.name](runTx, tenant, slot, opts);
    report.status = 'dry_run';
    return report;
  }

  const claimed = await claimSlot(runTx, tenant, slot);
  if (claimed.state === 'already_done') {
    const report = emptyReport(slot.name);
    report.status = 'already_done';
    return report;
  }

  const report = await RUNNERS[slot.name](runTx, tenant, slot, opts);
  report.status = claimed.state;

  if (claimed.id !== null) {
    const id = claimed.id;
    // Settled last, and settled even when entities failed: the slot row records that the scan
    // ran to completion. A row left `claimed` is the signal to the next pass that it did not,
    // which is what makes the resume above possible.
    await runTx((tx) => settleJobRun(
      tx, tenant.id, id, report.failed > 0 ? 'failed' : 'sent', reportLine(report),
    ));
  }

  return report;
}
