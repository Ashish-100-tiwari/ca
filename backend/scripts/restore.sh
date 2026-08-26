#!/usr/bin/env bash
#
# Restores a backup, by default into a scratch database so the drill is non-destructive.
#
#   sudo -u postgres ./scripts/restore.sh backups/ca-20260823T021500Z.dump
#   ./scripts/restore.sh backups/ca-...dump --into ca_restore_check
#   ./scripts/restore.sh backups/ca-...dump --into ca --i-mean-it ca
#
# The default target is `${DB_NAME}_restore_test`, never the live database. Overwriting
# production is possible but requires naming it twice, because the situation this script
# gets used in — 2am, something is wrong, everyone is guessing — is exactly the situation
# where `restore.sh live.dump` gets typed at the wrong database.
#
# Connection details come from the standard libpq environment (PGHOST, PGPORT, PGUSER,
# PGPASSWORD), not from a URL, because this script has to talk to two databases — the
# maintenance one and the restored copy — and with libpq variables that is just `-d`.
#
# It needs a superuser for the same reason backup.sh does: every table has FORCE ROW
# LEVEL SECURITY, so ca_owner cannot restore its own tables' data.

set -euo pipefail

DB_NAME="${DB_NAME:-ca}"
MAINTENANCE_DB="${MAINTENANCE_DB:-postgres}"

cd "$(dirname "$0")/.."

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
note() { printf '  %s\n' "$*"; }

dump=""
into="${DB_NAME}_restore_test"
confirmed=""
while [ $# -gt 0 ]; do
  case "$1" in
    --into) into="${2:-}"; shift 2 ;;
    --i-mean-it) confirmed="${2:-}"; shift 2 ;;
    -*) die "unknown option $1" ;;
    *) dump="$1"; shift ;;
  esac
done

[ -n "$dump" ] || die "usage: $0 <dump-file> [--into <database>] [--i-mean-it <database>]"
[ -f "$dump" ] || die "$dump does not exist"
[ -n "$into" ] || die "--into needs a database name"
case "$into" in
  *[!a-zA-Z0-9_]*) die "refusing '$into' as a database name; letters, digits and _ only" ;;
esac

command -v psql >/dev/null || die "psql is not on PATH"
command -v pg_restore >/dev/null || die "pg_restore is not on PATH"

pg() { psql -v ON_ERROR_STOP=1 -qtAX "$@"; }

if [ "$into" = "$DB_NAME" ] && [ "$confirmed" != "$DB_NAME" ]; then
  die "refusing to restore over the live database $DB_NAME.
  This drops it and everything in it. If that is genuinely what you want:
    $0 $dump --into $DB_NAME --i-mean-it $DB_NAME"
fi

super="$(pg -d "$MAINTENANCE_DB" -c 'select usesuper from pg_user where usename = current_user')" \
  || die "cannot connect to $MAINTENANCE_DB. Try: sudo -u postgres $0 $dump"
[ "$super" = "t" ] || die "the connected role is not a superuser; it cannot restore
  tables that have FORCE ROW LEVEL SECURITY set. Try: sudo -u postgres $0 $dump"

# --------------------------------------------------------------- integrity

if [ -f "$dump.sha256" ]; then
  # The checksum was written next to the dump, so this catches bit-rot and truncation,
  # not a determined tamperer. That is the failure that actually happens.
  sha256sum --check --status "$dump.sha256" \
    || die "checksum mismatch: $dump is corrupt or was modified. Use an older backup."
  note "checksum verified"
else
  note "no $dump.sha256 alongside the dump; integrity unverified"
fi

pg_restore --list "$dump" > /dev/null || die "$dump is not a readable pg_dump archive"

# ----------------------------------------------------------------- restore

printf 'Restoring %s into %s...\n' "$(basename "$dump")" "$into"

pg -d "$MAINTENANCE_DB" <<SQL
DROP DATABASE IF EXISTS $into WITH (FORCE);
CREATE DATABASE $into OWNER ca_owner;
REVOKE ALL ON DATABASE $into FROM PUBLIC;
SQL

