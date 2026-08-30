# CA firm automation

Multi-tenant automation for a chartered accountancy practice: compliance deadlines chased on time,
client documents asked for and followed up, invoices reminded and escalated, client questions
answered with a draft a partner approves before it sends, and enquiries acknowledged the day they
arrive.

Two processes, one database:

| | What it is | Port here |
|---|---|---|
| `backend/` | Fastify API, the scheduler, the email engine, the drafting pass | **3399** |
| `web/` | Next.js dashboard, server-rendered | **4000** |

Postgres 15 or newer sits under both. Node 22.18 or newer runs both — the TypeScript is executed
directly by Node's type stripping, so there is no build step in the backend at all.

> **Ports.** Upstream defaults are 3000 for the API and 3000 for the dashboard; this checkout moved
> the API to 3399 and the dashboard to 4000 because 3000 was taken. `backend/.env` and
> `web/.env.local` hold the real values, and some `curl` examples inside `backend/README.md` still
> print 3000. When in doubt, trust the env files.

---

## Where everything is

```
ca/
  backend/                    the API, the workers, the schema. No build step.
    src/
      api/                    Fastify: server.ts, appAuth.ts, auth.ts, crud.ts, routes/
      auth/                   passwords, sessions, login's tenant lookup, the sign-in throttle
      db/                     schema.ts (drizzle), migrate.ts, client.ts (withTenant/withAdmin)
      domain/                 the rules that are not HTTP — transitions.ts and friends
      email/                  sending, receiving, parsing
      schedule/               what runs daily, and what it decides
      ai/                     the drafting pass. Optional; absent means template wording.
      vault/                  credential encryption + keygen
      importer/               the Phase 0 spreadsheet, read once
    migrations/               0001…0008. Hand-written SQL, and the source of truth for the schema.
    scripts/
      bootstrap.sh            one-time database provisioning (needs psql)
      check-schema-drift.ts   does the running database match the migrations?
      backup.sh / restore.sh  and RESTORE_DRILL.md beside them
    test/
      unit/                   no database. `npm test`
      integration/            needs one. `npm run test:db`
    .env                      live secrets, gitignored. .env.example documents every key.

  web/                        the dashboard. Next.js App Router; next, react, react-dom, and nothing else.
    app/
      layout.tsx              html/body + the stylesheet. No session — login lives under it too.
      error.tsx               the boundary that catches "the backend is not answering"
      not-found.tsx           404, which is also what another firm's record id produces
      login/                  the only unauthenticated screen
      (dashboard)/            everything behind a session. The route group IS the auth boundary.
        layout.tsx            requireSession() + the sidebar
        overview/             the summary: what is overdue, what is waiting
        approvals/            drafted replies, and the partner who approves or declines them
        clients/ compliance/ documents/ invoices/ leads/   list + new + detail, full CRUD
        queries/ errors/      read-only, for reasons the schema decides
        _components/ _data/   private folders — the underscore keeps them out of routing
      globals.css             the whole design system. Tokens, dark scheme, print styles.
    lib/                      api.ts, session.ts, format.ts, entities.ts, types.ts
    .env.local                BACKEND_URL, and little else. Deliberately no API token.

  BACKEND_MIGRATION_PLAN.md   how Phases 1–5 were sequenced
  SHEET_TEMPLATE.md           the Phase 0 spreadsheet's seven tabs, for reference
  INSTALL_RUNBOOK.md          historical: installing the retired n8n prototype at a firm
  CA_Firm_Automation_*.pdf    generated documentation
  *.py, *.json (root)         the retired Phase 0 prototype and the scripts that built its PDFs
```

The seven records the dashboard is built around — clients, compliance items, documents, invoices,
leads, client questions, errors — are the seven tabs of the spreadsheet this product replaced. See
`SHEET_TEMPLATE.md` for what each one used to be.

---

## Setup

### 1. The database

**If you have Postgres 15+ and `psql` on this machine**, one script does all of it — the three roles,
their passwords, the migrations and a filled-in `.env`:

```sh
cd backend
npm install
./scripts/bootstrap.sh                      # or: SUPERUSER_URL=postgres://… ./scripts/bootstrap.sh
```

Read the header of that script before running it. It explains why there are three database roles
(`ca_owner` owns and migrates, `ca_app` serves every request under RLS, `ca_admin` has `BYPASSRLS`
and is used by exactly three code paths) — that split is the security model, not tidiness.

**If you do not have Postgres**, which is the case on this machine, the cluster comes from an npm
package. Note that it is *not* a declared dependency: it was installed by hand here, so a fresh
clone needs this step explicitly.

