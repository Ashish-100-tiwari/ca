/**
 * What each of the five editable tables looks like to a person: its name, its URL, the fields a
 * form offers, and the statuses a filter offers.
 *
 * One file rather than five hand-written forms, because the alternative is five copies of the same
 * `<label><input></label>` and five chances for one of them to post `phone` where the backend reads
 * `phoneNumber`. The screens under `(dashboard)/` read this; so does the one server action that
 * saves a row, which is what keeps the field a form renders and the field the action forwards from
 * drifting apart.
 *
 * **This file must stay plain data.** It is imported by a client component (`EntityForm`), so it can
 * hold no server import, no secret and no `process.env` — a value here reaches the browser.
 *
 * It is also deliberately *not* the validation. Every rule that matters — that an email is an
 * email, that an amount fits numeric(14,2), that a status may not be set to 'paid' without a
 * timestamp — lives in `backend/src/api/routes/appTables.ts` and in the CHECK constraints under it.
 * What is here is only enough to draw the right control and to keep a typo out of a field name.
 * `required` puts an asterisk on a label and lets the browser refuse an empty submit; it is a
 * courtesy, and the backend refuses it too.
 */

/** Which control to draw. `client` is the one that fetches the firm's client list. */
export type FieldKind =
  | 'text' | 'email' | 'tel' | 'date' | 'number' | 'money' | 'select' | 'textarea' | 'client';

export type Field = {
  name: string;
  label: string;
  kind: FieldKind;
  /**
   * `create` for a field that may be set once and not changed afterwards — the firm's own
   * identifiers, and the client a row belongs to. Moving an invoice to a different client is not an
   * edit, it is two different invoices, and `invoice_ref` is what the firm's correspondence and
   * bank statements refer to.
   */
  on?: 'both' | 'create' | 'edit';
  required?: boolean;
  hint?: string;
  placeholder?: string;
  maxLength?: number;
  /** For `select`. The empty option is added by the form when the field is not required. */
  options?: readonly { value: string; label: string }[];
  /**
   * The backend accepts null here, so clearing the box means "there is no value" rather than
   * "leave it alone". Without this the save action drops an emptied field, and a followup date a
   * partner deleted would quietly come back.
   */
  clearable?: boolean;
  min?: number;
  max?: number;
};

export type EntityKey = 'clients' | 'compliance' | 'documents' | 'invoices' | 'leads';

export type EntityMeta = {
  key: EntityKey;
  /** The `/app/...` segment. Not always the URL segment: `compliance` reads `compliance-items`. */
  api: string;
  /** The dashboard URL segment, and the label in the nav. */
  href: string;
  title: string;
  /** Lower case, no article. Used in sentences: "delete this invoice". */
  singular: string;
  /** What the list is for, in one line, under the heading. */
  blurb: string;
  fields: readonly Field[];
  /** The status filter's options. `''` is added by the toolbar as "any". */
  filters: readonly { value: string; label: string }[];
  /** Placeholder for the search box — the columns the backend actually matches on. */
  searchHint: string;
  /**
   * What makes a row of this kind unique in the firm, in words, or absent where nothing does.
   *
   * Only used to explain a 409. Postgres names the constraint it refused on, but the transport keeps
   * only the message (see lib/api.ts), and "conflicts with an existing row" does not tell anybody
   * which box to change. Every entry here is one of the UNIQUE constraints in migrations/0001 —
   * documents and leads have none, deliberately: a firm may need the same paper from a client twice,
   * and the same person may enquire twice.
   */
  unique?: string;
};

const URGENCY = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  // The classifier's answer for an enquiry it read and could not place. Distinct from empty, which
  // means nobody and nothing has looked at it yet. See backend migrations/0006.
  { value: 'unclear', label: 'Unclear' },
] as const;

