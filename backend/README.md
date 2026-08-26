# CA Firm Automation — backend (Phases 1–3)

Phases 1, 2 and 3 of `../BACKEND_MIGRATION_PLAN.md`.

**Phase 1** is the foundation: Postgres instead of Google Sheets, tenancy enforced by the
database, a credential vault, an importer that lifts a Phase 0 firm's spreadsheet across
without retyping anything, and an internal API over every entity.

**Phase 2** is the email engine: mail out through each firm's own Gmail account, mail in over
IMAP, threading so a third reminder lands in the original conversation, and the loop safety
that keeps two automated systems from emailing each other forever. See *The email engine*
below.

**Phase 3** is the reminder scheduler: the four Phase 0 cron triggers replaced by a per-tenant,
per-timezone daily pass, the four "compute what is due" code nodes replaced by SQL plus pure
decision functions, and escalation to the partner as rules rather than as a habit. See *The
reminder scheduler* below.

There is no n8n from here on. The Phase 0 workflow keeps running for the pilot firms until
these three phases replace it; nothing in this directory depends on it.

**Not here yet, on purpose:** the AI drafting and the dashboard. The scheduler decides *what* to
say by composing a template (`src/schedule/templates.ts`); Phase 4 substitutes the body and
nothing else, which is why the templates are pure functions of a row and never read the clock.

---

## What it costs

Nothing but the host. Postgres, Node and every dependency here are MIT, ISC, BSD-3-Clause or
Apache-2.0 — no dual-licensed package with a paid tier, no managed service that meters. The
constraint was checked by walking the installed licences, not by assuming.

## Requirements

* **Node 22.18+** (24 recommended). Runs the `.ts` files directly via type stripping —
  there is no build step and no bundler. `tsconfig.json` sets `erasableSyntaxOnly`, so the
  code physically cannot grow a construct that would need one.
* **PostgreSQL 15+.** 15 specifically, because `0002_rls.sql` revokes `CREATE` on the public
  schema, which needs the `pg_database_owner` ownership introduced in 15.
* `psql`, `pg_dump`, `openssl` for the operational scripts.

---

## Quickstart

```sh
npm install

# Creates the roles, the database, .env with generated secrets, applies the migrations
# and verifies isolation. Needs a superuser connection; on a stock Debian install:
sudo -u postgres ./scripts/bootstrap.sh

npm run serve
curl -s localhost:3000/health
```

Then read the two lines `bootstrap.sh` prints at the end. The first — back `CA_MASTER_KEY`
up somewhere that is not this machine — is the one with no second chance.

If you would rather do it by hand: `cp .env.example .env`, fill it in (`npm run keygen`
generates the two secrets), create the roles yourself, then `npm run migrate`.

### A Postgres for the integration tests

`npm test` needs nothing. `npm run test:db` needs a real server, and the tests that matter
most — RLS, `FORCE ROW LEVEL SECURITY`, the composite tenant foreign keys — cannot be
faked, because the whole point is that the *database* refuses the write. If there is no
Postgres on the machine and no root to install one:

```sh
npm i --no-save embedded-postgres          # MIT; bundles the server binaries
BIN=node_modules/@embedded-postgres/linux-x64/native/bin

printf 'devpass' > /tmp/ca-pgpw
"$BIN/initdb" -D /tmp/ca-pgdata -U postgres --pwfile=/tmp/ca-pgpw \
  --encoding=UTF8 --locale=C.UTF-8 && rm -f /tmp/ca-pgpw
"$BIN/pg_ctl" -D /tmp/ca-pgdata -l /tmp/ca-pg.log \
  -o "-p 5432 -c listen_addresses=127.0.0.1" -w start
```

Match the port to the one in `.env`; a cluster on 55432 and a `DATABASE_URL` on 5432 is the
first thing to check when every integration test suddenly cannot connect. The locale is not
optional either — `lower(email)` backs the one-open-lead-per-address unique index, and under
a C ctype two rows that should collide would not.

`/tmp/ca-pgdata` does not survive a reboot on most distributions. Rebuilding is the two
commands above plus the three roles and the database, which `bootstrap.sh` creates but will
refuse to do a second time (an existing `.env` is a hard stop, because regenerating
`CA_MASTER_KEY` over a populated vault orphans every stored credential). To rebuild while
keeping the `.env` you already have, create them directly:

