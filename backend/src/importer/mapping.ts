/**
 * Phase 0 Google Sheet -> Phase 1 Postgres, as a pure function.
 *
 * No database, no I/O: CSV rows in, a validated plan and a list of problems out. That
 * makes the interesting part — the twelve or so judgement calls about malformed real
 * data — unit-testable without provisioning anything, which matters because this code
 * runs exactly once per customer and has to be right the first time.
 *
 * The Phase 0 artefacts it has to cope with, all of them real:
 *   * Dates were free text in a spreadsheet. '20/09/2026' never fired a reminder and
 *     will not import either; it is reported, loudly, with the row number.
 *   * Leads were matched on `phone`, blank for every email lead, so the same enquirer
 *     produced several rows. Postgres now has a partial unique index on the address, so
 *     duplicates must be resolved here rather than crashing the import.
 *   * `Documents_Tracker.status` was maintained by hand and rows marked Received often
 *     have no `received_date`, which the CHECK constraint will not accept.
 *   * The document chase had no termination rule, so `followup_count` can be well past the
 *     point where another email is worth sending. Those rows import as `stalled`.
 *   * There was no `period` column on the compliance calendar; it is derived from the
 *     due date's month, which is right for monthly filings and wrong for annual ones.
 *
 * Follow-up counters and timestamps are carried across on purpose. Importing a document
 * chase that is already at attempt 3 as attempt 0 with no last_followup_at would restart
 * the sequence and email the client again on day one of the migration.
 */
import { DOCUMENT_FOLLOWUP_CAP, stalledOnImport } from '../domain/documentChase.ts';
import type { Row } from './csv.ts';

export type Severity = 'error' | 'warning';

export type Problem = {
  tab: string;
  line: number;
  field?: string;
  value?: string;
  message: string;
  severity: Severity;
};

export type ClientRecord = {
  clientRef: string;
  name: string;
  email: string;
  phone: string | null;
};

export type ComplianceRecord = {
  clientRef: string;
  filingType: string;
  period: string;
  dueDate: string;
  status: 'open' | 'filed';
  reminderCount: number;
  lastReminderAt: string | null;
};

export type DocumentRecord = {
  clientRef: string;
  complianceType: string;
  name: string;
  status: 'pending' | 'received' | 'stalled';
  attempts: number;
  requestedAt: string | null;
  lastFollowupAt: string | null;
  receivedAt: string | null;
};

export type InvoiceRecord = {
  clientRef: string;
  invoiceRef: string;
  amount: string;
  currency: string;
  dueDate: string;
  status: 'unpaid' | 'paid';
  reminderCount: number;
  lastReminderAt: string | null;
  escalated: boolean;
  paidAt: string | null;
};

export type LeadRecord = {
  /** The firm's own lead_id. The importer's re-import key; see 0003_lead_source_ref.sql. */
  sourceRef: string | null;
  name: string | null;
  email: string;
  phone: string | null;
  source: 'email' | 'website' | 'manual';
  requirement: string | null;
  urgency: 'low' | 'medium' | 'high' | null;
  status: 'new' | 'qualifying' | 'converted' | 'lost' | 'cold_closed';
  followupDate: string | null;
  attempts: number;
  notes: string | null;
  createdAt: string | null;
};

export type MessageRecord = {
  direction: 'inbound' | 'outbound';
  contact: string;
  subject: string | null;
  body: string;
  /** 'archived' is a logged body with no send claim — see the Query_Log mapping. */
  status: 'received' | 'sent' | 'archived';
  sentAt: string | null;
  createdAt: string | null;
};

export type ErrorRecord = {
  source: string;
  message: string;
  payload: Record<string, string>;
  occurredAt: string | null;
};

export type ImportPlan = {
  clients: ClientRecord[];
  complianceItems: ComplianceRecord[];
  documents: DocumentRecord[];
  invoices: InvoiceRecord[];
  leads: LeadRecord[];
  messages: MessageRecord[];
  errors: ErrorRecord[];
  problems: Problem[];
};

export type SheetTab =
  | 'Clients' | 'Compliance_Calendar' | 'Documents_Tracker' | 'Leads' | 'Invoices'
  | 'Query_Log' | 'Error_Log';

