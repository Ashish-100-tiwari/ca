-- Phase 2: what the email engine needs that Phase 1 did not already provide.
--
-- Phase 1 got most of `messages` right — direction, contact, entity_ref, message_id,
-- in_reply_to, thread_id, and the partial unique index on (tenant_id, message_id) that
-- is the IMAP dedupe key. What was missing, each item here because of a specific failure
-- the send or receive path would otherwise have:
--
--  * References. in_reply_to alone threads correctly to depth 1 and then stops: a client
--    replying to follow-up #2 produces a message whose parent is #2, and a mail client
--    given only In-Reply-To has no way to know #2 belongs to the original request. The
--    full References chain is what keeps attempt 3 of a chase inside the thread the
--    client already recognises, which the plan calls out as not cosmetic. The column is
--    `references_header` because `references` is a reserved word in SQL.
--
--  * Attachment metadata. Document receipt detection is "an attachment arrived on a reply
--    inside a document-request thread". Filenames and sizes only — never the bytes. The
--    database is not a file store and putting client PDFs in it turns every backup into
--    a data-protection incident.
--
--  * Deferral. The daily send cap has to defer rather than drop, so a queued message
--    needs to record that it was passed over and when it may be tried again. Status stays
--    'queued', because that is what it still is; a separate status would make the queue
--    query have to know about two of them.
--
--  * A send-day attribution, so "how much of today's cap did this tenant use" is
--    answerable from the audit log and not only from the counter.

ALTER TABLE messages
  ADD COLUMN references_header text,
  ADD COLUMN attachments       jsonb   NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN send_date         date,
  ADD COLUMN send_attempts     integer NOT NULL DEFAULT 0 CHECK (send_attempts >= 0),
  ADD COLUMN deferred_until    timestamptz;

-- attachments is a list, always. A jsonb object here would mean the parser wrote the
-- wrong shape, and finding that out at read time is finding it out too late.
ALTER TABLE messages
  ADD CONSTRAINT messages_attachments_is_array
    CHECK (jsonb_typeof(attachments) = 'array');

COMMENT ON COLUMN messages.references_header IS
  'RFC 5322 References: space-separated <id> chain, oldest first. Threading beyond depth 1.';
COMMENT ON COLUMN messages.attachments IS
  'Array of {filename, contentType, size} — metadata only, never content.';
COMMENT ON COLUMN messages.deferred_until IS
  'Set when the daily cap or a transient SMTP failure passed this message over. The queue '
  'skips it until this time; status stays queued because it is still queued.';
COMMENT ON COLUMN messages.send_date IS
  'Tenant-local day this send was charged to, stamped at send time. NULL for messages this '
  'engine never sent. Deliberately stored rather than derived from sent_at at read time: a '
  'tenant timezone correction would otherwise move a past send to a different day and the '
  'audit would stop agreeing with the quota counter that was decremented on the day.';

-- --------------------------------------------------- a status for imported history
--
-- The engine's vocabulary needs one more word, and the reason is worth recording because
-- it was found by trying to add the paired constraint below.
--
-- The Phase 0 importer turns each Query_Log row into a question and an answer, and marks
-- the answer 'sent' with the sheet's `timestamp` as sent_at. That column is blank in real
-- exports, so the importer can produce a row claiming to be sent with no record of when.
-- The constraint below rejects that — correctly, because Phase 3 asking "was this already
-- sent today" against a NULL is exactly the class of bug the paired CHECKs on
-- documents.received_at and invoices.paid_at exist to prevent.
--
-- 'archived' is what such a row is: a body Phase 0 logged, kept for the audit trail, with
-- no send claim attached. Reusing 'skipped' was the alternative and is worse — 'skipped'
-- means the engine decided not to send, which Phase 3 and the loop guard both read, and
-- conflating "we chose not to" with "we do not know" makes that signal useless.
--
-- The old constraint is dropped by its auto-generated name, without IF EXISTS, on purpose:
-- if that name is ever wrong the migration must fail here rather than leave the original
-- CHECK in place and have the first 'archived' insert fail in production instead.
ALTER TABLE messages DROP CONSTRAINT messages_status_check;
ALTER TABLE messages ADD CONSTRAINT messages_status_check
  CHECK (status IN ('queued', 'sent', 'failed', 'received', 'skipped', 'archived'));

-- --------------------------------------------------- backfill, and why it looks like this
--
-- 0002's header warns about precisely this: FORCE ROW LEVEL SECURITY removes the table
-- owner's exemption, and migrations run as ca_owner. A plain UPDATE here would match zero
-- rows, report success, and then the ADD CONSTRAINT below — which validates at the storage
-- layer where RLS does not apply — would fail against rows the UPDATE could not see. Two
-- symptoms, one cause, and the cause is invisible in both.
--
-- Lifting FORCE for the duration is the mechanism: ca_owner is the owner, so with FORCE off
-- it bypasses its own policies. It is safe because DDL is transactional in Postgres and the
-- runner wraps each migration in one transaction — an abort anywhere below restores FORCE
-- along with everything else. The alternative, running the whole migration as ca_admin,
-- would hand DDL rights to the BYPASSRLS role, which is a worse trade.
ALTER TABLE messages NO FORCE ROW LEVEL SECURITY;