# Database-level CONNECT is a cluster property, not something pg_dump carries — the dump is
# database-scoped. Without this the restore verifies perfectly (this script connects as a
# superuser) and then the application cannot log in, which during a real recovery reads as
# a second, unrelated fault. Skips roles that do not exist yet on a fresh cluster.
pg -d "$MAINTENANCE_DB" <<SQL
DO \$\$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['ca_owner', 'ca_app', 'ca_admin'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', '$into', r);
    END IF;
  END LOOP;
END
\$\$;
SQL

# --single-transaction with --exit-on-error, so the outcome is either a complete database
# or none. A half-restored one is the dangerous case: it looks populated and is missing a
# table nobody notices until a reminder run fails.
pg_restore --dbname="$into" --single-transaction --exit-on-error "$dump"
note "data restored"

# ------------------------------------------------------------------ verify

# A restore that completes is not a restore that worked. These questions are asked of the
# restored copy, never of the original.
printf 'Verifying the restored copy...\n'

psql -v ON_ERROR_STOP=1 -X -d "$into" <<'SQL'
\echo '-- row counts'
SELECT 'tenants' AS relation, count(*) FROM tenants
UNION ALL SELECT 'clients', count(*) FROM clients
UNION ALL SELECT 'compliance_items', count(*) FROM compliance_items
UNION ALL SELECT 'documents', count(*) FROM documents
UNION ALL SELECT 'invoices', count(*) FROM invoices
UNION ALL SELECT 'leads', count(*) FROM leads
UNION ALL SELECT 'messages', count(*) FROM messages
UNION ALL SELECT 'job_runs', count(*) FROM job_runs
UNION ALL SELECT 'tenant_credentials', count(*) FROM tenant_credentials
UNION ALL SELECT 'tenant_data_keys', count(*) FROM tenant_data_keys
ORDER BY 1;

\echo '-- migration history'
SELECT filename, applied_at FROM schema_migrations ORDER BY filename;
SQL

# RLS survives pg_restore, but "survives" is an assumption until checked. A restored
# database with the policies missing looks completely healthy and serves every tenant's
# data to every tenant on the first request.
unforced="$(pg -d "$into" -c "
  select coalesce(string_agg(c.relname, ', ' order by c.relname), '')
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
     and c.relname <> 'schema_migrations'
     and not (c.relrowsecurity and c.relforcerowsecurity)")"
[ -z "$unforced" ] || die "row-level security did not survive the restore on: $unforced
  Do not point the application at $into. Re-apply 0002_rls.sql first."
note "row-level security enabled and forced on every table"

policies="$(pg -d "$into" -c "select count(*) from pg_policies where schemaname = 'public'")"
[ "$policies" -ge 12 ] || die "only $policies RLS policies in $into; expected at least 12"
note "$policies RLS policies present"

# Referential integrity across the composite tenant FKs. pg_restore rebuilds constraints
# rather than re-validating rows, so this asks the question directly.
orphans="$(pg -d "$into" -c "
  select count(*) from documents d
   where not exists (select 1 from clients c
                      where c.tenant_id = d.tenant_id and c.id = d.client_id)")"
[ "$orphans" = "0" ] || die "$orphans documents reference a client that is not in the restore"
note "no cross-tenant or dangling client references"

cat <<MSG

Restored into: $into

Before this copy can serve traffic:
  * If this is a fresh cluster, the roles came from roles-*.sql with no passwords.
    Set them to match .env:
      ALTER ROLE ca_app   PASSWORD '<the password inside DATABASE_URL>';
      ALTER ROLE ca_admin PASSWORD '<the password inside DATABASE_ADMIN_URL>';
      ALTER ROLE ca_owner PASSWORD '<the password inside DATABASE_MIGRATE_URL>';
  * Confirm CA_MASTER_KEY is the same key that was in use when the dump was taken.
    A different key means the client data is intact and every stored Gmail app password
    is not — tenants would have to re-enter them.
  * Point DATABASE_URL at $into and start the app. verifyIsolation() runs at boot and
    refuses to serve if isolation is not real.

Drop the scratch copy when the drill is done:
  psql -d $MAINTENANCE_DB -c 'DROP DATABASE $into'
MSG