export const ENTITIES: Record<EntityKey, EntityMeta> = {
  clients: {
    key: 'clients',
    api: 'clients',
    href: '/clients',
    title: 'Clients',
    singular: 'client',
    blurb: 'Everyone the firm acts for, and what is outstanding for each of them.',
    searchHint: 'name, email, reference or phone',
    unique: 'The reference must be one no other client already has.',
    fields: [
      {
        name: 'clientRef',
        label: 'Reference',
        kind: 'text',
        on: 'create',
        required: true,
        maxLength: 64,
        hint: 'the firm’s own code for this client. Unique, and fixed once saved.',
        placeholder: 'e.g. CL-014',
      },
      { name: 'name', label: 'Name', kind: 'text', required: true, maxLength: 200 },
      {
        name: 'email',
        label: 'Email',
        kind: 'email',
        required: true,
        hint: 'every reminder and request goes here.',
      },
      { name: 'phone', label: 'Phone', kind: 'tel', maxLength: 40, clearable: true },
      {
        name: 'status',
        label: 'Status',
        kind: 'select',
        required: true,
        options: [
          { value: 'active', label: 'Active' },
          { value: 'inactive', label: 'Inactive' },
        ],
        hint: 'inactive keeps the whole record and stops nothing that is already scheduled.',
      },
    ],
    filters: [
      { value: 'active', label: 'Active' },
      { value: 'inactive', label: 'Inactive' },
    ],
  },

  compliance: {
    key: 'compliance',
    api: 'compliance-items',
    href: '/compliance',
    title: 'Compliance calendar',
    singular: 'filing',
    blurb: 'Every return the firm owes, soonest first. This ordering is the screen’s whole job.',
    searchHint: 'filing type, period or client',
    unique: 'This client already has a filing of that type for that period.',
    fields: [
      { name: 'clientId', label: 'Client', kind: 'client', on: 'create', required: true },
      {
        name: 'filingType',
        label: 'Filing type',
        kind: 'text',
        required: true,
        maxLength: 80,
        hint: 'free text, but keep it consistent — a document request finds the due date by '
          + 'matching this against the document’s compliance type.',
        placeholder: 'e.g. GSTR-3B',
      },
      {
        name: 'period',
        label: 'Period',
        kind: 'text',
        required: true,
        maxLength: 40,
        hint: 'what the return covers.',
        placeholder: 'e.g. 2026-07 or Q1 FY27',
      },
      { name: 'dueDate', label: 'Due date', kind: 'date', required: true },
      {
        name: 'status',
        label: 'Status',
        kind: 'select',
        on: 'edit',
        options: [
          { value: 'open', label: 'Open' },
          { value: 'waived', label: 'Waived — not required for this client' },
        ],
        // 'filed' is absent here and in the backend's schema for the same reason: it has to move
        // `filed_at` in the same statement to satisfy a CHECK constraint, so it is a button.
        hint: 'to record it as filed, use the button on this page.',
      },
    ],
    filters: [
      { value: 'open', label: 'Open' },
      { value: 'filed', label: 'Filed' },
      { value: 'waived', label: 'Waived' },
    ],
  },

  documents: {
    key: 'documents',
    api: 'documents',
    href: '/documents',
    title: 'Documents',
    singular: 'document',
    blurb: 'What the firm is waiting on from clients, oldest request first.',
    searchHint: 'document name, type or client',
    fields: [
      { name: 'clientId', label: 'Client', kind: 'client', on: 'create', required: true },
      {
        name: 'name',
        label: 'What is needed',
        kind: 'text',
        required: true,
        maxLength: 200,
        hint: 'this wording goes to the client in the request, so write it as you would ask for it.',
        placeholder: 'e.g. July purchase invoices',
      },
      {
        name: 'complianceType',
        label: 'For which filing',
        kind: 'text',
        required: true,
        maxLength: 80,
        hint: 'matched against the filing type in the calendar to find the deadline to quote.',
        placeholder: 'e.g. GSTR-3B',
      },
      {
        name: 'status',
        label: 'Status',
        kind: 'select',
        on: 'edit',
        options: [
          { value: 'pending', label: 'Pending — still chasing' },
          { value: 'stalled', label: 'Stalled — stop chasing' },
          { value: 'cancelled', label: 'Cancelled — no longer needed' },
        ],
        hint: 'to record it as received, use the button on this page.',
      },
    ],
    filters: [
      { value: 'outstanding', label: 'Outstanding' },
      { value: 'pending', label: 'Pending' },
      { value: 'stalled', label: 'Stalled' },
      { value: 'received', label: 'Received' },
      { value: 'cancelled', label: 'Cancelled' },
    ],
  },

  invoices: {
    key: 'invoices',
    api: 'invoices',
    href: '/invoices',
    title: 'Invoices',
    singular: 'invoice',
    blurb: 'What the firm is owed. Unpaid first, soonest due first.',
    searchHint: 'invoice reference or client',
    unique: 'That invoice number is already on another invoice.',
    fields: [
      { name: 'clientId', label: 'Client', kind: 'client', on: 'create', required: true },
      {
        name: 'invoiceRef',
        label: 'Invoice number',
        kind: 'text',
        on: 'create',
        required: true,
        maxLength: 64,
        hint: 'quoted in every reminder, so it must match the invoice you issued. Fixed once saved.',
        placeholder: 'e.g. INV-2026-041',
      },
      {
        name: 'amount',
        label: 'Amount',
        kind: 'money',
        required: true,
        hint: 'up to two decimal places.',
        placeholder: 'e.g. 12500.00',
      },
      {
        name: 'currency',
        label: 'Currency',
        kind: 'text',
        on: 'create',
        maxLength: 3,
        placeholder: 'INR',
        hint: 'three letters. Defaults to INR, and cannot be changed afterwards.',
      },
      { name: 'dueDate', label: 'Due date', kind: 'date', required: true },
      {
        name: 'status',
        label: 'Status',
        kind: 'select',
        on: 'edit',
        options: [
          { value: 'unpaid', label: 'Unpaid' },
          { value: 'written_off', label: 'Written off — stop chasing, never paid' },
        ],
        hint: 'to record a payment, use the button on this page — it also thanks the client.',
      },
    ],
    filters: [
      { value: 'unpaid', label: 'Unpaid' },
      { value: 'paid', label: 'Paid' },
      { value: 'written_off', label: 'Written off' },
    ],
  },

  leads: {
    key: 'leads',
    api: 'leads',
    href: '/leads',
    title: 'Leads',
    singular: 'lead',
    blurb: 'Enquiries that have not become clients yet. Newest first.',
    searchHint: 'name, email, phone or what they asked for',
    fields: [
      {
        name: 'email',
        label: 'Email',
        kind: 'email',
        on: 'create',
        required: true,
        hint: 'the only field an enquiry cannot be without — it is how the firm replies, and how '
          + 'a later email from the same person is matched to this lead.',
      },
      { name: 'name', label: 'Name', kind: 'text', maxLength: 200, clearable: true },
      { name: 'phone', label: 'Phone', kind: 'tel', maxLength: 40, clearable: true },
      {
        name: 'source',
        label: 'Where they came from',
        kind: 'select',
        on: 'create',
        options: [
          { value: 'manual', label: 'Typed in by hand' },
          { value: 'website', label: 'Website form' },
          { value: 'email', label: 'Email' },
        ],
        hint: 'defaults to email. Fixed once saved — it is a record of what happened.',
      },
      {
        name: 'requirement',
        label: 'What they need',
        kind: 'textarea',
        maxLength: 4000,
        clearable: true,
        hint: 'in their words where possible. The opener quotes back what they asked for.',
      },
      {
        name: 'businessType',
        label: 'Business type',
        kind: 'text',
        maxLength: 120,
        clearable: true,
        placeholder: 'e.g. private limited, proprietorship',
      },
      {
        name: 'urgency',
        label: 'Urgency',
        kind: 'select',
        options: URGENCY,
        clearable: true,
        hint: 'leave it empty to put the lead back in front of the classifier.',
      },
      {
        name: 'score',
        label: 'Score',
        kind: 'number',
        on: 'edit',
        min: 0,
        max: 100,
        clearable: true,
        hint: '0–100, the classifier’s or yours. Empty means nobody has scored it.',
      },
      {
        name: 'status',
        label: 'Status',
        kind: 'select',
        on: 'edit',
        options: [
          { value: 'new', label: 'New' },
          { value: 'qualifying', label: 'Qualifying — in conversation' },
          { value: 'converted', label: 'Converted — became a client' },
          { value: 'lost', label: 'Lost — went elsewhere' },
          { value: 'cold_closed', label: 'Closed — never answered' },
        ],
      },
      {
        name: 'followupDate',
        label: 'Follow up on',
        kind: 'date',
        clearable: true,
        hint: 'the scheduler chases a new or qualifying lead on this date.',
      },
      {
        name: 'notes',
        label: 'Notes',
        kind: 'textarea',
        maxLength: 8000,
        clearable: true,
        hint: 'internal. The lead never sees this, but the opener’s drafting pass reads it.',
      },
    ],
    filters: [
      { value: 'open', label: 'Still open' },
      { value: 'new', label: 'New' },
      { value: 'qualifying', label: 'Qualifying' },
      { value: 'converted', label: 'Converted' },
      { value: 'lost', label: 'Lost' },
      { value: 'cold_closed', label: 'Closed, no answer' },
    ],
  },
};

