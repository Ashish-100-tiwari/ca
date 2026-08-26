# Restore drill

Phase 1's exit criterion is not "backups are configured". It is "a restore has been
rehearsed once". Those are different claims, and only the second one is worth anything —
an untested backup is a hypothesis about a file.

Do this drill on the day the first firm's data lands in Postgres, and again whenever the
schema, the Postgres version or the host changes. It takes about fifteen minutes and it
is non-destructive: the default target is a scratch database, never the live one.

---

## Before you start

Have these three things. The drill exists to prove you do.

| Thing | Where it lives | What its absence costs |
| --- | --- | --- |
| A dump | `backups/ca-*.dump` | everything |
| `roles-*.sql` | next to the dump | roles must be recreated by hand on a new cluster |
| `CA_MASTER_KEY` | `.env`, **and** somewhere off this host | client data restores; every Gmail app password is unreadable and every tenant re-enters theirs |

The third row is the one people get wrong. The database backup does not contain the master
key on purpose — a single file holding both the ciphertext and the key that opens it is not
a backup, it is a copy of the plaintext. So the key has to be backed up separately, and
`backup.sh` refuses to run until you have said you did:

```sh
touch backups/.master-key-is-backed-up
```

---

## Step 1 — take a backup and read the output

```sh
sudo -u postgres ./scripts/backup.sh
```

Expect a dump, a `.sha256` sidecar, and a line naming the number of tables. `backup.sh`
runs `pg_restore --list` over its own output before declaring success, which catches the
common real failure: a dump truncated by a full disk, which is a perfectly ordinary-looking
file right up until the night you need it.

Note that this runs as a superuser, not as `ca_owner`. Every table is
`FORCE ROW LEVEL SECURITY`, which removes the owner's usual exemption from its own
policies; `pg_dump` sets `row_security = off` and then errors out if the connected role
cannot really bypass RLS. A dump attempted as `ca_owner` fails outright, and one attempted
as `ca_app` would come back with the schema and no rows. This is the operational price of
enforcing tenancy in the database instead of in the application, and it is worth paying.

## Step 2 — restore into a scratch database

```sh
sudo -u postgres ./scripts/restore.sh backups/ca-20260823T021500Z.dump
```

The script verifies the checksum, drops and recreates `ca_restore_test`, restores in a
single transaction, then answers four questions about the copy it just made:

1. **Row counts per table.** Compare them against the live database yourself — the script
   prints them, it cannot know what they should be.
2. **Migration history.** `schema_migrations` in the restored copy must list the same files
   as the live one.
3. **Is RLS still enabled and forced on every table?** Policies do survive `pg_restore`,
   but "do" is an assumption until it is checked, and a restored database with the policies
   missing looks completely healthy while serving every tenant's data to every tenant.
4. **Are there orphaned or cross-tenant references?** Asked directly of the rows, because
   `pg_restore` rebuilds constraints rather than re-validating data against them.

Any of those failing stops the script.

## Step 3 — prove the application can actually use it

A restore that satisfies `psql` still has not been shown to satisfy the app.

```sh
cp .env .env.drill
# edit .env.drill: point DATABASE_URL and DATABASE_ADMIN_URL at ca_restore_test
node --env-file=.env.drill src/api/server.ts
```

`verifyIsolation()` runs at boot and the process exits non-zero rather than serving if
isolation is not real. That check passing against the restored copy is the actual pass
condition for this drill.

Then read one credential back, which is the only way to confirm the master key in `.env`
still matches the one the ciphertext was written with:

```sh
curl -s -H "Authorization: Bearer $INTERNAL_API_TOKEN" \
     -H "X-Tenant-Id: <a tenant uuid>" \
     http://127.0.0.1:3000/v1/credentials
```

That endpoint returns metadata and key versions, never secrets. A `key_version` coming
back means the row is there; to prove it *decrypts*, send one real email from the restored
copy — that is the end-to-end test and there is no substitute for it.

## Step 4 — clean up and write down what happened

```sh
psql -d postgres -c 'DROP DATABASE ca_restore_test'
rm .env.drill
```

Then append a line to the log at the bottom of this file. Not ceremony: the useful number
is how long the restore took, because that is your recovery time objective, and the only
way to know it is to have measured it.

---

## Restoring for real

Same script, two extra arguments, and the live database is dropped first:

```sh
sudo -u postgres ./scripts/restore.sh backups/ca-....dump --into ca --i-mean-it ca
```

Naming the database twice is deliberate. Before you run it:

* **Stop the app.** A running worker against a half-restored database can send reminders
  based on stale `job_runs` rows. `job_runs` is what stops a client being emailed twice, so
  restoring it to an earlier state re-arms every reminder it had already recorded as sent.
* **Work out how much you are losing.** Anything between the dump's timestamp and now is
  gone. The dump filename is UTC.
* **Expect duplicate reminders for the window you rolled back.** Rows that recorded a send
  after the dump was taken no longer exist, so those sends can happen again. Decide whether
  to tell the affected firms before they notice.

On a brand-new cluster, first: `psql -f backups/roles-*.sql -d postgres`, then set the role
passwords to match `.env` — the roles dump deliberately excludes them so that one stolen
backup is not also a set of live credentials.

---

## One thing the first drill found

`CONNECT` on the restored database is not in the dump. `pg_dump` is database-scoped, and a
database-level `GRANT CONNECT` is a property of the *cluster's* catalog, so a restored copy
comes back owned by `ca_owner` with nothing else able to reach it. The restore verifies
fine — the script connects as a superuser — and then the application cannot log in at all.
On the scratch target that is a puzzling minute; in a real recovery it is the app refusing
to start while you are already down. Grant it before pointing anything at the copy:

```sh
psql -d postgres -c 'GRANT CONNECT ON DATABASE <target> TO ca_app, ca_admin, ca_owner'
```

`bootstrap.sh` does this for `ca`, which is why it never came up until a restore.

---

## Drill log

| Date | Postgres | Dump size | Restore took | Result | By |
| --- | --- | --- | --- | --- | --- |
| 2026-08-24 | 17.10 | 52 KB | 0.4 s (10 tables, 28 rows) | pass — counts matched live exactly, 3 migrations, RLS forced on all 12 tables, 12 policies, `verifyIsolation()` passed, and a `gmail_smtp` credential decrypted from the copy at key version 2 | Phase 1 rehearsal |
