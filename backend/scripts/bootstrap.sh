#!/usr/bin/env bash
#
# One-time provisioning of a Phase 1 database: the cluster objects, the three roles,
# their passwords, the migrations, and a .env with the connection strings.
#
#   ./scripts/bootstrap.sh                       # connects as the local superuser
#   SUPERUSER_URL=postgres://... ./scripts/bootstrap.sh
#
# Why three roles rather than one, in the order they matter:
#
#   ca_owner  owns the database and every table. Runs migrations. CREATEROLE so a later
#             migration can add a role. Never used by the application: it owns the
#             tables, and FORCE ROW LEVEL SECURITY notwithstanding, an owner is the wrong
#             thing to hand a web process.
#   ca_app    the runtime role. NOBYPASSRLS, not the owner, no DDL rights. Every tenant
#             query goes through this. If this role is compromised the attacker still
#             cannot read across tenants without also setting app.tenant_id, and cannot
#             alter a policy at all.
#   ca_admin  BYPASSRLS. Tenant provisioning and the Sheet importer only. Deliberately
#             separate so `grep DATABASE_ADMIN_URL` finds every cross-tenant code path.
#
# Roles are created here, as superuser, rather than by migration 0002: granting
# BYPASSRLS requires superuser, and CREATEROLE cannot do it. 0002's CREATE ROLE block is
# the fallback for a single-superuser development cluster.
#
# Requires PostgreSQL 15 or newer. 0002 runs `REVOKE CREATE ON SCHEMA public FROM
# PUBLIC`, which needs the public schema to be owned by pg_database_owner — true from 15
# onward. pgcrypto also became a trusted extension in 13, so the database owner can
# install it without superuser.

set -euo pipefail

DB_NAME="${DB_NAME:-ca}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-5432}"
ENV_FILE="${ENV_FILE:-.env}"

cd "$(dirname "$0")/.."

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
note() { printf '  %s\n' "$*"; }

command -v psql >/dev/null || die "psql is not on PATH (install postgresql-client)"
command -v openssl >/dev/null || die "openssl is not on PATH"
command -v node >/dev/null || die "node is not on PATH"

# psql as the superuser. SUPERUSER_URL if given, otherwise whatever the local libpq
# environment points at — on a stock Debian/Ubuntu install that is `sudo -u postgres`.
psu() {
  if [ -n "${SUPERUSER_URL:-}" ]; then
    psql "$SUPERUSER_URL" -v ON_ERROR_STOP=1 -qtAX "$@"
  else
    psql -v ON_ERROR_STOP=1 -qtAX "$@"
  fi
}

# ------------------------------------------------------------------ preflight

printf 'Checking the cluster...\n'

server_version="$(psu -c 'show server_version_num')" \
  || die "cannot connect as a superuser. Try: SUPERUSER_URL=postgres://postgres@localhost/postgres $0"
[ "$server_version" -ge 150000 ] \
  || die "PostgreSQL 15+ required, found $server_version (see the header of this script)"
note "PostgreSQL $server_version, connected"

is_superuser="$(psu -c 'select usesuper from pg_user where usename = current_user')"
[ "$is_superuser" = "t" ] || die "the connected role is not a superuser; BYPASSRLS cannot be granted"

# The new database inherits the cluster's encoding and locale, so the cluster's has to be
# right. lower(email) backs the one-open-lead-per-address unique index; under a C ctype it
# would not case-fold a non-ASCII domain, and two rows that should collide would not.
encoding="$(psu -c "select pg_encoding_to_char(encoding) from pg_database where datname = 'template1'")"
[ "$encoding" = "UTF8" ] || die "this cluster's template1 encoding is $encoding, not UTF8.
  Re-initdb with --encoding=UTF8 --locale=C.UTF-8, or create $DB_NAME by hand from
  template0 with a UTF8 encoding and point this script at it."
note "template1 encoding is UTF8"

# Refusing to touch an existing install is the whole safety story of this script. The
# irreversible mistake is regenerating CA_MASTER_KEY over a database that already holds
# credentials: every stored Gmail app password becomes undecryptable and every tenant has
# to re-enter theirs. So an existing .env is a hard stop, not a prompt.
[ -e "$ENV_FILE" ] && die "$ENV_FILE already exists. Bootstrap is a one-time operation;
  regenerating CA_MASTER_KEY would orphan every credential already in the vault.
  To add a fresh environment, set ENV_FILE=.env.staging and DB_NAME accordingly."