```sh
cd backend
npm install
npm install --no-save @embedded-postgres/linux-x64     # ~100 MB of Postgres binaries
PGBIN=$PWD/node_modules/@embedded-postgres/linux-x64/native/bin

$PGBIN/initdb -D /tmp/ca-pgdata -U postgres --auth=trust --encoding=UTF8
$PGBIN/postgres -D /tmp/ca-pgdata -p 5432 -c listen_addresses=127.0.0.1 &
```

That package ships `initdb`, `postgres` and `pg_ctl` — but **no `psql`**, so `bootstrap.sh` cannot be
used with it. Create the roles and the database with the Postgres client the backend already depends
on instead. Save this as `backend/setup-db.mjs` and run it once with `node setup-db.mjs`:

```js
import { Client } from 'pg';

const pw = 'choose-a-password';
const su = new Client('postgres://postgres@127.0.0.1:5432/postgres');
await su.connect();

for (const [role, extra] of [['ca_owner', 'CREATEROLE'], ['ca_app', 'NOBYPASSRLS'], ['ca_admin', 'BYPASSRLS']]) {
  const { rowCount } = await su.query('select 1 from pg_roles where rolname = $1', [role]);
  if (!rowCount) await su.query(`create role ${role} login password '${pw}' ${extra}`);
}
const db = await su.query("select 1 from pg_database where datname = 'ca'");
if (!db.rowCount) await su.query('create database ca owner ca_owner');

await su.end();
```

**The data directory is under `/tmp`.** Nothing restarts that process, so after a reboot the config
still looks healthy while the database is gone. If anything database-shaped fails, check
`ss -ltn | grep 5432` first and start it again before looking anywhere else.

### 2. The backend's environment

```sh
cd backend
cp .env.example .env          # skip if bootstrap.sh already wrote one
npm run keygen                # prints CA_MASTER_KEY and INTERNAL_API_TOKEN — paste both into .env
```

`.env.example` documents every key and why it exists. The four that matter to get started:

| Key | |
|---|---|
| `DATABASE_URL` | as `ca_app`. Required. Every tenant query. |
| `DATABASE_ADMIN_URL` | as `ca_admin`. Optional in general, **required for dashboard login** — an email address arrives with no tenant attached, and resolving it to a firm is one `BYPASSRLS` SELECT. |
| `CA_MASTER_KEY` | 32 bytes, base64. Wraps each firm's Gmail app password. **There is no recovery path** — back it up somewhere that is neither this host nor this database. |
| `INTERNAL_API_TOKEN` | bearer token for `/internal/*` and `/v1/*`. The dashboard never holds it. |

`DATABASE_MIGRATE_URL` (as `ca_owner`) is needed only to run migrations. The AI block is entirely
optional: with no key anywhere, every reminder still goes out on time with the template wording.

### 3. Migrate

```sh
cd backend
npm run migrate               # applies 0001…0008, idempotently
npm run check:drift           # does the live schema match the migrations?
```

### 4. The dashboard's environment

```sh
cd web
npm install
cp .env.example .env.local
```

Then set `BACKEND_URL` to wherever the API listens — `http://127.0.0.1:3399` in this checkout, not
the `3000` the example file prints. Note what is *not* in that file: `INTERNAL_API_TOKEN`. The
dashboard authenticates as a person by forwarding the browser's session cookie, and gets exactly one
firm's data back.

### 5. A firm, and its first user

There is no sign-up: a firm's first partner cannot be invited by a logged-in partner. Both calls go
to the internal API with the bearer token, so run them from the host.

```sh
cd backend
export INTERNAL_API_TOKEN=$(grep -oP '^INTERNAL_API_TOKEN=\K.*' .env)

# The firm. Returns its id — keep it.
curl -s -X POST http://127.0.0.1:3399/internal/tenants \
  -H "Authorization: Bearer $INTERNAL_API_TOKEN" -H 'content-type: application/json' \
  -d '{"firmName":"Sharma & Associates","partnerEmail":"ca@sharma.example",
       "fromEmail":"office@sharma.example"}'

# Its first user. `role` defaults to partner on this route.
curl -s -X POST http://127.0.0.1:3399/internal/tenants/<TENANT_ID>/users \
  -H "Authorization: Bearer $INTERNAL_API_TOKEN" -H 'content-type: application/json' \
  -d '{"email":"partner@firm.example","password":"a passphrase of twelve or more","name":"A Partner"}'
```

Every later user is `staff` unless told otherwise — staff can do the work, only a partner can delete
and approve.

Until a firm has a mailbox, `npm run email` reports `has no gmail_smtp credential; onboarding is
incomplete` for it and moves on — everything else works. To finish onboarding, give it a Gmail app
password (`PUT /v1/credentials/gmail_smtp`, and `gmail_imap` for receiving) and optionally its own
model key (`PUT /v1/credentials/ai_key`). All three are write-only over HTTP and never echoed back;
`backend/README.md` has the exact calls.

