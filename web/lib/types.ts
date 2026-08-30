/**
 * The shapes the backend's /app/* scope returns.
 *
 * Hand-written rather than generated or shared, and that is a considered trade. Importing the
 * backend's Drizzle types would couple a package with a build step to one that deliberately has
 * none, and would drag `pg` into the dashboard's dependency tree for the sake of a few interfaces.
 * The cost is that a column rename in the backend does not break this file's compile — so the
 * contract is pinned by the integration tests over the route, not by the type checker.
 *
 * Every timestamp is a string here. JSON has no date, `JSON.parse` does not revive one, and
 * pretending otherwise with `Date` in the type is how `.toLocaleString is not a function` happens
 * in production and not in development.
 */

export type Role = 'partner' | 'staff';

export type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  role: Role;
  tenantId: string;
  firmName: string | null;
  /**
   * The firm's own timezone, from `tenants.timezone` — the same value the scheduler uses to decide
   * what "today" means. Every date on screen is rendered in it, so this tier needs no timezone
   * setting of its own and cannot show one firm a deadline in another's day.
   */
  timezone: string;
};

export type LoginResponse = {
  cookie: { name: string; value: string; expiresAt: string };
  user: { id: string; email: string; name: string | null; role: Role };
};

/** A row in the queue list. No body — see the backend's QUEUE_COLUMNS for why. */
export type QueueRow = {
  id: string;
  contact: string;
  subject: string | null;
  draftKind: string | null;
  draftStatus: string | null;
  aiModel: string | null;
  promptVersion: string | null;
  draftedAt: string | null;
  createdAt: string;
};

export type QueuePage = { data: QueueRow[]; total: number; limit: number };

export type ThreadMessage = {
  id: string;
  direction: string;
  subject: string | null;
  body: string | null;
  createdAt: string;
  sentAt: string | null;
};

export type ApprovalDetail = QueueRow & {
  body: string | null;
  status: string;
  error: string | null;
  threadId: string | null;
  entityRef: string | null;
  draftInput: unknown;
  /**
   * Resolved from `entityRef`, which may name a lead rather than a client — and a lead that has
   * not given a name yet has none, hence the null. The pages fall back to `contact`.
   */
  client: { name: string | null; email: string | null } | null;
  thread: ThreadMessage[];
};

export type Envelope<T> = { data: T };
export type Decision = { data: { id: string; status: string } };

/* -------------------------------------------------------------- the data screens */

/**
 * A page of rows. `total` is the count behind the filter, not the page — a screen that shows
 * twenty-five rows and says "25" when there are a hundred and eighteen is how work goes missing.
 */
export type Page<T> = { data: T[]; total: number; limit: number; offset: number };

/** The firm's local date, sent with the lists whose rows are judged against it. */
export type Dated = { today: string };

export type ClientRow = {
  id: string;
  clientRef: string;
  name: string;
  email: string;
  phone: string | null;
  status: string;
  createdAt: string;
  openFilings: number;
  pendingDocuments: number;
  unpaidInvoices: number;
};

/** Just enough of a client to name them next to one of their rows. */
export type ClientBrief = {
  id: string;
  clientRef: string;
  name: string;
  email: string;
  phone: string | null;
  status: string;
};

export type ClientOption = {
  id: string;
  clientRef: string;
  name: string;
  email: string;
  status: string;
};

export type ComplianceRow = {
  id: string;
  clientId: string;
  clientName: string | null;
  clientEmail: string | null;
  filingType: string;
  period: string;
  dueDate: string;
  status: string;
  reminderCount: number;
  lastReminderAt: string | null;
  filedAt: string | null;
};

export type DocumentRow = {
  id: string;
  clientId: string;
  clientName: string | null;
  clientEmail: string | null;
  name: string;
  complianceType: string;
  status: string;
  attempts: number;
  requestedAt: string;
  lastFollowupAt: string | null;
  receivedAt: string | null;
};

export type InvoiceRow = {
  id: string;
  clientId: string;
  clientName: string | null;
  clientEmail: string | null;
  invoiceRef: string;
  amount: string;
  currency: string;
  dueDate: string;
  status: string;
  reminderCount: number;
  lastReminderAt: string | null;
  escalated: boolean;
  paidAt: string | null;
};

