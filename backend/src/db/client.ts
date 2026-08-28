/**
 * Database access. Every tenant-scoped query goes through withTenant(), which opens a
 * transaction and sets app.tenant_id for its duration. RLS does the rest.
 *
 * Two connection pools, because they authenticate as different roles:
 *   app    -> ca_app,   RLS enforced. Everything normal.
 *   admin  -> ca_admin, BYPASSRLS. Provisioning and the importer, nothing else.
 */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { loadDbConfig, type DbConfig } from '../config.ts';
import * as schema from './schema.ts';

export type Db = NodePgDatabase<typeof schema>;
/** A transaction handle. Identical API surface to Db for our purposes. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(value: string, what = 'id'): string {
  if (!UUID_RE.test(value)) throw new Error(`${what} is not a uuid: ${JSON.stringify(value)}`);
  return value;
}

function sslOption(mode: DbConfig['DATABASE_SSL']) {
  if (mode === 'off') return undefined;
  return { rejectUnauthorized: mode === 'require' };
}

let pools: { app: pg.Pool; admin: pg.Pool | null } | null = null;
let dbs: { app: Db; admin: Db | null } | null = null;

function init() {
  if (dbs && pools) return { pools, dbs };
  const cfg = loadDbConfig();
  const common = { max: cfg.DATABASE_POOL_MAX, ssl: sslOption(cfg.DATABASE_SSL) };
  const app = new pg.Pool({ connectionString: cfg.DATABASE_URL, ...common });
  const admin = cfg.DATABASE_ADMIN_URL
    ? new pg.Pool({ connectionString: cfg.DATABASE_ADMIN_URL, ...common, max: 4 })
    : null;
  // An unhandled pool error takes the process down otherwise.
  app.on('error', (err) => console.error('[db] idle app client error:', err.message));
  admin?.on('error', (err) => console.error('[db] idle admin client error:', err.message));
  pools = { app, admin };
  dbs = { app: drizzle(app, { schema }), admin: admin ? drizzle(admin, { schema }) : null };
  return { pools, dbs };
}

/** Raw handle with no tenant set. Almost never what you want — see withTenant. */
export const appDb = (): Db => init().dbs.app;

export const adminDb = (): Db => {
  const db = init().dbs.admin;
  if (!db) throw new Error('DATABASE_ADMIN_URL is not set — admin operations unavailable');
  return db;
};

/**
 * Run fn inside a transaction scoped to one tenant.
 *
 * set_config(..., true) is transaction-local, so the setting is discarded on commit or
 * rollback and cannot leak to the next borrower of a pooled connection. Note it is
 * set_config with a bind parameter and not `SET LOCAL app.tenant_id = '...'`: SET does
 * not accept parameters, so that form would mean interpolating a string into SQL.
 */
export async function withTenant<T>(
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  assertUuid(tenantId, 'tenantId');
  return appDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

/**
 * Cross-tenant access. The `reason` is required and logged — an unlogged BYPASSRLS
 * query is exactly the thing an audit needs to be able to rule out.
 */
export async function withAdmin<T>(reason: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!reason.trim()) throw new Error('withAdmin requires a reason');
  console.warn('[db] admin (BYPASSRLS) transaction: %s', reason);
  return adminDb().transaction(fn);
}

export type IsolationReport = {
  ok: boolean;
  role: string;
  bypassesRls: boolean;
  problems: string[];
};

/**
 * Every tenant-scoped table, and it has to stay every one.
 *
 * The three at the end hold operational state rather than client data — a day's send count, an
 * IMAP cursor, a day's model calls — which is exactly what makes them easy to leave off this
 * list, and their migrations (0004, 0005) say the same thing about being easy to leave out of
 * RLS. They are here because a table nobody checks is a table whose policy can be dropped by a
 * later migration without a single test going red, and the failure would be one firm's poller
 * moving another firm's cursor or one firm's drafting pass spending another firm's budget.
 */
const RLS_TABLES = [
  'tenants', 'tenant_data_keys', 'tenant_credentials', 'clients', 'documents',
  'compliance_items', 'invoices', 'leads', 'messages', 'job_runs', 'errors',
  'send_quota', 'mailbox_state', 'ai_usage', 'users', 'sessions',
];

/**
 * Boot-time self-check that tenant isolation is real.
 *
 * The failure this exists to catch: deploying with the table owner's credentials in
 * DATABASE_URL. Owners bypass their own policies unless FORCE ROW LEVEL SECURITY is
 * set, so the app would work perfectly and serve every tenant's data to every tenant.
 * Nothing about that looks wrong in a log, which is why it is checked at boot and why
 * a failure here is fatal rather than a warning.
 */
export async function verifyIsolation(): Promise<IsolationReport> {
  const problems: string[] = [];
  const db = appDb();

  const role = await db.execute<{ current_user: string; rolbypassrls: boolean }>(sql`
    select current_user, rolbypassrls
      from pg_roles where rolname = current_user`);
  const who = role.rows[0];
  if (!who) throw new Error('could not determine the current database role');
  if (who.rolbypassrls) {
    problems.push(`role ${who.current_user} has BYPASSRLS — it must not be used at runtime`);
  }

  const state = await db.execute<{ tablename: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(sql`
    select c.relname as tablename, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'`);
  const byName = new Map(state.rows.map((r) => [r.tablename, r]));
  for (const table of RLS_TABLES) {
    const row = byName.get(table);
    if (!row) problems.push(`table ${table} is missing — run the migrations`);
    else if (!row.relrowsecurity) problems.push(`table ${table} has RLS disabled`);
    else if (!row.relforcerowsecurity) problems.push(`table ${table} is not FORCE ROW LEVEL SECURITY`);
  }

  // Live probe: with no tenant set, a tenant-scoped table must return nothing even
  // when it holds rows. Structural checks above are definitive; this proves it.
  const probe = await db.transaction(async (tx) => {
    const visible = await tx.execute<{ n: number }>(sql`select count(*)::int as n from clients`);
    return visible.rows[0]?.n ?? 0;
  });
  if (probe > 0) {
    problems.push(`${probe} client rows visible with no tenant set — policies are not applying`);
  }

  return { ok: problems.length === 0, role: who.current_user, bypassesRls: who.rolbypassrls, problems };
}

export async function closePools(): Promise<void> {
  if (!pools) return;
  const { app, admin } = pools;
  pools = null;
  dbs = null;
  await Promise.all([app.end(), admin?.end()]);
}
