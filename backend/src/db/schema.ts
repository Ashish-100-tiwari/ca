/**
 * Typed mirror of migrations/*.sql.
 *
 * The SQL files are the source of truth for DDL — RLS policies, composite foreign keys
 * and partial indexes have no faithful expression here. This file exists for typed
 * queries only. `npm run check:drift` compares the two against a live database and is
 * part of the deploy checklist, because a mirror that drifts is worse than no mirror.
 */
import {
  bigint, boolean, char, date, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp,
  unique, uuid,
} from 'drizzle-orm/pg-core';

/**
 * What `messages.attachments` holds. Metadata only — the bytes are never stored, so a
 * database backup never becomes a copy of a client's tax documents.
 */
export type AttachmentMeta = {
  filename: string;
  contentType: string;
  size: number;
  /**
   * True for a part embedded in the message body — a logo in a signature, most often.
   * Recorded rather than discarded so the audit trail is complete, and kept separate
   * because document receipt detection must ignore them: otherwise every reply from a
   * client whose signature has an image counts as their sales register arriving.
   */
  inline: boolean;
};

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const tenantId = uuid('tenant_id').notNull();

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  firmName: text('firm_name').notNull(),
  timezone: text('timezone').notNull().default('Asia/Kolkata'),
  plan: text('plan').notNull().default('phase0'),
  status: text('status').notNull().default('active'),
  partnerEmail: text('partner_email').notNull(),
  fromEmail: text('from_email').notNull(),
  dailySendCap: integer('daily_send_cap').notNull().default(300),
  /** Model calls per day. Reaching it downgrades a message to its template, never drops it. */
  dailyAiCap: integer('daily_ai_cap').notNull().default(200),
  createdAt,
  updatedAt,
});

export const tenantDataKeys = pgTable('tenant_data_keys', {
  tenantId,
  keyVersion: integer('key_version').notNull(),
  wrappedKey: text('wrapped_key').notNull(),
  createdAt,
  retiredAt: timestamp('retired_at', { withTimezone: true }),
}, (t) => [primaryKey({ columns: [t.tenantId, t.keyVersion] })]);

export const tenantCredentials = pgTable('tenant_credentials', {
  tenantId,
  kind: text('kind').notNull(),
  keyVersion: integer('key_version').notNull(),
  ciphertext: text('ciphertext').notNull(),
  /** Non-secret companions only: host, port, username. Never the password. */
  meta: jsonb('meta').notNull().default({}),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.tenantId, t.kind] })]);

export const clients = pgTable('clients', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  clientRef: text('client_ref').notNull(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  phone: text('phone'),
  status: text('status').notNull().default('active'),
  createdAt,
  updatedAt,
}, (t) => [unique('clients_tenant_id_client_ref_key').on(t.tenantId, t.clientRef)]);

export const documents = pgTable('documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  clientId: uuid('client_id').notNull(),
  complianceType: text('compliance_type').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  lastFollowupAt: timestamp('last_followup_at', { withTimezone: true }),
  receivedAt: timestamp('received_at', { withTimezone: true }),
  createdAt,
  updatedAt,
});

export const complianceItems = pgTable('compliance_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  clientId: uuid('client_id').notNull(),
  filingType: text('filing_type').notNull(),
  period: text('period').notNull(),
  dueDate: date('due_date').notNull(),
  status: text('status').notNull().default('open'),
  reminderCount: integer('reminder_count').notNull().default(0),
  lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
  filedAt: timestamp('filed_at', { withTimezone: true }),
  createdAt,
  updatedAt,
}, (t) => [unique('compliance_items_tenant_id_client_id_filing_type_period_key')
  .on(t.tenantId, t.clientId, t.filingType, t.period)]);

export const invoices = pgTable('invoices', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  clientId: uuid('client_id').notNull(),
  invoiceRef: text('invoice_ref').notNull(),
  /** numeric, so it arrives as a string. Never parse it into a float. */
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  dueDate: date('due_date').notNull(),
  status: text('status').notNull().default('unpaid'),
  reminderCount: integer('reminder_count').notNull().default(0),
  lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
  escalated: boolean('escalated').notNull().default(false),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  createdAt,
  updatedAt,
}, (t) => [unique('invoices_tenant_id_invoice_ref_key').on(t.tenantId, t.invoiceRef)]);

