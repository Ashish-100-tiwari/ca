-- Phase 5: people. Until now the only caller was our own infrastructure.
--
-- Phases 1-4 authenticate with one shared bearer token and take the tenant from an X-Tenant-Id
-- header, which was the honest weight for a system whose only clients were the importer, the
-- email engine and the scheduler (see src/api/auth.ts). Phase 5 puts a browser in front of it,
-- and a browser belongs to a person: a partner who may approve an AI-drafted reply about a
-- client's tax position, or a member of staff who may not.
--
-- Two tables, and the interesting decisions are about where the tenant comes from.
--
-- ---------------------------------------------------------------------------- users
--
-- `email` is unique across the whole product, not per tenant, and that is a real trade-off taken
-- deliberately. Login is email plus password with no "which firm?" step, so the address has to
-- identify the row on its own; the cost is that one person cannot hold accounts at two firms
-- under one address, which for a CA employee moonlighting at a second practice means a second
-- address. The alternative — unique per tenant, plus a firm selector or a subdomain on the login
-- page — buys that rare case and charges every single login for it. Revisit if a firm asks.
--
-- Unique on `lower(email)` via a functional index rather than storing a normalised copy, because
-- the address a partner typed is the address that should appear in the audit log and in a
-- password-reset email. Case-insensitive matching is a login concern, not a display one.
--
-- `role` is two words and no more. 'partner' may approve messages that state a tax position and
-- may manage users; 'staff' may do everything operational — request documents, chase, mark
-- received. That split is the plan's professional-liability boundary and the reason the column
-- exists at all, so it is CHECK-constrained text like every other status here: adding 'admin'
-- later is an ALTER of a constraint, not a type migration (0001's fourth design rule).
--
-- `status` separate from deleting the row, because a user who has left the firm is still the
-- author of two years of sent mail and the audit log has to keep naming them.
--
-- No password reset tokens yet, and no invitations. Both need the email engine to send to a
-- person rather than a client, which is a Phase 5 slice of its own; until then a partner is
-- created by the provisioning route and staff are created by a partner, both setting a password
-- directly. Recorded here so the omission reads as a decision.
--
-- --------------------------------------------------------------------------- sessions
--
-- Opaque tokens in the database, not JWTs. The whole tenancy argument of this system is decision
-- 1 — Postgres decides, the application does not — and a signed claim the application unpacks
-- and believes is the opposite of that. It also cannot be revoked: suspending a user would leave
-- them logged in until their token expired. One indexed read per request is the price, and it
-- buys immediate revocation and a real answer to "who was logged in on the 14th?".
--
-- `token_hash` is SHA-256 of the token; the token itself is never stored, so a database backup
-- is not a stack of live logins. SHA-256 rather than scrypt because the input is 32 bytes of
-- CSPRNG output — there is no dictionary to attack, so stretching buys nothing and would put a
-- 50ms hash on every request. This is the same reasoning as the vault's, in the other direction.
--
-- `tenant_id` on this table is what lets session validation run as `ca_app` under RLS instead of
-- as `ca_admin`. The cookie is `<tenant uuid>.<token>`, the uuid is a routing hint and not a
-- claim, and the lookup is `token_hash = $1` inside a transaction already fenced to that tenant:
-- a real token with an edited tenant matches no visible row. Without the column the only way to
-- find a token is a cross-tenant scan, which would mean BYPASSRLS on the hot path of every
-- request — and the README's promise that `grep DATABASE_ADMIN_URL` locates every cross-tenant
-- code path would still be true and no longer worth anything. See src/auth/sessions.ts.
--
-- The composite FK (tenant_id, user_id) -> users (tenant_id, id) is 0001's first design rule
-- applied here: it makes a session pointing at another tenant's user unrepresentable, rather
-- than merely unlikely.
--
-- `expires_at` is the sliding idle deadline and is moved forward as the user works.
-- `created_at` is what bounds the absolute lifetime, and nothing moves it — so a stolen token
-- kept warm by an attacker's own traffic still dies thirty days after it was issued.
-- `revoked_at` rather than a DELETE, so logout is a fact the audit log can show.

CREATE TABLE users (
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  email          text NOT NULL CHECK (email = btrim(email) AND position('@' in email) > 1),
  password_hash  text NOT NULL,
  name           text CHECK (name IS NULL OR length(btrim(name)) > 0),
  role           text NOT NULL DEFAULT 'staff' CHECK (role IN ('partner', 'staff')),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE
);

-- Global, and case-insensitive: see the note above. This is the index the login lookup uses.
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

-- The user list for one firm, which is the admin screen's only query.
CREATE INDEX users_tenant_idx ON users (tenant_id, lower(email));

CREATE TABLE sessions (
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  user_id      uuid NOT NULL,
  token_hash   text NOT NULL,
  user_agent   text,
  ip           text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  PRIMARY KEY (id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE,
  -- A session that expired before it was created is a clock or a caller bug, and it would be
  -- invisible: the row simply never authenticates. Caught at write time instead.
  CHECK (expires_at > created_at)
);

-- Unique globally rather than per tenant. A token is 32 random bytes so a collision is not a
-- practical concern; the constraint is here to make one a loud error instead of two firms
-- sharing a login, which is the failure that would matter.
CREATE UNIQUE INDEX sessions_token_hash_key ON sessions (token_hash);

-- Revoking every session a user has, on suspension or a password change.
CREATE INDEX sessions_user_idx ON sessions (tenant_id, user_id) WHERE revoked_at IS NULL;

-- The housekeeping sweep. Partial, because rows already revoked are found by the index above.
CREATE INDEX sessions_expiry_idx ON sessions (expires_at) WHERE revoked_at IS NULL;

-- ------------------------------------------------------------------------ RLS
--
-- The uniform policy from 0002, applied to both tables. Repeated literally rather than by
-- extending 0002's DO block, because migrations are append-only: 0002 has run everywhere and
-- editing it would fail the recorded-hash check in src/db/migrate.ts by design.

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_tenant_isolation ON users FOR ALL
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY sessions_tenant_isolation ON sessions FOR ALL
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT, UPDATE, DELETE ON users TO ca_app, ca_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO ca_app, ca_admin;

COMMENT ON TABLE users IS
  'A person who logs in, scoped to one firm. email is unique product-wide (not per tenant) '
  'because login has no firm selector — see 0007.';

COMMENT ON COLUMN users.role IS
  'partner | staff. Only a partner may approve a message stating a tax position, or manage '
  'users. The professional-liability boundary the approval queue enforces.';

COMMENT ON COLUMN sessions.tenant_id IS
  'Denormalised from users so session lookup runs under RLS as ca_app rather than needing '
  'BYPASSRLS on every request. The cookie carries it as a routing hint, not as a claim.';

COMMENT ON COLUMN sessions.created_at IS
  'Never moved. expires_at slides forward with activity; this is what bounds the absolute '
  'lifetime, so a token kept warm by an attacker still dies.';
