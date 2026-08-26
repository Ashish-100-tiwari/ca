-- Row-level security. Tenant isolation is enforced *by Postgres*, so an application
-- bug — a forgotten `WHERE tenant_id = ?` — leaks nothing.
--
-- How it works: every request opens a transaction, runs
-- `SET LOCAL app.tenant_id = '<uuid>'`, and does its work. The policies below compare
-- tenant_id against that setting. If the setting is absent the helper returns NULL and
-- `tenant_id = NULL` is NULL, so *no rows match* — it fails closed, which is the only
-- acceptable direction to fail in.
--
-- Two roles, and the distinction matters:
--   ca_app    the runtime role. NOT the table owner, no BYPASSRLS. Policies apply.
--   ca_admin  BYPASSRLS, for the handful of genuinely cross-tenant operations
--             (provisioning a tenant, the Sheet importer, platform error logging).
--
-- FORCE ROW LEVEL SECURITY is set as well. Table owners normally bypass their own
-- policies, so without FORCE, deploying the app with the owner's credentials would
-- silently disable every policy here and nothing would look wrong.
--
-- Consequence to remember: a later migration that backfills data must either run as
-- ca_admin or set app.tenant_id first, because the owner is no longer exempt.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ca_app') THEN
    -- No password on purpose. The operator sets it at deploy time (see bootstrap.sh);
    -- a role with no password cannot authenticate, which is the safe default.
    CREATE ROLE ca_app LOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ca_admin') THEN
    CREATE ROLE ca_admin LOGIN BYPASSRLS;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION app_current_tenant() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

COMMENT ON FUNCTION app_current_tenant() IS
  'Tenant of the current transaction, from SET LOCAL app.tenant_id. NULL when unset, '
  'which makes every RLS policy match zero rows.';

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ca_app, ca_admin;

-- ---------------------------------------------------------------- tenants
-- A tenant session may read and update its own row, never create or delete one.

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenants_self_select ON tenants FOR SELECT
  USING (id = app_current_tenant());
CREATE POLICY tenants_self_update ON tenants FOR UPDATE
  USING (id = app_current_tenant())
  WITH CHECK (id = app_current_tenant());

GRANT SELECT, UPDATE ON tenants TO ca_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants TO ca_admin;

-- --------------------------------------------- tenant-scoped tables, uniformly

DO $$
DECLARE
  t text;
  -- errors is deliberately absent: it needs a different policy (nullable tenant_id).
  tables text[] := ARRAY[
    'tenant_data_keys', 'tenant_credentials', 'clients', 'documents',
    'compliance_items', 'invoices', 'leads', 'messages', 'job_runs'
  ];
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

-- The vault is append-and-rotate. Deleting a data key while a credential still
-- references it is already blocked by the FK; revoking DELETE makes the intent explicit
-- and stops an application bug from orphaning secrets.
REVOKE DELETE ON tenant_data_keys FROM ca_app;

-- ---------------------------------------------------------------- errors
-- tenant_id IS NULL means a platform-level error that belongs to no tenant. A tenant
-- session must see only its own, and must not be able to write a NULL-tenant row
-- (WITH CHECK rejects it) — those come from ca_admin.

ALTER TABLE errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE errors FORCE ROW LEVEL SECURITY;

CREATE POLICY errors_tenant_isolation ON errors FOR ALL
  USING (tenant_id = app_current_tenant())
  WITH CHECK (tenant_id = app_current_tenant());

GRANT SELECT, INSERT ON errors TO ca_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON errors TO ca_admin;

-- schema_migrations is intentionally ungranted: the runtime role cannot read or
-- rewrite migration history.