export type Source = Partial<Record<SheetTab, { rows: Row[]; lines: number[] }>>;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

class Collector {
  readonly problems: Problem[] = [];
  #tab: SheetTab = 'Clients';
  #line = 0;

  at(tab: SheetTab, line: number): this {
    this.#tab = tab;
    this.#line = line;
    return this;
  }

  /** Source line currently being mapped, so a duplicate can point at its twin. */
  get line(): number {
    return this.#line;
  }

  add(severity: Severity, message: string, field?: string, value?: string): void {
    this.problems.push({
      tab: this.#tab,
      line: this.#line,
      message,
      severity,
      ...(field === undefined ? {} : { field }),
      ...(value === undefined ? {} : { value }),
    });
  }

  error(message: string, field?: string, value?: string): null {
    this.add('error', message, field, value);
    return null;
  }

  warn(message: string, field?: string, value?: string): void {
    this.add('warning', message, field, value);
  }
}

const text = (row: Row, key: string): string => (row[key] ?? '').trim();

const email = (c: Collector, row: Row, key: string, required: boolean): string | null => {
  const raw = text(row, key).toLowerCase();
  if (!raw) {
    return required ? c.error(`${key} is empty — this row can never be contacted`, key) : null;
  }
  if (!EMAIL_RE.test(raw)) return c.error(`${key} is not an email address`, key, raw);
  return raw;
};

/**
 * Strict 'YYYY-MM-DD'. Phase 0 documented this format and compared it as a string, so any
 * other spelling was already being silently ignored by the workflow; refusing it here is
 * the first time anyone finds out. Checks the day is real, so 2026-02-31 does not become
 * 2026-03-03 the way `new Date()` would have it.
 */
const date = (c: Collector, row: Row, key: string, required: boolean): string | null => {
  const raw = text(row, key);
  if (!raw) return required ? c.error(`${key} is empty`, key) : null;
  const m = DATE_RE.exec(raw);
  if (!m) {
    return c.error(
      `${key} is not YYYY-MM-DD, so Phase 0 was already ignoring this row`, key, raw,
    );
  }
  const [, y, mo, d] = m as unknown as [string, string, string, string];
  const asDate = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (asDate.getUTCMonth() !== Number(mo) - 1 || asDate.getUTCDate() !== Number(d)) {
    return c.error(`${key} is not a real date`, key, raw);
  }
  return raw;
};

/** A date column becoming a timestamptz. Midnight UTC; the day is what mattered. */
const dateAsTimestamp = (c: Collector, row: Row, key: string): string | null => {
  const value = date(c, row, key, false);
  return value ? `${value}T00:00:00.000Z` : null;
};

/** ISO timestamp or a bare date. Phase 0 wrote both into created_at/timestamp columns. */
const timestamp = (c: Collector, row: Row, key: string): string | null => {
  const raw = text(row, key);
  if (!raw) return null;
  if (DATE_RE.test(raw)) return `${raw}T00:00:00.000Z`;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    c.warn(`${key} is not a parseable timestamp; importing without it`, key, raw);
    return null;
  }
  return parsed.toISOString();
};

const count = (c: Collector, row: Row, key: string): number => {
  const raw = text(row, key);
  if (!raw) return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    c.warn(`${key} is not a whole number; importing as 0`, key, raw);
    return 0;
  }
  return n;
};

/** '₹ 12,500.00' and '12500' both occur. numeric(14,2) accepts neither. */
const money = (c: Collector, row: Row, key: string): string | null => {
  const raw = text(row, key);
  if (!raw) return c.error(`${key} is empty`, key);
  const cleaned = raw.replace(/[₹$,\s]/g, '');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(cleaned)) {
    return c.error(`${key} is not an amount`, key, raw);
  }
  return cleaned;
};

const truthy = (row: Row, key: string): boolean =>
  ['yes', 'true', 'y', '1'].includes(text(row, key).toLowerCase());