db_exists="$(psu -c "select 1 from pg_database where datname = '$DB_NAME'")"
[ -n "$db_exists" ] && die "database $DB_NAME already exists. Drop it, or set DB_NAME."

for role in ca_owner ca_app ca_admin; do
  existing="$(psu -c "select 1 from pg_roles where rolname = '$role'")"
  [ -n "$existing" ] && die "role $role already exists in this cluster.
  It probably belongs to another install sharing the cluster. Either reuse that install's
  roles by writing $ENV_FILE by hand, or drop the roles first."
done

# --------------------------------------------------------------- secrets

# hex, so the passwords are safe to embed in a connection URI with no escaping.
owner_pw="$(openssl rand -hex 24)"
app_pw="$(openssl rand -hex 24)"
admin_pw="$(openssl rand -hex 24)"

# Written with a restrictive umask before anything is put in it, so there is no window in
# which the master key sits in a world-readable file.
umask 077
: > "$ENV_FILE"

# ------------------------------------------------------------------- roles

printf 'Creating roles and database...\n'

# Passwords go over stdin, not argv: argv is visible to every user on the box via ps.
# They still reach the server log if log_statement = 'all'; on a shared or managed
# cluster, rotate them afterwards with \password.
psu -f - <<SQL
CREATE ROLE ca_owner LOGIN CREATEROLE PASSWORD '$owner_pw';
CREATE ROLE ca_app   LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '$app_pw';
CREATE ROLE ca_admin LOGIN BYPASSRLS   NOCREATEDB NOCREATEROLE PASSWORD '$admin_pw';
CREATE DATABASE $DB_NAME OWNER ca_owner;
REVOKE ALL ON DATABASE $DB_NAME FROM PUBLIC;
GRANT CONNECT ON DATABASE $DB_NAME TO ca_owner, ca_app, ca_admin;
SQL
note "ca_owner, ca_app, ca_admin created; database $DB_NAME owned by ca_owner"

# ---------------------------------------------------------------- env file

url() { printf 'postgres://%s:%s@%s:%s/%s' "$1" "$2" "$DB_HOST" "$DB_PORT" "$DB_NAME"; }

{
  printf '# Generated by scripts/bootstrap.sh. Contains live secrets — never commit it.\n'
  printf '# CA_MASTER_KEY has no recovery path: back it up somewhere other than this host\n'
  printf '# and somewhere other than the database it protects.\n\n'
  printf 'DATABASE_URL=%s\n' "$(url ca_app "$app_pw")"
  printf 'DATABASE_ADMIN_URL=%s\n' "$(url ca_admin "$admin_pw")"
  printf 'DATABASE_MIGRATE_URL=%s\n' "$(url ca_owner "$owner_pw")"
  printf 'DATABASE_SSL=off\n'
  printf 'DATABASE_POOL_MAX=10\n\n'
  printf 'HOST=127.0.0.1\n'
  printf 'PORT=3000\n'
  printf 'LOG_LEVEL=info\n'
  printf 'NODE_ENV=production\n\n'
  node src/vault/keygen.ts
} >> "$ENV_FILE"
chmod 600 "$ENV_FILE"
note "$ENV_FILE written (mode 600)"

# --------------------------------------------------------------- migrations

printf 'Applying migrations...\n'
node --env-file="$ENV_FILE" src/db/migrate.ts

# ----------------------------------------------------------------- verify

# The check that matters: prove ca_app cannot see across tenants before anyone trusts it
# with data. A green boot here is the difference between isolation being designed and
# isolation being in force.
printf 'Verifying tenant isolation as ca_app...\n'
node --env-file="$ENV_FILE" --input-type=module -e '
  const { verifyIsolation, closePools } = await import("./src/db/client.ts");
  const report = await verifyIsolation();
  await closePools();
  console.log("  role %s, BYPASSRLS %s", report.role, report.bypassesRls);
  if (!report.ok) {
    for (const problem of report.problems) console.error("  - " + problem);
    process.exit(1);
  }
  console.log("  isolation enforced by the database");
'

cat <<'DONE'

Done. Next:
  1. Back up CA_MASTER_KEY from .env to somewhere that is not this machine.
  2. Add a nightly backup:  scripts/backup.sh  (see scripts/RESTORE_DRILL.md)
  3. Rehearse a restore before the first real customer. Phase 1 is not finished
     until that drill has been done once.
  4. npm run serve
DONE
