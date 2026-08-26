/**
 * Compares src/db/schema.ts against the live database.
 *
 *   npm run check:drift
 *
 * The SQL files are the source of truth; schema.ts is a hand-maintained typed mirror of
 * them. A mirror that has drifted is worse than no mirror, because the types keep
 * asserting a shape the database no longer has and the compiler agrees with them. The
 * failure looks like this: someone adds a column in 0004_*.sql, forgets schema.ts, and
 * `tx.insert(clients).values({...})` silently omits it until a NOT NULL bites in
 * production. This script is the deploy-checklist step that catches it.
 *
 * It reports four kinds of drift:
 *   * a table or column the mirror declares and the database does not have
 *   * a column the database has and the mirror does not know about
 *   * a nullability difference (the one that turns into a runtime insert failure)
 *   * a type difference (the one that turns into silent truncation or a cast error)
 *
 * It also reports migrations on disk that have not been applied, since drift is usually
 * just that.
 *
 * Connects with DATABASE_MIGRATE_URL, like the migration runner: schema_migrations is
 * deliberately not granted to the runtime role.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Table, is } from 'drizzle-orm';
import pg from 'pg';
import * as schema from '../src/db/schema.ts';

const MIGRATIONS_DIR = path.join(import.meta.dirname, '..', 'migrations');

type DbColumn = {
  table_name: string;
  column_name: string;
  sql_type: string;
  not_null: boolean;
  has_default: boolean;
};

/**
 * Both sides are reduced to a comparable string. The database side comes from
 * format_type(), which prints Postgres's own canonical spelling; Drizzle's getSQLType()
 * prints its own. They agree on most types and differ on a handful of aliases, so the
 * aliases are normalised rather than special-cased at the comparison site.
 */
const TYPE_ALIASES: Record<string, string> = {
  char: 'character',
  bpchar: 'character',
  varchar: 'charactervarying',
  timestamptz: 'timestampwithtimezone',
  timetz: 'timewithtimezone',
  int: 'integer',
  int4: 'integer',
  int8: 'bigint',
  int2: 'smallint',
  float8: 'doubleprecision',
  bool: 'boolean',
  decimal: 'numeric',
};

function normaliseType(raw: string): string {
  const compact = raw.toLowerCase().replace(/\s+/g, '');
  const match = /^([a-z_]+)(\(.*\))?(\[\])?$/.exec(compact);
  if (!match) return compact;
  const [, base = compact, args = '', array = ''] = match;
  return `${TYPE_ALIASES[base] ?? base}${args}${array}`;
}

/**
 * `timestamp with time zone` vs `timestamptz` survives the alias table, but
 * `timestamp(3) with time zone` does not fit the pattern above. Handled separately
 * because the modifier sits in the middle of the name.
 */
function canonicalise(raw: string): string {
  const compact = raw.toLowerCase().replace(/\s+/g, '');
  const withTz = /^(timestamp|time)(\(\d+\))?with(out)?timezone$/.exec(compact);
  if (withTz) {
    const [, base, precision = '', without] = withTz;
    return `${base}${precision}${without ? 'withouttimezone' : 'withtimezone'}`;
  }
  return normaliseType(raw);
}

async function pendingMigrations(client: pg.Client): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await client.query<{ filename: string; sha256: string }>(
    'select filename, sha256 from schema_migrations',
  );
  const applied = new Map(rows.map((r) => [r.filename, r.sha256]));
  const problems: string[] = [];
  for (const filename of files) {
    const body = await readFile(path.join(MIGRATIONS_DIR, filename), 'utf8');
    const hash = createHash('sha256').update(body, 'utf8').digest('hex');
    const seen = applied.get(filename);
    if (seen === undefined) problems.push(`${filename} has not been applied — run \`npm run migrate\``);
    else if (seen !== hash) problems.push(`${filename} was edited after being applied (append a new migration instead)`);
  }
  for (const filename of applied.keys()) {
    if (!files.includes(filename)) {
      problems.push(`${filename} is recorded as applied but is missing from migrations/`);
    }
  }
  return problems;
}

export async function checkDrift(connectionString: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const problems = await pendingMigrations(client);

    // pg_attribute rather than information_schema: format_type() gives the exact type
    // string including its modifier, which is what makes numeric(14,2) comparable.
    const { rows } = await client.query<DbColumn>(`
      select c.relname                        as table_name,
             a.attname                        as column_name,
             format_type(a.atttypid, a.atttypmod) as sql_type,
             a.attnotnull                     as not_null,
             a.atthasdef                      as has_default
        from pg_attribute a
        join pg_class c     on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public'
         and c.relkind = 'r'
         and a.attnum > 0
         and not a.attisdropped
       order by c.relname, a.attnum`);

    const dbTables = new Map<string, Map<string, DbColumn>>();
    for (const row of rows) {
      let columns = dbTables.get(row.table_name);
      if (!columns) {
        columns = new Map();
        dbTables.set(row.table_name, columns);
      }
      columns.set(row.column_name, row);
    }

    for (const value of Object.values(schema)) {
      if (!is(value, Table)) continue;
      const config = getTableConfig(value);
      const dbColumns = dbTables.get(config.name);
      if (!dbColumns) {
        problems.push(`table ${config.name} is declared in schema.ts but does not exist`);
        continue;
      }

      for (const column of config.columns) {
        const db = dbColumns.get(column.name);
        if (!db) {
          problems.push(`${config.name}.${column.name} is in schema.ts but not in the database`);
          continue;
        }
        const mirrored = canonicalise(column.getSQLType());
        const actual = canonicalise(db.sql_type);
        if (mirrored !== actual) {
          problems.push(
            `${config.name}.${column.name} is ${db.sql_type} in the database `
            + `but ${column.getSQLType()} in schema.ts`,
          );
        }
        if (column.notNull !== db.not_null) {
          problems.push(
            `${config.name}.${column.name} is ${db.not_null ? 'NOT NULL' : 'nullable'} in the `
            + `database but ${column.notNull ? 'notNull()' : 'nullable'} in schema.ts`,
          );
        }
        // A default the mirror does not know about makes Drizzle send an explicit NULL
        // on insert instead of letting the default apply.
        if (db.has_default && !column.hasDefault) {
          problems.push(
            `${config.name}.${column.name} has a database default that schema.ts omits`,
          );
        }
      }

      for (const name of dbColumns.keys()) {
        if (!config.columns.some((c) => c.name === name)) {
          problems.push(`${config.name}.${name} exists in the database but not in schema.ts`);
        }
      }
      dbTables.delete(config.name);
    }

    for (const name of dbTables.keys()) {
      problems.push(`table ${name} exists in the database but is not mirrored in schema.ts`);
    }

    return problems;
  } finally {
    await client.end();
  }
}

if (import.meta.filename === process.argv[1]) {
  const url = process.env.DATABASE_MIGRATE_URL
    ?? process.env.DATABASE_ADMIN_URL
    ?? process.env.DATABASE_URL;
  if (!url) {
    console.error('error: set DATABASE_MIGRATE_URL (or DATABASE_URL) first.');
    process.exit(1);
  }
  const problems = await checkDrift(url);
  if (problems.length === 0) {
    console.log('no drift: schema.ts matches the database, migrations are up to date');
  } else {
    console.error('%d problem(s):', problems.length);
    for (const problem of problems) console.error('  - %s', problem);
    process.exit(1);
  }
}