---

## Running it

Three terminals, or three background processes:

```sh
# 1. the database, if it is the embedded one (see setup step 1)
backend/node_modules/@embedded-postgres/linux-x64/native/bin/postgres \
  -D /tmp/ca-pgdata -p 5432 -c listen_addresses=127.0.0.1

# 2. the API — reads backend/.env, so PORT and HOST come from there
cd backend && npm run serve

# 3. the dashboard
cd web && npm run dev
```

Then open **http://127.0.0.1:4000** and sign in. In this checkout:

| | |
|---|---|
| `partner@firm.example` / `BlueTiger!Rain42` | partner — sees delete buttons |
| `staff@firm.example` / `GreenHeron!Sky71` | staff — same work, no deletes |

Check the API on its own with `curl -s http://127.0.0.1:3399/health`.

Nothing is scheduled automatically. The daily work is a command, so it can be run under cron, under
systemd, or by hand while watching what it does.

**None of these take `--help`.** An unrecognised flag is ignored, so `npm run schedule -- --help`
runs a real scheduling pass rather than printing anything. Use `--dry-run` when you want to look
without writing, and read the header comment of each `cli.ts` for the flags it does accept.

```sh
cd backend
npm run schedule -- --dry-run          # decide and print; writes nothing, queues nothing
npm run schedule                       # the real pass: reminders, chasing, escalation
npm run schedule -- --tenant <uuid> --dry-run    # why has this firm had no reminders?
npm run schedule -- --slot invoices    # force one slot, ignoring the firm's clock

npm run email                          # send the queue, and poll the mailbox
npm run draft -- --dry-run             # what would be drafted, with no model call at all
npm run import -- --tenant <uuid> --dir <csv directory> [--dry-run]
```

Cron is two lines, and the order matters — `schedule` decides and queues, `email` sends:

```
0,30 * * * *        cd /srv/ca/backend && npm run schedule >> /var/log/ca/schedule.log 2>&1
0,15,30,45 * * * *  cd /srv/ca/backend && npm run email    >> /var/log/ca/email.log 2>&1
```

Each pass reports per firm and exits non-zero if any firm failed, which is what makes cron's mail
mean "somebody look at this". A firm with no mailbox configured yet fails cleanly and by name
(`has no gmail_smtp credential; onboarding is incomplete`) without affecting any other firm.

---

## Commands

### backend/

| | |
|---|---|
| `npm run serve` | the API |
| `npm run migrate` | apply migrations |
| `npm run check:drift` | live schema vs. migrations |
| `npm run keygen` | a master key and an internal token |
| `npm test` | unit tests. No database. |
| `npm run test:db` | integration tests. Needs the database up. |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run schedule` / `email` / `draft` / `import` | the workers. No `--help`; flags are in each `cli.ts` header. |

### web/

| | |
|---|---|
| `npm run dev` | dev server on 4000 |
| `npm run build` | production build |
| `npm start` | serve the build on 4000 |
| `npm run typecheck` | `tsc --noEmit` |

There is no test runner in `web/`. Two of the three bugs found in the dashboard were invisible to
both `tsc` and `next build` — a `'use server'` module exporting a constant, and a confirmation
message that unmounted with its own button — so the check that matters there is opening it and
using it.

---

## When something is wrong

**Every page redirects to the login form, but the password was right.** `COOKIE_SECURE` is on over
plain HTTP: the browser accepts the cookie and never sends it back. Leave it unset — it defaults
correctly per environment.

**Login fails with everything else working.** `DATABASE_ADMIN_URL` is missing. Resolving an email
address to a firm needs the one `BYPASSRLS` lookup.

**Anything database-shaped, suddenly, having worked before.** If the cluster is the embedded one, the
process is gone and its data directory is under `/tmp`. `ss -ltn | grep 5432`.

**`npm run check:drift` reports a difference.** The migrations are the source of truth, not
`src/db/schema.ts`. Write a new numbered migration; never edit one that has been applied.

**A page shows "Could not load…".** That sentence is the backend's own error text forwarded through.
Read `backend`'s log — the dashboard is reporting, not guessing.

---

## Reading further

- `backend/README.md` — the schema, the three API scopes, RLS and tenant isolation, the email engine,
  the scheduler's decisions, the vault, the seven records and why two are read-only.
- `web/README.md` — the route tree, why auth is a route group rather than middleware, and the design
  system in `globals.css`.
- `BACKEND_MIGRATION_PLAN.md` — how Phases 1 to 5 were sequenced, and what each one delivered.
- `SHEET_TEMPLATE.md` — the spreadsheet this replaced, tab by tab.
