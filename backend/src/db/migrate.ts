/**
 * Migration runner. Applies migrations/*.sql in filename order, once each, recording a
 * sha256 of what it applied.
 *
 *   node --env-file-if-exists=.env src/db/migrate.ts [--dry-run]
 *
 * Connects with DATABASE_MIGRATE_URL (the owner role) — not the runtime role, which has
 * no DDL rights and, thanks to FORCE ROW LEVEL SECURITY, could not backfill anyway.
 *
 * The recorded hash means an already-applied file that has since been edited is a hard
 * error rather than a silent no-op. Migrations are append-only: to change something,
 * add 0003_*.sql. This is the difference between "my local database matches production"
 * being an assumption and being a fact.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const MIGRATIONS_DIR = path.join(import.meta.dirname, '..', '..', 'migrations');

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

type Applied = { filename: string; sha256: string };

async function tableExists(client: pg.ClientBase, name: string): Promise<boolean> {
  const { rows } = await client.query<{ exists: boolean }>(
    'select exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace'
    + " where n.nspname = 'public' and c.relname = $1) as exists",
    [name],
  );
  return rows[0]?.exists ?? false;
}

export async function migrate(connectionString: string, dryRun = false): Promise<string[]> {
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  if (files.length === 0) throw new Error(`no .sql files in ${MIGRATIONS_DIR}`);

  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    const haveLedger = await tableExists(client, 'schema_migrations');
    const previous = new Map<string, string>();
    if (haveLedger) {
      const { rows } = await client.query<Applied>('select filename, sha256 from schema_migrations');
      for (const row of rows) previous.set(row.filename, row.sha256);
    }

    for (const filename of files) {
      const body = await readFile(path.join(MIGRATIONS_DIR, filename), 'utf8');
      const hash = sha256(body);
      const before = previous.get(filename);

      if (before !== undefined) {
        if (before !== hash) {
          throw new Error(
            `${filename} was already applied but its contents have changed.\n`
            + `  applied: ${before}\n  on disk: ${hash}\n`
            + '  Migrations are append-only — add a new file instead of editing this one.',
          );
        }
        continue;
      }

      if (dryRun) {
        console.log('would apply %s (%d bytes)', filename, body.length);
        applied.push(filename);
        continue;
      }

      // Each migration is one transaction: it applies completely or not at all.
      await client.query('begin');
      try {
        await client.query(body);
        await client.query(
          'insert into schema_migrations (filename, sha256) values ($1, $2)',
          [filename, hash],
        );
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw new Error(`${filename} failed: ${(err as Error).message}`, { cause: err });
      }
      console.log('applied %s', filename);
      applied.push(filename);
    }
  } finally {
    await client.end();
  }
  return applied;
}

if (import.meta.filename === process.argv[1]) {
  const dryRun = process.argv.includes('--dry-run');
  // The owner role. Falls back to DATABASE_ADMIN_URL, then DATABASE_URL, so a
  // single-role development setup still works; production should set all three.
  const url = process.env.DATABASE_MIGRATE_URL
    ?? process.env.DATABASE_ADMIN_URL
    ?? process.env.DATABASE_URL;
  if (!url) {
    console.error('error: set DATABASE_MIGRATE_URL (or DATABASE_URL) first.');
    process.exit(1);
  }
  try {
    const done = await migrate(url, dryRun);
    console.log(
      done.length === 0
        ? 'up to date, nothing to apply'
        : `${dryRun ? 'dry run: ' : ''}${done.length} migration(s)`,
    );
  } catch (err) {
    console.error('migration failed:\n%s', (err as Error).message);
    process.exit(1);
  }
}
