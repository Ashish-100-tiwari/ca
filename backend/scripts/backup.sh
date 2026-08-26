#!/usr/bin/env bash
#
# Nightly backup. Writes a verified, checksummed pg_dump to $BACKUP_DIR and prunes old
# ones.
#
#   sudo -u postgres ./scripts/backup.sh
#   BACKUP_DIR=/var/backups/ca RETAIN_DAYS=30 ./scripts/backup.sh
#
# Connection details come from the standard libpq environment (PGHOST, PGPORT, PGUSER,
# PGPASSWORD); DB_NAME picks the database. Run it from the postgres user's crontab:
#   15 2 * * *  cd /srv/ca/backend && ./scripts/backup.sh >> /var/log/ca-backup.log 2>&1
#
# Two things about this that are not obvious:
#
# It must run as a superuser, not as ca_owner. Every table has FORCE ROW LEVEL SECURITY,
# which removes the owner's usual exemption from its own policies. pg_dump sets
# `row_security = off` and then errors out if the connected role cannot actually bypass
# RLS — so a dump taken as ca_owner fails, and a dump taken as ca_app would silently
# contain nothing. Superuser (or any BYPASSRLS role with full table privileges) is the
# only correct choice, and this is the price of enforcing isolation in the database.
#
# The dump is useless on its own for credentials. Gmail app passwords are stored wrapped
# by CA_MASTER_KEY, which is in .env and deliberately not in the database. A restore
# without that key gives you every client, invoice and reminder back, and every tenant
# has to re-enter their app password. So this script refuses to run until the operator
# has confirmed the key is backed up elsewhere.

set -euo pipefail

DB_NAME="${DB_NAME:-ca}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETAIN_DAYS="${RETAIN_DAYS:-14}"
KEY_BACKUP_MARKER="${KEY_BACKUP_MARKER:-$BACKUP_DIR/.master-key-is-backed-up}"

cd "$(dirname "$0")/.."

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
note() { printf '  %s\n' "$*"; }

command -v psql >/dev/null || die "psql is not on PATH"
command -v pg_dump >/dev/null || die "pg_dump is not on PATH"
command -v pg_restore >/dev/null || die "pg_restore is not on PATH"
command -v sha256sum >/dev/null || die "sha256sum is not on PATH"

mkdir -p "$BACKUP_DIR"

if [ ! -e "$KEY_BACKUP_MARKER" ]; then
  cat >&2 <<MSG
error: CA_MASTER_KEY has not been confirmed as backed up.

  This dump will contain every client, invoice, document and reminder — but the Gmail
  app passwords in it are encrypted with CA_MASTER_KEY from .env, which is not in the
  database. Lose that key and the data restores fine while every tenant has to re-enter
  their credentials.

  Copy CA_MASTER_KEY somewhere off this host (password manager, sealed envelope, another
  provider's secret store), then:

    touch $KEY_BACKUP_MARKER

MSG
  exit 1
fi

# ------------------------------------------------------------------ the dump

# UTC and second-resolution, so filenames sort chronologically as plain strings.
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$BACKUP_DIR/$DB_NAME-$stamp.dump"

printf 'Dumping %s...\n' "$DB_NAME"
umask 077
# A dump as ca_owner or ca_app fails or comes back empty (see the header). Checking the
# role here turns that into a clear message at 2am instead of a pg_dump RLS error.
super="$(psql -qtAX -d "$DB_NAME" -c \
  'select usesuper from pg_user where usename = current_user')" \
  || die "cannot connect to $DB_NAME. Try: sudo -u postgres $0"
[ "$super" = "t" ] || die "connected as a non-superuser; FORCE ROW LEVEL SECURITY makes
  pg_dump fail or return nothing. Try: sudo -u postgres $0"

pg_dump --dbname="$DB_NAME" --format=custom --compress=6 --file="$target"

# Roles are cluster-level, not database-level, so pg_dump does not contain them. Without
# this file a restore into a *fresh* cluster has no ca_app for anything to be owned by.
roles="$BACKUP_DIR/roles-$stamp.sql"
if pg_dumpall --roles-only --no-role-passwords > "$roles" 2>/dev/null; then
  note "$(basename "$roles") ($(wc -c < "$roles") bytes; passwords excluded on purpose —
       they are in .env, and a backup that carries both is a single point of compromise)"
else
  rm -f "$roles"
  note "could not dump roles (needs superuser); recreate them with bootstrap.sh instead"
fi

# ---------------------------------------------------------------- verify it

# The failure this catches is the common one: a dump truncated by a full disk or a
# connection dropped mid-write. It looks like a perfectly good file until restore night.
# pg_restore --list parses the whole archive's table of contents.
if ! pg_restore --list "$target" > /dev/null 2>&1; then
  rm -f "$target"
  die "the dump did not parse and has been deleted — treat this backup run as failed"
fi

entries="$(pg_restore --list "$target" | grep -c 'TABLE DATA' || true)"
[ "$entries" -ge 11 ] || die "only $entries tables in the dump; expected at least 11"

sha256sum "$target" > "$target.sha256"
note "$(basename "$target") ($(du -h "$target" | cut -f1)), $entries tables, checksummed"

# -------------------------------------------------------------------- prune

# Deletes only files this script's own naming scheme produced, and only after a
# successful new backup, so a failing run never reduces the number of copies on disk.
pruned=0
while IFS= read -r old; do
  rm -f "$old" "$old.sha256"
  pruned=$((pruned + 1))
done < <(find "$BACKUP_DIR" -maxdepth 1 -name "$DB_NAME-*.dump" -type f \
           -mtime "+$RETAIN_DAYS" -print)
find "$BACKUP_DIR" -maxdepth 1 -name 'roles-*.sql' -type f -mtime "+$RETAIN_DAYS" -delete
[ "$pruned" -gt 0 ] && note "pruned $pruned backup(s) older than $RETAIN_DAYS days"

kept="$(find "$BACKUP_DIR" -maxdepth 1 -name "$DB_NAME-*.dump" -type f | wc -l)"
printf 'Backup complete. %s copies retained in %s\n' "$kept" "$BACKUP_DIR"

# A backup nobody has restored is a hypothesis. scripts/RESTORE_DRILL.md is the
# rehearsal, and Phase 1 is not finished until it has been run once.
