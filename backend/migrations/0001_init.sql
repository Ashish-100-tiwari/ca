-- Phase 1 initial schema.
--
-- Design rules, all of which exist because of a specific failure mode:
--
--  * Every tenant-scoped table carries tenant_id and every foreign key that points at
--    another tenant-scoped row is COMPOSITE, including tenant_id. A plain
--    `client_id REFERENCES clients(id)` would happily let tenant A's document point at
--    tenant B's client, and no amount of application care prevents it.
--  * Dates that drive scheduling are real `date` columns, not text. Phase 0 compared
--    'YYYY-MM-DD' strings after slicing, so '20/09/2026' silently never fired.
--  * Counters default to 0, not NULL, so `attempts + 1` cannot produce NULL.
--  * Status columns are CHECK-constrained text rather than PG enums: adding a value
--    later is an ALTER of the constraint instead of a type migration.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE schema_migrations (
  filename    text PRIMARY KEY,
  sha256      text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- Sets updated_at on UPDATE. Attached only to tables the API mutates in place.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------- tenants

CREATE TABLE tenants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_name      text NOT NULL CHECK (length(btrim(firm_name)) > 0),
  timezone       text NOT NULL DEFAULT 'Asia/Kolkata',
  plan           text NOT NULL DEFAULT 'phase0' CHECK (plan IN ('phase0', 'starter', 'pro')),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'closed')),
  partner_email  text NOT NULL CHECK (partner_email LIKE '%_@_%._%'),
  from_email     text NOT NULL CHECK (from_email LIKE '%_@_%._%'),
  daily_send_cap integer NOT NULL DEFAULT 300 CHECK (daily_send_cap BETWEEN 1 AND 2000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER tenants_updated_at BEFORE UPDATE ON tenants
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------- credential vault storage

-- One wrapped data-encryption key per tenant per version. The key material here is
-- useless without the master key, which never touches the database.
CREATE TABLE tenant_data_keys (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_version  integer NOT NULL CHECK (key_version > 0),
  wrapped_key  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  retired_at   timestamptz,
  PRIMARY KEY (tenant_id, key_version)
);

CREATE TABLE tenant_credentials (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('gmail_smtp', 'gmail_imap', 'ai_key')),
  key_version  integer NOT NULL,
  ciphertext   text NOT NULL,
  -- Non-secret companions to the secret: host, port, username. NEVER the password.
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  rotated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind),
  FOREIGN KEY (tenant_id, key_version)
    REFERENCES tenant_data_keys (tenant_id, key_version) ON DELETE RESTRICT
);

-- ---------------------------------------------------------------- clients

CREATE TABLE clients (
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- the firm's own reference, e.g. CL-001; unique within the tenant, not globally
  client_ref  text NOT NULL CHECK (length(btrim(client_ref)) > 0),
  name        text NOT NULL CHECK (length(btrim(name)) > 0),
  email       text NOT NULL CHECK (email LIKE '%_@_%._%'),
  phone       text,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  -- the target of every composite FK below
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, client_ref)
);

CREATE INDEX clients_tenant_email_idx ON clients (tenant_id, lower(email));

CREATE TRIGGER clients_updated_at BEFORE UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- documents

CREATE TABLE documents (
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  client_id        uuid NOT NULL,
  compliance_type  text NOT NULL,
  name             text NOT NULL CHECK (length(btrim(name)) > 0),
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'received', 'stalled', 'cancelled')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  requested_at     timestamptz NOT NULL DEFAULT now(),
  last_followup_at timestamptz,
  received_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id) ON DELETE CASCADE,
  -- a received document must record when, and a pending one must not
  CHECK ((status = 'received') = (received_at IS NOT NULL))
);

CREATE INDEX documents_due_idx ON documents (tenant_id, status, last_followup_at)
  WHERE status = 'pending';

CREATE TRIGGER documents_updated_at BEFORE UPDATE ON documents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------- compliance_items

CREATE TABLE compliance_items (
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  client_id      uuid NOT NULL,
  filing_type    text NOT NULL CHECK (length(btrim(filing_type)) > 0),
  period         text NOT NULL,          -- e.g. '2026-08', 'FY2025-26'
  due_date       date NOT NULL,
  status         text NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'filed', 'waived')),
  reminder_count integer NOT NULL DEFAULT 0 CHECK (reminder_count >= 0),
  last_reminder_at timestamptz,
  filed_at       timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, client_id, filing_type, period),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX compliance_due_idx ON compliance_items (tenant_id, due_date)
  WHERE status = 'open';