export const leads = pgTable('leads', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  /** The firm's own Phase 0 `lead_id`. NULL for leads the product created itself. */
  sourceRef: text('source_ref'),
  name: text('name'),
  email: text('email').notNull(),
  phone: text('phone'),
  source: text('source').notNull().default('email'),
  requirement: text('requirement'),
  businessType: text('business_type'),
  urgency: text('urgency'),
  score: integer('score'),
  status: text('status').notNull().default('new'),
  followupDate: date('followup_date'),
  attempts: integer('attempts').notNull().default(0),
  notes: text('notes'),
  createdAt,
  updatedAt,
});

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  direction: text('direction').notNull(),
  contact: text('contact').notNull(),
  subject: text('subject'),
  body: text('body'),
  entityRef: text('entity_ref'),
  messageId: text('message_id'),
  inReplyTo: text('in_reply_to'),
  threadId: text('thread_id'),
  /** The RFC 5322 References chain, oldest first. `references` is reserved in SQL. */
  referencesHeader: text('references_header'),
  /** {filename, contentType, size}[] — metadata only, never the bytes. */
  attachments: jsonb('attachments').notNull().default([]).$type<AttachmentMeta[]>(),
  status: text('status').notNull().default('queued'),
  error: text('error'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  /** Tenant-local day the send was charged to. NULL for anything this engine never sent. */
  sendDate: date('send_date'),
  sendAttempts: integer('send_attempts').notNull().default(0),
  /**
   * Set when the daily cap or a transient failure passed this row over; status stays queued.
   * Also the drafting hold — see src/ai/draft.ts. One column, one meaning: "the queue should
   * not look at this yet".
   */
  deferredUntil: timestamp('deferred_until', { withTimezone: true }),
  /** pending | drafting | drafted | skipped | failed | expired. NULL: no model was involved. */
  draftStatus: text('draft_status'),
  draftKind: text('draft_kind'),
  /** The validated facts behind this message. Feeds both the prompt and the fallback template. */
  draftInput: jsonb('draft_input'),
  /** Stamped at enqueue for every AI-eligible message, whether or not the model ran. */
  promptVersion: text('prompt_version'),
  aiModel: text('ai_model'),
  draftedAt: timestamp('drafted_at', { withTimezone: true }),
  /**
   * Phase 5. Who signed off a `draft` reply, and when. NULL for the nine chains that need no
   * approval; `approved_by` alone goes NULL if the user is ever deleted, and `approved_at`
   * survives — the fact of approval outlives the identity. See 0008.
   */
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdAt,
});

export const sendQuota = pgTable('send_quota', {
  tenantId,
  sendDate: date('send_date').notNull(),
  used: integer('used').notNull().default(0),
  updatedAt,
}, (t) => [primaryKey({ columns: [t.tenantId, t.sendDate] })]);

export const aiUsage = pgTable('ai_usage', {
  tenantId,
  /** The tenant's own day, like sendQuota.sendDate. */
  usageDate: date('usage_date').notNull(),
  calls: integer('calls').notNull().default(0),
  updatedAt,
}, (t) => [primaryKey({ columns: [t.tenantId, t.usageDate] })]);

export const mailboxState = pgTable('mailbox_state', {
  tenantId,
  mailbox: text('mailbox').notNull().default('INBOX'),
  /**
   * IMAP UIDs mean nothing across a UIDVALIDITY change. Stored so the poller can notice
   * one and reset last_uid instead of silently skipping every message that follows.
   * bigint via `mode: 'number'`: unsigned 32-bit values fit in a JS number exactly.
   */
  uidValidity: bigint('uid_validity', { mode: 'number' }),
  lastUid: bigint('last_uid', { mode: 'number' }).notNull().default(0),
  lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
  lastError: text('last_error'),
  updatedAt,
}, (t) => [primaryKey({ columns: [t.tenantId, t.mailbox] })]);

export const jobRuns = pgTable('job_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  kind: text('kind').notNull(),
  entityRef: text('entity_ref').notNull(),
  stage: text('stage').notNull(),
  runDate: date('run_date').notNull(),
  status: text('status').notNull().default('claimed'),
  detail: text('detail'),
  createdAt,
}, (t) => [unique('job_runs_tenant_id_kind_entity_ref_stage_run_date_key')
  .on(t.tenantId, t.kind, t.entityRef, t.stage, t.runDate)]);

export const errors = pgTable('errors', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** NULL means platform-level: belongs to no tenant. Only ca_admin can write those. */
  tenantId: uuid('tenant_id'),
  source: text('source').notNull(),
  message: text('message').notNull(),
  payload: jsonb('payload').notNull().default({}),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Phase 5. A person who logs in, as opposed to one of our own processes.
 *
 * `email` is unique product-wide via a `lower(email)` index that has no expression here — see
 * 0007 for why login has no firm selector. `role` is the professional-liability boundary: only a
 * partner may approve a message that states a tax position.
 */
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  email: text('email').notNull(),
  passwordHash: text('password_hash').notNull(),
  name: text('name'),
  role: text('role').notNull().default('staff'),
  status: text('status').notNull().default('active'),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt,
  updatedAt,
}, (t) => [unique('users_tenant_id_id_key').on(t.tenantId, t.id)]);

/**
 * `token_hash` is SHA-256 of the token and the token is never stored. `tenant_id` is
 * denormalised from `users` so a lookup runs under RLS as `ca_app` instead of needing BYPASSRLS
 * per request; `created_at` never moves and bounds the absolute lifetime while `expires_at`
 * slides forward with activity.
 */
export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId,
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  userAgent: text('user_agent'),
  ip: text('ip'),
  createdAt,
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (t) => [unique('sessions_tenant_id_id_key').on(t.tenantId, t.id)]);

export const schemaMigrations = pgTable('schema_migrations', {
  filename: text('filename').primaryKey(),
  sha256: text('sha256').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});