/**
 * Whether a string names one of the five.
 *
 * The save action's first line. Without it the entity name from a form field would be interpolated
 * into a backend path, and a posted `entity=../../internal/tenants` would be a request this tier
 * had no business making. Checking membership of this record rather than sanitising the string is
 * the difference between a whitelist and a guess.
 */
export const isEntityKey = (value: unknown): value is EntityKey =>
  typeof value === 'string' && Object.hasOwn(ENTITIES, value);

/** The fields a create or an edit form shows, in order. */
export const fieldsFor = (meta: EntityMeta, mode: 'create' | 'edit'): readonly Field[] =>
  meta.fields.filter((f) => (f.on ?? 'both') === 'both' || f.on === mode);

/* ------------------------------------------------------------------ operations */

/**
 * The buttons on a detail screen: the things you *do* to a row, as opposed to the fields you edit.
 *
 * They are separate from the form for a reason that is in the database rather than in the design.
 * `(status = 'filed') = (filed_at IS NOT NULL)` is a CHECK constraint, and the same pairing holds
 * for a received document and a paid invoice — so those three statuses cannot be set by a PATCH
 * that touches one column. Each is a route that moves the status and its timestamp in one
 * statement. The other three (request, opener, delete) are here because they are not edits either.
 *
 * `sends` is the flag the screen must never lose: three of these six put an email in front of a
 * client, and a button that does that has to say so before it is pressed rather than after.
 */