export type LeadRow = {
  id: string;
  sourceRef: string | null;
  name: string | null;
  email: string;
  phone: string | null;
  source: string;
  requirement: string | null;
  businessType: string | null;
  urgency: string | null;
  score: number | null;
  status: string;
  followupDate: string | null;
  attempts: number;
  createdAt: string;
};

/**
 * One message sent or received about a row.
 *
 * On every detail screen, and the thing the spreadsheet could never hold: Phase 0 had a
 * `reminder_count` and no record of the reminders. "Have we chased this, and what did we say?" is
 * answered here or nowhere.
 */
export type ActivityRow = {
  id: string;
  direction: string;
  subject: string | null;
  body: string | null;
  status: string;
  error: string | null;
  draftKind: string | null;
  draftStatus: string | null;
  sentAt: string | null;
  createdAt: string;
};

export type WithActivity = { activity: ActivityRow[] };

export type ClientDetail = ClientBrief & WithActivity & Dated & {
  filings: {
    id: string; filingType: string; period: string; dueDate: string;
    status: string; reminderCount: number; filedAt: string | null;
  }[];
  documents: {
    id: string; name: string; complianceType: string; status: string;
    attempts: number; requestedAt: string; receivedAt: string | null;
  }[];
  invoices: {
    id: string; invoiceRef: string; amount: string; currency: string; dueDate: string;
    status: string; reminderCount: number; escalated: boolean; paidAt: string | null;
  }[];
};

/** The five detail shapes. Each is the full row, plus the client it belongs to, plus its mail. */
export type ComplianceDetail = ComplianceRow & WithActivity & Dated & {
  client: ClientBrief | null;
  createdAt: string;
  updatedAt: string;
};
export type DocumentDetail = DocumentRow & WithActivity & {
  client: ClientBrief | null;
  createdAt: string;
  updatedAt: string;
};
export type InvoiceDetail = InvoiceRow & WithActivity & Dated & {
  client: ClientBrief | null;
  createdAt: string;
  updatedAt: string;
};
export type LeadDetail = LeadRow & WithActivity & {
  notes: string | null;
  updatedAt: string;
};

/**
 * A client's question and the firm's answer, which in this schema are two rows joined by
 * `thread_id` rather than two columns of one — see the backend's `/app/queries`.
 */
export type QueryRow = {
  id: string;
  contact: string;
  subject: string | null;
  body: string | null;
  threadId: string | null;
  entityRef: string | null;
  attachments: unknown;
  createdAt: string;
  reply: {
    id: string;
    body: string | null;
    status: string;
    draftKind: string | null;
    draftStatus: string | null;
    aiModel: string | null;
    sentAt: string | null;
    createdAt: string;
  } | null;
};

export type QueryPage = Page<QueryRow> & { filteredInPage: boolean };

export type ErrorRow = {
  id: string;
  source: string;
  message: string;
  payload: unknown;
  occurredAt: string;
};

export type ErrorPage = Page<ErrorRow> & { sources: { source: string; count: number }[] };

/**
 * The overview. Counts rather than rows: the question this screen answers is "where is there work",
 * and it is the one question the seven tabs of the spreadsheet could not answer without seven
 * scrolls and a mental tally.
 */
export type Summary = {
  firmName: string | null;
  timezone: string;
  today: string;
  clients: { total: number; active: number; inactive: number };
  compliance: {
    total: number; open: number; filed: number; waived: number;
    overdue: number; dueSoon: number;
  };
  documents: {
    total: number; pending: number; stalled: number; received: number;
    cancelled: number; waitingOverTwoWeeks: number;
  };
  invoices: {
    total: number; unpaid: number; paid: number; writtenOff: number;
    overdue: number; escalated: number;
    /** Never summed across currencies. A total with no unit is not a total. */
    outstanding: {
      currency: string; count: number; amount: string;
      overdueCount: number; overdueAmount: string;
    }[];
  };
  leads: {
    total: number; new: number; qualifying: number; converted: number;
    lost: number; coldClosed: number; followupDue: number;
  };
  queries: { last7Days: number; awaitingApproval: number };
  errors: {
    last24Hours: number; last7Days: number;
    lastAt: string | null; lastSource: string | null;
  };
};