```sh
node --input-type=module -e '
  const { createRequire } = await import("node:module");
  const { Client } = createRequire(process.cwd() + "/package.json")("pg");
  const su = new Client("postgres://postgres:devpass@127.0.0.1:5432/postgres");
  await su.connect();
  for (const sql of [
    "CREATE ROLE ca_owner LOGIN CREATEROLE PASSWORD $$ownerpw$$",
    "CREATE ROLE ca_app   LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD $$apppw$$",
    "CREATE ROLE ca_admin LOGIN BYPASSRLS   NOCREATEDB NOCREATEROLE PASSWORD $$adminpw$$",
    "CREATE DATABASE ca OWNER ca_owner",
    "REVOKE ALL ON DATABASE ca FROM PUBLIC",
    "GRANT CONNECT ON DATABASE ca TO ca_owner, ca_app, ca_admin",
  ]) await su.query(sql);
  await su.end();
' && npm run migrate
```

Substitute the passwords from your own `.env`. This is a development convenience and nothing
more — on a real host the roles come from `bootstrap.sh`, as a superuser, with generated
passwords.

Deliberately `--no-save`: it is only published as `-beta` versions and it ships a whole
server per platform, neither of which belongs in the manifest of something that runs in
production. Note it bundles `initdb`, `pg_ctl` and `postgres` but **no client tools**, so
`backup.sh` and `restore.sh` still need a real `pg_dump`/`psql` — on Debian or Ubuntu,
`apt-get download postgresql-client-18` and `dpkg -x` it into a directory works without
root.

## Commands