export type Op = 'filed' | 'received' | 'request' | 'paid' | 'opener' | 'delete';

export type OpMeta = {
  label: string;
  /** Appended to `/app/<api>/<id>`. Empty for the delete, which is the row's own path. */
  suffix: string;
  method: 'POST' | 'DELETE';
  /** True when a client receives an email as a result. Said on the button, not in a tooltip. */
  sends: boolean;
  /** Only a partner may. Repeated in the UI, enforced in the backend. */
  partnerOnly?: boolean;
  /** The sentence beside the button. */
  note: string;
};

export const OPS: Record<Op, OpMeta> = {
  filed: {
    label: 'Mark as filed',
    suffix: '/filed',
    method: 'POST',
    sends: false,
    note: 'Stops the reminders for this return. Nothing is sent to the client.',
  },
  received: {
    label: 'Mark as received',
    suffix: '/received',
    method: 'POST',
    sends: false,
    note: 'Stops the chasing. Nothing is sent to the client.',
  },
  request: {
    label: 'Ask the client for it',
    suffix: '/request',
    method: 'POST',
    sends: true,
    note: 'Emails the client, quoting the deadline from the calendar, and starts the follow-up '
      + 'schedule from today.',
  },
  paid: {
    label: 'Record the payment',
    suffix: '/paid',
    method: 'POST',
    sends: true,
    note: 'Stops the reminders and thanks the client — unless you clear the box.',
  },
  opener: {
    label: 'Send the first email',
    suffix: '/opener',
    method: 'POST',
    sends: true,
    note: 'Introduces the firm and answers what they asked. Once per lead, whichever way they '
      + 'came in.',
  },
  delete: {
    label: 'Delete permanently',
    suffix: '',
    method: 'DELETE',
    sends: false,
    partnerOnly: true,
    note: 'Removes the record of this work. Setting a status instead keeps it readable, which is '
      + 'almost always what is wanted.',
  },
};

/** Same whitelist reasoning as `isEntityKey`: the op arrives as a string from a form. */
export const isOp = (value: unknown): value is Op =>
  typeof value === 'string' && Object.hasOwn(OPS, value);

/** The nav, in the order a working day tends to run. */
export const NAV: readonly { href: string; label: string }[] = [
  { href: '/overview', label: 'Overview' },
  { href: '/approvals', label: 'Approvals' },
  { href: '/compliance', label: 'Calendar' },
  { href: '/documents', label: 'Documents' },
  { href: '/invoices', label: 'Invoices' },
  { href: '/clients', label: 'Clients' },
  { href: '/leads', label: 'Leads' },
  { href: '/queries', label: 'Questions' },
  { href: '/errors', label: 'Errors' },
];