const each = (
  source: Source, tab: SheetTab, c: Collector, fn: (row: Row) => void,
): void => {
  const input = source[tab];
  if (!input) return;
  input.rows.forEach((row, i) => {
    c.at(tab, input.lines[i] ?? i + 2);
    fn(row);
  });
};

export function buildImportPlan(source: Source): ImportPlan {
  const c = new Collector();
  const plan: ImportPlan = {
    clients: [], complianceItems: [], documents: [], invoices: [], leads: [],
    messages: [], errors: [], problems: c.problems,
  };

  // ------------------------------------------------------------------ clients
  const clientLines = new Map<string, number>();
  each(source, 'Clients', c, (row) => {
    const clientRef = text(row, 'client_id');
    const name = text(row, 'name');
    const address = email(c, row, 'email', true);
    if (!clientRef) return void c.error('client_id is empty', 'client_id');
    if (!name) return void c.error('name is empty', 'name');
    if (!address) return;
    const previous = clientLines.get(clientRef);
    if (previous !== undefined) {
      return void c.error(
        `client_id duplicates the one on line ${previous}; it must be unique`,
        'client_id', clientRef,
      );
    }
    clientLines.set(clientRef, c.line);
    plan.clients.push({
      clientRef, name, email: address,
      phone: text(row, 'phone') || null,
    });
  });

  const knownClient = (ref: string): boolean => clientLines.has(ref);

  const requireClient = (row: Row): string | null => {
    const ref = text(row, 'client_id');
    if (!ref) return c.error('client_id is empty', 'client_id');
    if (!knownClient(ref)) {
      return c.error(
        'client_id does not appear in the Clients tab — add the client or fix the reference',
        'client_id', ref,
      );
    }
    return ref;
  };

  // -------------------------------------------------------- compliance items
  const periodKeys = new Map<string, number>();
  each(source, 'Compliance_Calendar', c, (row) => {
    const clientRef = requireClient(row);
    const filingType = text(row, 'compliance_type');
    const dueDate = date(c, row, 'due_date', true);
    if (!clientRef || !dueDate) return;
    if (!filingType) return void c.error('compliance_type is empty', 'compliance_type');

    // Phase 0 had no period column. The due date's month is the right answer for GST and
    // TDS; for an annual filing it is merely a unique-enough label, which is all the
    // constraint needs.
    const period = dueDate.slice(0, 7);
    const key = `${clientRef}|${filingType}|${period}`;
    const previous = periodKeys.get(key);
    if (previous !== undefined) {
      return void c.error(
        `a second ${filingType} for ${clientRef} in ${period} (first on line ${previous}); `
        + 'Postgres allows one per client per type per period — merge them or change a due date',
        'compliance_id', text(row, 'compliance_id'),
      );
    }
    periodKeys.set(key, c.line);

    const filed = text(row, 'status').toLowerCase() === 'filed';
    plan.complianceItems.push({
      clientRef, filingType, period, dueDate,
      status: filed ? 'filed' : 'open',
      reminderCount: count(c, row, 'reminder_count'),
      lastReminderAt: dateAsTimestamp(c, row, 'last_reminder_date'),
    });
  });

  // --------------------------------------------------------------- documents
  each(source, 'Documents_Tracker', c, (row) => {
    const clientRef = requireClient(row);
    const name = text(row, 'document_name');
    if (!clientRef) return;
    if (!name) return void c.error('document_name is empty', 'document_name');

    const rawStatus = text(row, 'status').toLowerCase();
    const received = rawStatus === 'received';
    const requestedAt = dateAsTimestamp(c, row, 'requested_date');
    let receivedAt = dateAsTimestamp(c, row, 'received_date');

    if (received && !receivedAt) {
      // The paired CHECK constraint will not accept received with no timestamp. Falling
      // back to the request date keeps the row importable and keeps it out of the chase
      // queue, which is what the firm meant when they typed Received.
      receivedAt = requestedAt;
      c.warn(
        'marked Received with no received_date; using requested_date so it is not chased again',
        'received_date',
      );
      if (!receivedAt) {
        return void c.error(
          'marked Received but has neither received_date nor requested_date', 'received_date',
        );
      }
    }
    if (!received && rawStatus && rawStatus !== 'pending') {
      c.warn(`status ${JSON.stringify(rawStatus)} is not Pending or Received; importing as pending`,
        'status', rawStatus);
    }

    // Phase 0 had no termination rule for documents, so followup_count can be arbitrarily
    // high on a row nobody ever replied to. Importing that as pending would hand the
    // backend a chase that is already spent and send another email on migration day, which
    // is the worst possible first impression of the new system. Stalling it puts it in
    // front of the partner instead. See domain/documentChase.ts for the cap.
    const attempts = count(c, row, 'followup_count');
    const baseStatus = received ? 'received' : 'pending';
    const stalled = stalledOnImport(baseStatus, attempts);
    if (stalled) {
      c.warn(
        `chased ${attempts} times with no reply, which is at or past the ${DOCUMENT_FOLLOWUP_CAP}`
        + '-attempt cap; importing as stalled so the partner picks it up instead of the '
        + 'backend sending another',
        'followup_count', String(attempts),
      );
    }

    plan.documents.push({
      clientRef,
      complianceType: text(row, 'compliance_type') || 'General',
      name,
      status: stalled ?? baseStatus,
      attempts,
      requestedAt,
      lastFollowupAt: dateAsTimestamp(c, row, 'last_followup_date'),
      receivedAt: received ? receivedAt : null,
    });
  });

  // ---------------------------------------------------------------- invoices
  const invoiceRefs = new Set<string>();
  each(source, 'Invoices', c, (row) => {
    const clientRef = requireClient(row);
    const invoiceRef = text(row, 'invoice_id');
    const amount = money(c, row, 'amount');
    const dueDate = date(c, row, 'due_date', true);
    if (!clientRef || !amount || !dueDate) return;
    if (!invoiceRef) return void c.error('invoice_id is empty', 'invoice_id');
    if (invoiceRefs.has(invoiceRef)) {
      return void c.error('invoice_id appears twice; it must be unique', 'invoice_id', invoiceRef);
    }
    invoiceRefs.add(invoiceRef);

    const paid = text(row, 'status').toLowerCase() === 'paid';
    const lastReminderAt = dateAsTimestamp(c, row, 'last_reminder_date');
    let paidAt: string | null = null;
    if (paid) {
      // Same paired-CHECK problem as documents; Phase 0 never recorded a payment date.
      paidAt = lastReminderAt ?? `${dueDate}T00:00:00.000Z`;
      c.warn('marked Paid with no payment date recorded in Phase 0; approximating it',
        'status');
    }

    plan.invoices.push({
      clientRef, invoiceRef, amount,
      currency: (text(row, 'currency') || 'INR').toUpperCase().slice(0, 3),
      dueDate,
      status: paid ? 'paid' : 'unpaid',
      reminderCount: count(c, row, 'reminder_count'),
      lastReminderAt,
      escalated: truthy(row, 'escalated'),
      paidAt,
    });
  });

  // ------------------------------------------------------------------- leads
  const LEAD_STATUS: Record<string, LeadRecord['status']> = {
    new: 'new', qualifying: 'qualifying', converted: 'converted', lost: 'lost',
    'cold-closed': 'cold_closed', cold_closed: 'cold_closed',
  };
  const openLeadByEmail = new Map<string, { index: number; createdAt: string | null }>();
  const leadRefLines = new Map<string, number>();
  each(source, 'Leads', c, (row) => {
    const address = email(c, row, 'email', true);
    if (!address) return;

    // lead_id is what makes a re-import land on the same row instead of appending a
    // second copy. Without it a closed lead has no key at all, so this is a warning
    // rather than a silent success.
    const sourceRef = text(row, 'lead_id') || null;
    if (!sourceRef) {
      c.warn('lead_id is empty; re-importing this file would add a second copy of this row',
        'lead_id');
    } else {
      const previous = leadRefLines.get(sourceRef);
      if (previous !== undefined) {
        return void c.error(
          `lead_id duplicates the one on line ${previous}; it must be unique within the tab`,
          'lead_id', sourceRef,
        );
      }
      leadRefLines.set(sourceRef, c.line);
    }

    const rawStatus = text(row, 'status').toLowerCase();
    const status = LEAD_STATUS[rawStatus] ?? 'new';
    if (rawStatus && !LEAD_STATUS[rawStatus]) {
      c.warn(`status ${JSON.stringify(rawStatus)} is not a known lead status; importing as new`,
        'status', rawStatus);
    }
    const rawUrgency = text(row, 'urgency').toLowerCase();
    const urgency = (['low', 'medium', 'high'] as const).find((u) => u === rawUrgency) ?? null;
    const createdAt = timestamp(c, row, 'created_at');

    const record: LeadRecord = {
      sourceRef,
      name: text(row, 'name') || null,
      email: address,
      phone: text(row, 'phone') || null,
      source: text(row, 'source').toLowerCase() === 'website' ? 'website' : 'email',
      requirement: text(row, 'requirement') || null,
      urgency,
      status,
      followupDate: date(c, row, 'followup_date', false),
      attempts: count(c, row, 'followup_attempts'),
      notes: text(row, 'notes') || null,
      createdAt,
    };

    // Phase 0's lead_id matching left duplicate rows per address on purpose. Only one may
    // be open now, so keep the most recent and close the rest as lost — losing the
    // duplicate would lose the enquiry text, and keeping it open would break the index.
    if (status === 'new' || status === 'qualifying') {
      const existing = openLeadByEmail.get(address);
      if (existing) {
        const keepNew = (createdAt ?? '') >= (existing.createdAt ?? '');
        const loserIndex = keepNew ? existing.index : plan.leads.length;
        c.warn(
          `${address} has more than one open lead row (a Phase 0 duplicate); keeping the `
          + 'most recent as open and importing the other as lost',
          'email', address,
        );
        plan.leads.push(record);
        plan.leads[loserIndex]!.status = 'lost';
        plan.leads[loserIndex]!.followupDate = null;
        openLeadByEmail.set(address, keepNew
          ? { index: plan.leads.length - 1, createdAt }
          : existing);
        return;
      }
      openLeadByEmail.set(address, { index: plan.leads.length, createdAt });
    }
    plan.leads.push(record);
  });

  // ---------------------------------------------------------------- messages
  // One Query_Log row was a question and its answer; that is two messages.
  each(source, 'Query_Log', c, (row) => {
    const address = email(c, row, 'email', true);
    if (!address) return;
    const at = timestamp(c, row, 'timestamp');
    const query = text(row, 'query_text');
    const response = text(row, 'ai_response');
    if (query) {
      plan.messages.push({
        direction: 'inbound', contact: address, subject: null, body: query,
        status: 'received', sentAt: null, createdAt: at,
      });
    }
    if (response) {
      // A reply with no timestamp cannot be called 'sent': 0004 pairs that status with
      // sent_at, because Phase 3 asking "did this already go out today" against a NULL is
      // the same off-by-one class of bug the documents and invoices pairs prevent. Blank
      // timestamp cells are common in real exports, so this is not a hypothetical row.
      if (!at) {
        c.warn(
          'the reply has no timestamp, so there is no record of when it went out; importing '
          + "it as 'archived' — kept for the audit trail, not counted as a send",
          'timestamp',
        );
      }
      plan.messages.push({
        direction: 'outbound', contact: address, subject: null, body: response,
        status: at ? 'sent' : 'archived', sentAt: at, createdAt: at,
      });
    }
    if (!query && !response) c.warn('row has neither a query nor a response; skipped');
  });

  // ------------------------------------------------------------------ errors
  each(source, 'Error_Log', c, (row) => {
    const message = text(row, 'error_message');
    if (!message) return void c.warn('error_message is empty; skipped');
    plan.errors.push({
      source: text(row, 'node_name') || 'phase0',
      message,
      payload: {
        phase0_error_id: text(row, 'error_id'),
        workflow_name: text(row, 'workflow_name'),
      },
      occurredAt: timestamp(c, row, 'timestamp'),
    });
  });

  return plan;
}

export const countBySeverity = (problems: Problem[]) => ({
  errors: problems.filter((p) => p.severity === 'error').length,
  warnings: problems.filter((p) => p.severity === 'warning').length,
});