| | |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit`. There is no build; this is the whole compile step. |
| `npm test` | Unit tests. No database needed. |
| `npm run test:db` | Integration tests. Skip themselves unless `DATABASE_URL` **and** `DATABASE_ADMIN_URL` are set. |
| `npm run migrate` | Applies `migrations/*.sql`. `--dry-run` to see what would run. |
| `npm run serve` | The internal API. |
| `npm run import` | Phase 0 Sheet → Postgres. See below. |
| `npm run email` | One pass of the email engine: drain the outbound queue, poll every inbox. `--send` / `--poll` / `--tenant <uuid>` to narrow it. One of the two cron lines. |
| `npm run schedule` | One scheduling pass: for every active firm, whichever of the day's four slots its *local* clock has reached. Queues mail; sends none. `--dry-run` / `--tenant <uuid>` / `--slot <name>` / `--all-slots` / `--limit <n>`. The other cron line. |
| `npm run keygen` | Prints a fresh `CA_MASTER_KEY` and `INTERNAL_API_TOKEN`. |
| `npm run check:drift` | Compares `src/db/schema.ts` against the live database. Part of the deploy checklist. |
| `npm run import -- --dry-run` | Parses and validates without writing. The intended first step, every time. |
| `./scripts/backup.sh` | Verified, checksummed `pg_dump`. Run from cron. |
| `./scripts/restore.sh` | Restores into a scratch database and checks the result. |

---

## Layout

```
migrations/         the source of truth for DDL. Append-only.
  0001_init.sql       tables, constraints, indexes
  0002_rls.sql        roles, policies, grants — the tenancy enforcement
  0003_lead_source_ref.sql  the firm's own lead_id, so a re-import updates instead of appends
  0004_email_engine.sql     threading, attachment metadata, the send-day and deferral columns
src/
  config.ts         narrow env loaders, so a crypto unit test needs no database URL
  db/
    schema.ts         typed mirror of the SQL. Kept honest by `npm run check:drift`.
    client.ts         withTenant() / withAdmin() / verifyIsolation()
    migrate.ts        the runner
  vault/
    crypto.ts         AES-256-GCM, envelope encryption, the Secret wrapper
    vault.ts          store, fetch, list and rotate a tenant's credentials
    keygen.ts
  domain/             the rules. Pure functions, no I/O, shared by the API, importer and scheduler.
    jobRuns.ts        claim → send → settle, and the tenant's own date and clock time.
    dates.ts          calendar-day arithmetic on 'YYYY-MM-DD', anchored at UTC midnight
    ladder.ts         one send per rung, ever. Why the overdue tail is not a daily email.
    documentChase.ts  when to chase a document and when to stop
    documents.ts      the receipt transition, in one place
    compliance.ts     the filing ladder (7d/3d/1d/due/overdue) and the partner escalation
    invoiceReminder.ts  the payment ladder and the >15-day escalation
    leadFollowup.ts   the follow-up interval, the cap, and the auto-close behind the last one
  api/                Fastify. Two plugin scopes: /internal/* and /v1/*.
  email/              Phase 2. Nothing here knows about scheduling.
    headers.ts        Message-ID, References, and the automated-mail detectors. Pure.
    transport.ts      SMTP behind an interface. Thin on purpose, so send.ts is testable.
    send.ts           enqueue → claim → send → settle. Quotas, threading, deferral.
    quota.ts          the atomic daily reservation, and the per-contact hourly limit
    parse.ts          raw RFC 5322 → sender, body, attachment metadata, threading ids
    route.ts          pure decision: whose reply is this, and what does it mean?
    receive.ts        ingest and poll. The dedupe, and the one transaction that holds.
    imap.ts           ImapFlow behind MailboxSource. Read-only, always.
    cli.ts            one pass, for cron or for a human answering "why no reminder?"
  schedule/           Phase 3. Decides and queues; sends nothing itself.
    slots.ts          the four daily slots, and which ones a tenant's local clock has passed
    runner.ts         one slot for one firm: scan, decide, claim, queue — one transaction each
    templates.ts      the words. Pure functions of a row; Phase 4 replaces the body only.
    cli.ts            `npm run schedule`, one pass over every active firm
  importer/
    csv.ts            RFC 4180 state machine
    mapping.ts        pure function: CSV in, validated plan + problem list out
    load.ts           atomic, idempotent writes
    cli.ts
scripts/
  bootstrap.sh, backup.sh, restore.sh, check-schema-drift.ts
  RESTORE_DRILL.md  the rehearsal, plus the log. First run: 2026-08-24, passed.
test/
  unit/             320 tests, no database
  integration/      118 tests: RLS, the vault, job-run claiming, the importer, the API, the
                    email engine end to end against a real SMTP server and a fake mailbox, and
                    the scheduler against two firms 25 hours apart
```

---

## The six decisions worth knowing about

### 1. Tenancy is enforced by Postgres, not by the application

Every tenant-scoped table has `ENABLE ROW LEVEL SECURITY` **and** `FORCE ROW LEVEL
SECURITY`, with a policy comparing `tenant_id` to `app_current_tenant()`. Every query runs
inside `withTenant()`, which opens a transaction and sets `app.tenant_id` for its duration.

A forgotten `WHERE tenant_id = ?` therefore leaks nothing. When the setting is absent the
helper returns `NULL`, `tenant_id = NULL` is `NULL`, and no rows match — it **fails closed**,
which is the only acceptable direction.

`FORCE` is the non-obvious half. Table owners bypass their own policies by default, so
deploying with the owner's credentials in `DATABASE_URL` would silently disable every policy
and serve every tenant's data to every tenant. Nothing about that looks wrong in a log,
which is why `verifyIsolation()` runs at boot and the process exits rather than serving.
The cost is real and worth stating: `pg_dump` and any data-backfilling migration now need
`ca_admin` or a superuser, because the owner is no longer exempt.

Cross-tenant foreign keys are blocked structurally too — `(tenant_id, client_id) REFERENCES
clients(tenant_id, id)`. A plain `client_id REFERENCES clients(id)` would happily let tenant
A's document point at tenant B's client, and no amount of application care prevents it.

### 2. Credentials use envelope encryption, and the master key is not in the database

`CA_MASTER_KEY` (env only) wraps a per-tenant data key (stored wrapped) which encrypts the
tenant's Gmail app password. A stolen database dump is therefore not a stolen mailbox.

AES-256-GCM, with the additional authenticated data **recomputed from context and never
stored** — it binds each ciphertext to its tenant, credential kind and key version. A row
copied from one tenant to another, or from one slot to another, fails authentication instead
of decrypting into someone else's inbox. `decrypt` reports one uniform message for every
failure, because distinguishing "wrong key" from "tampered" is an oracle.

Secrets in memory are wrapped in `Secret`, whose `toString`, `toJSON` and Node inspect hooks
all return `[Secret]`. That is not decoration: the realistic leak is a credential landing in
a log line or an error body.

### 3. `job_runs` is what stops a client being emailed twice

```sql
UNIQUE (tenant_id, kind, entity_ref, stage, run_date)
```

Order of operations is claim → send → mark sent, where the claim is an `INSERT ... ON
CONFLICT DO NOTHING`. A retry, a double-scheduled worker, or a restart mid-batch loses the
race and does nothing. The integration test fires eight simultaneous claims and asserts
exactly one wins, because that is the case a retry actually produces.

For a CA firm this is the difference between a product and an embarrassment: the same
compliance reminder arriving twice is the kind of thing a client mentions to their partner.

### 4. Hand-written SQL is the source of truth; `schema.ts` is a mirror

RLS policies, composite foreign keys, partial unique indexes and paired `CHECK` constraints
have no faithful expression in Drizzle. So the `.sql` files are authoritative and
`src/db/schema.ts` exists for typed queries only.

A mirror that has drifted is worse than no mirror — the types keep asserting a shape the
database no longer has, and the compiler agrees with them. `npm run check:drift` compares
the two against a live database and belongs in the deploy checklist.

Migrations are append-only. The runner records a sha256 of each applied file and an edited
one is a hard error, so "my database matches production" is a fact rather than an assumption.

### 5. The importer's judgement calls are a pure function

`buildImportPlan()` takes parsed CSV and returns a plan plus a problem list. No I/O. That
makes the interesting part — the dozen decisions about malformed real spreadsheet data —
unit-testable without provisioning anything, which matters because this code runs once per
customer and has to be right the first time.

The Phase 0 artefacts it has to survive, all of them real:

* `'20/09/2026'` in a date column. Phase 0 compared `'YYYY-MM-DD'` strings, so that row
  silently never fired a reminder. The importer refuses it loudly, with the line number.
* Duplicate leads. Phase 0 matched on `phone`, blank for every email lead, so one enquirer
  produced several rows. Postgres now has a partial unique index on the address; the
  importer keeps the most recent as open and imports the rest as lost, retaining both,
  because deleting the duplicate would lose the enquiry text.
* `Received` with no `received_date`, which the paired `CHECK` constraint will not accept.
  Falls back to the request date and warns, so the document is not chased again.
* Follow-up counters and timestamps are carried across deliberately. Importing a chase
  already at attempt 3 as attempt 0 would restart the sequence and email the client on day
  one of the migration.
* A document chased past the cap. Phase 0 had no termination rule for documents at all, so
  `followup_count` can be 7 on a row nobody ever replied to. Those import as `stalled` —
  see the note below.

### 6. The document chase now terminates

Phase 0 gave leads a termination rule (auto-close at four attempts) and invoices one (paid
invoices stop), but documents had neither. `Documents_Tracker.status` was a cell a human
edited and receipt detection did not exist, so a client who never sent their sales register
was emailed about it every three days, indefinitely. Small sheets and someone watching hid
it; at ten firms it is what gets a sending account flagged.

`src/domain/documentChase.ts` gives documents the rule leads already had: after
`DOCUMENT_FOLLOWUP_CAP` (4) attempts the document becomes `stalled` and the partner is
told. Stalled is a handover, not a failure — the chase has run out of things automation can
usefully do and a phone call is now cheaper than a fifth email. The partner is copied in at
attempt 3, one before the cap, while there is still an attempt left to spend.

It is a pure module with no database access because two callers must not drift on those
numbers: the importer, deciding what an already-spent Phase 0 row becomes on migration day,
and Phase 3's scheduler, which replaces the prototype's `Compute Pending Docs Needing
Followup` node. Phase 2 supplies the other half — an attachment on a reply inside a request
thread marks the document `received` — and the cap stays useful regardless, because a
client can simply never reply.

One subtlety in there: the three-day interval is elapsed time, not a calendar-day
difference in the tenant's timezone. For a document chased at 23:00 the two disagree, and
the calendar reading would permit the next email 49 hours later — which the client
experiences as two emails in two days, not the cadence they were promised. Scheduling the
daily run *is* timezone-aware; the gap between two chases is a duration, and durations do
not have timezones.

Run it against a firm's exported tabs:

```sh
npm run import -- --tenant <uuid> --dir ./exports/sharma --dry-run   # default posture
npm run import -- --tenant <uuid> --dir ./exports/sharma
```

The intended loop is: dry run, send the problem list to the firm, they fix the spreadsheet,
repeat until it is empty. Any error-severity problem aborts the write; the import is atomic
and idempotent, so re-running after a correction is safe.

---

## The API

Two scopes, and they are separate Fastify plugin registrations rather than a shared prefix,
so a `/v1/*` route physically cannot be added without the tenant hook attached:

* `/internal/*` — bearer token only. Tenant provisioning, platform error logging. Uses
  `ca_admin`.
* `/v1/*` — bearer token **and** an `X-Tenant-Id` header. Everything a tenant's own work
  touches: clients, documents, compliance items, invoices, leads, messages, job runs,
  credentials, errors. Uses `ca_app`, so RLS applies to every query.

The tenant comes from a header rather than from the token, so a caller cannot widen its own
scope by editing a claim: the token authenticates our infrastructure, the header selects
which tenant's transaction to open, and RLS fences the result regardless of what the handler
does. Per-user auth arrives with the dashboard in Phase 5; adding it now would be
scaffolding around a door nobody uses.

Credentials are write-only over HTTP — `PUT` returns 204 and nothing is ever echoed back.
The logger redacts `authorization` and `x-tenant-id`.

Most routes are generated CRUD. The exceptions are the ones where two columns have to move
together or a decision has to be made, and they are worth knowing by name:

| Route | Why it is not CRUD |
| --- | --- |
| `POST /v1/messages/outbound` | The only way to queue mail that will actually send. Mints the `Message-ID`, threads onto the entity's conversation, applies the loop guard. `POST /v1/messages` records a message that already happened; a row queued *that* way has no `Message-ID` and the sender refuses it. |
| `POST /v1/documents/:id/received` | Sets `status` and `received_at` in one statement, to satisfy the paired CHECK. Idempotent, so a redelivered IMAP message cannot move the timestamp. |
| `POST /v1/invoices/:id/paid` | Same pairing, plus clearing `escalated`. |
| `POST /v1/compliance-items/:id/filed` | Same pairing. |

`POST /v1/messages/outbound` has three outcomes and the middle one is the interesting one:
**201** queued; **202** deliberately not queued — rate limit, role address, suspended tenant —
with a `skipped` row recorded so the firm can see why; **400** the address is not an address,
and nothing was recorded because there was nothing to record it against.

```sh
curl -s -X POST localhost:3000/internal/tenants \
  -H "Authorization: Bearer $INTERNAL_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"firmName":"Sharma & Associates","partnerEmail":"ca@sharma.example",
       "fromEmail":"office@sharma.example"}'
```

---

## The email engine

Mail goes out through each firm's own Gmail account, using an app password from the vault.
That is the entire deliverability strategy and it is a good one: SPF and DKIM align because
the mail genuinely originates from the firm's Google account, so no firm inherits a shared
pool's reputation, and there is no mail-provider bill.

Onboarding a firm is one call — the app password is write-only over HTTP and is never echoed
back:

```sh
curl -s -X PUT localhost:3000/v1/credentials/gmail_smtp \
  -H "Authorization: Bearer $INTERNAL_API_TOKEN" -H "X-Tenant-Id: $TENANT" \
  -H 'Content-Type: application/json' \
  -d '{"value":"<16-char app password>","meta":{"user":"office@sharma.example"}}'

npm run email -- --tenant "$TENANT"      # send what is queued, poll what arrived
```

A separate `gmail_imap` credential is optional: the same app password authenticates both, and
asking a firm to paste one secret into two fields during onboarding mostly produces one of
them being wrong.

**Two seams, and they are the reason any of this is testable.** `Transport` (transport.ts) and
`MailboxSource` (imap.ts) are the only places that know about Nodemailer and ImapFlow. Both
implementations are deliberately thin enough to read in one sitting, because everything worth
testing — quotas, threading, deferral, dedupe, routing, receipt detection — lives above them
and can then be exercised against a real local SMTP server and a fake mailbox, with no Gmail
account involved.

**The five things most worth knowing:**

1. **Threading is not cosmetic.** Every send stores its `Message-ID`, and a follow-up carries
   `In-Reply-To` plus the full `References` chain, so attempt 3 of a document chase appears
   inside the original conversation rather than as a fourth unrelated email. `buildMessageId`
   takes the domain from the From address, because Gmail rewrites a `Message-ID` whose domain
   does not match the authenticated sender — and a rewritten id is one we stored and the world
   never saw, so every later reply would fail to match.
2. **The daily cap defers, it does not drop.** The reservation is a single
   `INSERT ... ON CONFLICT DO UPDATE ... WHERE used < cap RETURNING used`, which either takes
   a slot or returns nothing — correct under any concurrency, with the row lock scoped to one
   tenant-day. A message that cannot get a slot has `deferred_until` set an hour out and is
   picked up unchanged, in the same thread, when there is room.
3. **A send is never retried unless it provably did not happen.** `send_attempts` is
   incremented as part of the claim, *before* the network call, so a row that comes back with
   attempts already above zero was interrupted mid-send and may have reached Gmail. Refundable
   ⇔ safe-to-retry ⇔ provably-not-delivered is one predicate with three uses: EAUTH, ECONNECTION,
   EDNS, EENVELOPE and EMESSAGE delivered nothing; ETIMEDOUT and ESOCKET are ambiguous and are
   therefore treated as sent.
4. **Loop safety is checked on the way in and marked on the way out.** Nothing is ever
   auto-replied to if it carries `Auto-Submitted`, `List-*`, `Precedence`, a null
   `Return-Path`, `X-Auto-Response-Suppress`, `X-Loop`, or our own `X-CA-Automation` marker
   reflected back — and replies are rate-limited per contact per hour, which catches the loop
   that does not announce itself. Every outbound message carries `Auto-Submitted:
   auto-generated` so that other people's systems extend us the same courtesy. The blocked
   message is still recorded, with the reason in `messages.error`, because "why did nothing
   happen when my client replied?" has to be answerable.
5. **Nothing is done twice.** Dedupe is the partial unique index on
   `(tenant_id, message_id)`, not a check-then-insert: IMAP redelivery is normal and a poller
   restart replays whatever the cursor has not committed. The message row and whatever it
   caused — a document marked received, a lead created — commit in one transaction, so a crash
   can never leave a receipt whose effect was skipped and then deduped away on the next poll.
   The IMAP cursor is an optimisation and is treated as one; `UIDVALIDITY` is compared on every
   poll, because asking for "everything after UID 4210" in a new generation silently skips
   every message that follows, forever, with no error anywhere.

### Open exit criterion: inbox placement

The plan's third Phase 2 exit criterion is "inbox placement checked on Gmail, Outlook and one
Indian consumer provider". **It has not been done, and it cannot be done from the test suite** —
it needs a real Gmail app password and real recipient accounts. Everything else in Phase 2 is
proven by `npm run test:db`, including a genuine TLS handshake against a verified certificate,
so what is left is specifically the question of what the receiving providers do with the mail.

To run it, with a real credential stored for a test tenant and `$DOCUMENT_ID` a pending
document belonging to a client whose email is one of the recipients (the `entityRef` is what
makes the last check below possible — it is how a reply is routed back to the document):

```sh
# One message to an account on each provider, then read them. Note the route: /v1/messages
# is CRUD and would write a row with no Message-ID, which the queue refuses by design.
for TO in you@gmail.com you@outlook.com you@rediffmail.com; do
  curl -s -X POST localhost:3000/v1/messages/outbound \
    -H "Authorization: Bearer $INTERNAL_API_TOKEN" -H "X-Tenant-Id: $TENANT" \
    -H 'Content-Type: application/json' \
    -d "{\"contact\":\"$TO\",\"subject\":\"Document request\",
         \"body\":\"Please send the sales register for August.\",
         \"entityRef\":\"document:$DOCUMENT_ID\"}"
done
npm run email -- --tenant "$TENANT" --send
```

What to check, in the order that matters:

* **Inbox, not Spam or Promotions**, on all three.
* `Authentication-Results` in the received headers shows `spf=pass` **and** `dkim=pass` for the
  firm's own domain. If DKIM fails, the firm's Google Workspace DKIM key was never published —
  that is a DNS fix on their side, not a code change here.
* The `Message-ID` in the received copy matches the one in `messages.message_id`. A mismatch
  means Gmail rewrote it and threading will break for that tenant.
* Reply to one of them with a PDF attached, run `npm run email -- --poll`, and confirm the
  document flips to `received`.

Rediffmail or BSNL is the meaningful third provider — an Indian consumer mailbox is where a
new sending domain is most likely to be filtered, and it is where the pilot firms' clients
actually are.

---

## The reminder scheduler

Two cron lines, in this order:

```cron
*/30 * * * *  cd /srv/ca/backend && npm run schedule >> /var/log/ca/schedule.log 2>&1
*/15 * * * *  cd /srv/ca/backend && npm run email    >> /var/log/ca/email.log 2>&1
```

`npm run schedule` decides and queues; `npm run email` sends and polls. That split is what
makes a mid-run kill harmless, and it means a Gmail outage delays delivery without corrupting
a single decision.

**No daemon and no queue library.** The plan named pg-boss; this is a deliberate deviation.
The work is four scans per firm per day, the "run it at most once" primitive (`job_runs`)
already exists and is already tested, and a job queue would have added a dependency, a
supervised process to keep alive, and its own tables — to schedule about a second of work.
Every half hour is the coarsest interval that cannot miss a slot, since the slots are 30
minutes apart; running more often is harmless, because the second pass finds the slot rows
settled and does nothing.

### Each firm's own 9am

The four Phase 0 triggers fired at 9:00, 9:30, 10:00 and 10:30 *in the n8n instance's
timezone*, so a Kolkata firm on a UTC host was reminding its clients at 2:30pm and there was
no way to fix that for one firm without moving it for all of them. Here each pass asks
Postgres for the local time in each tenant's timezone and runs whichever slots that clock has
passed today — compliance 09:00, documents 09:30, leads 10:00, invoices 10:30.

The test is "has the local clock passed 09:00", not "is it 09:00", so a host that was down all
morning runs every missed slot on its first pass back, in priority order. Past
`SLOT_LATEST_START` (21:00) a missed slot is left for tomorrow rather than emailing a client at
midnight — nothing is lost by waiting, because every rule is expressed against dates and
elapsed days, never against "did we run today".

### The reminder ladder, and the two prototype bugs it fixes

The four Phase 0 code nodes are now SQL scans plus pure functions in `src/domain/`. Porting
them literally would have carried two defects, both invisible in a small pilot:

* **The overdue tail was a loop, not a cadence.** `days_until_due < 0` → send matches *every
  day*, forever. A filing nobody ever files, or an invoice nobody ever pays, was a daily email
  until a human noticed. At one firm somebody notices; at ten it is what gets a sending account
  flagged.
* **Exact-day matching lost reminders.** `days_until_due === 3` fires only if a pass ran on
  that day. One outage and the 3-day reminder is not late, it never exists.

So thresholds are rungs on a ladder (`src/domain/ladder.ts`): compliance runs `friendly_7d`,
`reminder_3d`, `urgent_1d`, `due_today`, `overdue_d3`, `overdue_d7`, `overdue_d15`; invoices run
`upcoming_3d`, `due_today`, `overdue_mild`, `overdue_moderate`, `overdue_severe`. Each pass picks
the highest rung the day count has *reached* and sends it only if that rung was never sent —
`job_runs` holds the ledger. A missed day is therefore caught up on the next pass with no burst
of backdated mail, and past the last rung the ladder goes quiet permanently. Seven emails over
the life of an unfiled return, five over the life of an unpaid invoice, and then silence.

### Escalation is its own stage

Escalations go by email to `partner_email`: a filing more than 3 days overdue, a document chase
at attempt 3, an invoice more than 15 days overdue (which also sets `invoices.escalated`).

Each one claims its own `job_runs` stage, `partner_overdue`, rather than riding on the client
rung that happened to fire the same day. That is not tidiness. "More than three days overdue"
first becomes true on day 4, and the rung reached on day 4 is `overdue_d3` — already sent on day
3. Coupled to the client send, the partner would have been told on day 7 or not at all. There is
a regression test named after exactly that: *tells the partner on day four even though the ladder
is silent that day*.

Partner mail deliberately carries **no** `entityRef`. Threading resolves from `entity_ref` alone,
so sharing the client's would splice an internal note into the client's own conversation — and
the client's next reminder would then go out as a reply carrying the partner's subject line.

### Killing it mid-run cannot duplicate or lose a reminder

Dispatch is a database write, not an SMTP call: the scheduler queues mail and `npm run email`
sends it. So the claim, the `messages` row, the counter update (`attempts`, `reminder_count`,
`followup_date`, `escalated`) and the settle are **one transaction per entity**. Killed before
it commits, nothing happened and the next pass redoes it; killed after, the claim exists and the
next pass skips it. There is no third case, and no window where a client's counter has moved but
their email does not exist. The slot itself is claimed *before* the scan, so two overlapping
passes cannot both work the same firm's slot; two integration tests kill a pass both ways — one
between entities, one inside the transaction — and a third runs two passes concurrently and
asserts one email, one `job_runs` row and one increment.

A slot row left `claimed` (killed) or settled `failed` (a rolled-back entity) is resumable on the
next tick; one settled `sent` is not touched again that day.

### Reading a pass

```sh
npm run schedule -- --dry-run                    # decide and print, write nothing
npm run schedule -- --tenant <uuid> --dry-run    # "why has this firm had no reminders?"
npm run schedule -- --slot invoices              # force one slot, ignoring the clock
```

Each slot prints one line — `considered`, `queued`, `escalated`, `refused`, `raced`, `closed`,
`quiet`, `failed` — and that line is also stored in `job_runs.detail`, so the answer to "what did
the 9am pass do three weeks ago?" is a query and not a log file that has rotated away. A scan
stops at `SCAN_LIMIT` (2000) rows and says so (`truncated`), which is the exit code's problem too:
one firm's failure or truncation fails the process without touching any other firm's pass.

`refused` is the interesting counter. It means `enqueue()` declined — a suspended tenant, a role
address, or the per-contact hourly limit — and the reminder is recorded as `skipped` with the
reason rather than silently dropped.

---

## Tests

```sh
npm test        # 320 unit tests, no database
npm run test:db # 118 integration tests; needs DATABASE_URL and DATABASE_ADMIN_URL
```

The split is deliberate. Anything that can be decided without a database — the crypto, the
CSV state machine, every importer judgement call, the config and guard validation — is a
unit test and runs anywhere. Everything whose subject *is* database behaviour is an
integration test, because the thing under test is RLS and the unique constraints themselves;
mocking those would test the mock. `test/integration/isolation.test.ts` would still pass if
the application code contained a missing `WHERE` clause, which is exactly what makes it
worth having.

`test/integration/scheduler.test.ts` runs two firms on Kiritimati (UTC+14) and Midway (UTC−11),
25 hours apart. The pair is chosen so their local dates *never* coincide at any hour: a
scheduler that quietly used the server's date, or one firm's date for the other, cannot pass by
luck at 3am.

---

## Operations

`scripts/RESTORE_DRILL.md` is the one to read before the first real customer. Phase 1's exit
criterion is not "backups are configured" but "a restore has been rehearsed once" — an
untested backup is a hypothesis about a file.

Two things about backups that are specific to this design:

* They must run as a superuser, not as `ca_owner`. See decision 1 — `FORCE ROW LEVEL
  SECURITY` removes the owner's exemption, and `pg_dump` sets `row_security = off` and then
  errors out if the connected role cannot really bypass RLS. As `ca_app` it would come back
  with the schema and no rows.
* The dump does not contain `CA_MASTER_KEY`, on purpose. One file holding both the
  ciphertext and the key that opens it is not a backup, it is a copy of the plaintext. So
  the key needs backing up separately, and `backup.sh` refuses to run until you confirm you
  have done it.

`scripts/backup.sh` verifies its own output with `pg_restore --list` before reporting
success, which catches the failure that actually happens: a dump truncated by a full disk,
which looks like a perfectly ordinary file right up until the night you need it.