CREATE TRIGGER compliance_items_updated_at BEFORE UPDATE ON compliance_items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- invoices

CREATE TABLE invoices (
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  client_id      uuid NOT NULL,
  invoice_ref    text NOT NULL CHECK (length(btrim(invoice_ref)) > 0),
  -- money as numeric, never float
  amount         numeric(14, 2) NOT NULL CHECK (amount >= 0),
  currency       char(3) NOT NULL DEFAULT 'INR',
  due_date       date NOT NULL,
  status         text NOT NULL DEFAULT 'unpaid'
                   CHECK (status IN ('unpaid', 'paid', 'written_off')),
  reminder_count integer NOT NULL DEFAULT 0 CHECK (reminder_count >= 0),
  last_reminder_at timestamptz,
  escalated      boolean NOT NULL DEFAULT false,
  paid_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, invoice_ref),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id) ON DELETE CASCADE,
  CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);

CREATE INDEX invoices_due_idx ON invoices (tenant_id, due_date) WHERE status = 'unpaid';

CREATE TRIGGER invoices_updated_at BEFORE UPDATE ON invoices
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- leads

CREATE TABLE leads (
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           text,
  email          text NOT NULL CHECK (email LIKE '%_@_%._%'),
  phone          text,
  source         text NOT NULL DEFAULT 'email' CHECK (source IN ('email', 'website', 'manual')),
  requirement    text,
  business_type  text,
  urgency        text CHECK (urgency IS NULL OR urgency IN ('low', 'medium', 'high')),
  score          integer CHECK (score IS NULL OR score BETWEEN 0 AND 100),
  status         text NOT NULL DEFAULT 'new'
                   CHECK (status IN ('new', 'qualifying', 'converted', 'lost', 'cold_closed')),
  followup_date  date,
  attempts       integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  notes          text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id)
);

-- One open lead per address per tenant. Phase 0 matched leads on `phone`, which is
-- blank for every email lead, so they all overwrote each other; a partial unique
-- index on the address is the fix that actually holds.
CREATE UNIQUE INDEX leads_open_email_idx ON leads (tenant_id, lower(email))
  WHERE status IN ('new', 'qualifying');

CREATE INDEX leads_followup_idx ON leads (tenant_id, followup_date)
  WHERE status IN ('new', 'qualifying');

CREATE TRIGGER leads_updated_at BEFORE UPDATE ON leads
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- messages

-- Audit log of everything sent and received, and the threading state Phase 2 needs.
CREATE TABLE messages (
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  direction    text NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  contact      text NOT NULL,
  subject      text,
  body         text,
  -- what this message is about: 'document:<uuid>', 'invoice:<uuid>', 'lead:<uuid>'
  entity_ref   text,
  message_id   text,
  in_reply_to  text,
  thread_id    text,
  status       text NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'sent', 'failed', 'received', 'skipped')),
  error        text,
  sent_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id)
);

-- IMAP hands you the same message more than once; this is the dedupe key.
CREATE UNIQUE INDEX messages_message_id_idx ON messages (tenant_id, message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX messages_thread_idx ON messages (tenant_id, thread_id)
  WHERE thread_id IS NOT NULL;
CREATE INDEX messages_entity_idx ON messages (tenant_id, entity_ref)
  WHERE entity_ref IS NOT NULL;
-- supports the per-tenant daily send cap
CREATE INDEX messages_sent_at_idx ON messages (tenant_id, sent_at)
  WHERE direction = 'outbound' AND status = 'sent';

-- ---------------------------------------------------------------- job_runs

-- The single most important table in the schema. One row per (thing, stage, day);
-- the UNIQUE constraint is what stops a retry, a double-scheduled worker or a
-- restart mid-batch from emailing a client the same reminder twice.
CREATE TABLE job_runs (
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind        text NOT NULL,        -- 'compliance_reminder', 'document_followup', ...
  entity_ref  text NOT NULL,
  stage       text NOT NULL,        -- 'friendly_7d', 'urgent_1d', 'followup_3', ...
  run_date    date NOT NULL,
  status      text NOT NULL DEFAULT 'claimed'
                CHECK (status IN ('claimed', 'sent', 'failed', 'skipped')),
  detail      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, kind, entity_ref, stage, run_date)
);

-- ---------------------------------------------------------------- errors

CREATE TABLE errors (
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id    uuid REFERENCES tenants(id) ON DELETE CASCADE,  -- NULL = platform-level
  source       text NOT NULL,
  message      text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);

CREATE INDEX errors_recent_idx ON errors (tenant_id, occurred_at DESC);