UPDATE messages SET status = 'archived'
  WHERE status = 'sent' AND sent_at IS NULL;

ALTER TABLE messages FORCE ROW LEVEL SECURITY;

-- A sent message knows when it was sent, and nothing else claims to have been.
ALTER TABLE messages
  ADD CONSTRAINT messages_sent_pair
    CHECK ((status = 'sent') = (sent_at IS NOT NULL));

-- send_date is an attribution of a send, so it cannot exist without one.
ALTER TABLE messages
  ADD CONSTRAINT messages_send_date_needs_send
    CHECK (send_date IS NULL OR sent_at IS NOT NULL);

-- ------------------------------------------------------------------ indexes

-- The send queue. Partial, so it indexes the handful of pending rows rather than every
-- message the firm has ever sent — which after a year is the overwhelming majority.
CREATE INDEX messages_queue_idx ON messages (tenant_id, deferred_until, created_at)
  WHERE status = 'queued' AND direction = 'outbound';

-- Loop safety, half two: rate-limit replies per contact per hour. Needs contact in the key,
-- which messages_sent_at_idx (tenant_id, sent_at) does not have. lower(contact) because a
-- client whose mail client capitalises the address is the same client.
--
-- Keyed on created_at rather than sent_at, and that is the load-bearing detail. A limit
-- measured on sent_at counts only what has already left, so a loop that queues four hundred
-- replies in a minute passes the check four hundred times — every one of them, because none
-- has been sent yet. created_at counts what we *decided* to send, which is the thing a rate
-- limit is supposed to bound, and it is NOT NULL so it cannot silently drop rows from the
-- window the way a NULL sent_at does.
CREATE INDEX messages_contact_created_idx
  ON messages (tenant_id, lower(contact), created_at DESC)
  WHERE direction = 'outbound';

-- ------------------------------------------------------------------ send_quota
--
-- One row per tenant per day, holding a count. Why a counter and not
-- `SELECT count(*) FROM messages WHERE send_date = today`:
--
-- The count is not the point — the *reservation* is. Checking a count and then sending is
-- two statements with a gap in the middle, and two workers in that gap both believe there
-- is room. `INSERT ... ON CONFLICT DO UPDATE ... WHERE used < cap RETURNING` is one
-- statement that either takes a slot or returns nothing, and it is correct no matter how
-- many workers race it. The row lock it takes is per tenant per day, so tenants never
-- block each other.
--
-- The cap itself lives on tenants.daily_send_cap (default 300, well under Gmail's ~500
-- consumer / ~2000 Workspace limit) and is passed in rather than read here, so the caller
-- decides which cap applies and the reservation stays one statement.
CREATE TABLE send_quota (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- the date in the *tenant's* timezone; see todayInTimezone()
  send_date   date NOT NULL,
  used        integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, send_date)
);

COMMENT ON TABLE send_quota IS
  'Atomic per-tenant daily send reservations. A slot is taken before the SMTP dialogue '
  'starts and is refunded only for failures that provably happened before the message '
  'could have been accepted — see src/email/quota.ts.';

-- ------------------------------------------------------------------ mailbox_state
--
-- The IMAP cursor. One row per tenant per mailbox.
--
-- uid_validity is the column that stops a silent disaster. IMAP UIDs are only meaningful
-- within a UIDVALIDITY generation; when a server renumbers (a restore, a migration, some
-- providers on mailbox rename) it bumps UIDVALIDITY and every stored UID becomes
-- meaningless. Polling "everything after last_uid" across that boundary either re-reads
-- the entire mailbox — which is where the loop-safety rules earn their keep — or skips
-- real mail forever, and neither announces itself. So the poller compares UIDVALIDITY
-- first and resets the cursor when it has changed.
--
-- Dedupe does not depend on any of this: messages_message_id_idx is the backstop, and the
-- cursor is only an optimisation on top of it.
CREATE TABLE mailbox_state (
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mailbox         text NOT NULL DEFAULT 'INBOX' CHECK (length(btrim(mailbox)) > 0),
  -- bigint: UIDs and UIDVALIDITY are unsigned 32-bit, so they do not fit in an integer
  uid_validity    bigint CHECK (uid_validity IS NULL OR uid_validity > 0),
  last_uid        bigint NOT NULL DEFAULT 0 CHECK (last_uid >= 0),
  last_polled_at  timestamptz,
  last_error      text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mailbox)
);

CREATE TRIGGER mailbox_state_updated_at BEFORE UPDATE ON mailbox_state
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER send_quota_updated_at BEFORE UPDATE ON send_quota
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ RLS
-- Same shape as every other tenant-scoped table in 0002. Both of these hold operational
-- state rather than client data, which makes it tempting to skip — and skipping is how one
-- tenant's poller ends up moving another tenant's cursor.

DO $$
DECLARE
  t text;
  tables text[] := ARRAY['send_quota', 'mailbox_state'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant()) '
      'WITH CHECK (tenant_id = app_current_tenant())',
      t || '_tenant_isolation', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ca_app, ca_admin', t);
  END LOOP;
END
$$;
