import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { withAdmin } from '../../src/db/client.ts';
import { tenants } from '../../src/db/schema.ts';
import { ensureDataKey } from '../../src/vault/vault.ts';
import { generateKey } from '../../src/vault/crypto.ts';

/**
 * These tests need a real Postgres with the migrations applied, and both roles, because
 * the thing under test *is* the database behaviour — RLS and the unique constraints. A
 * mock would test the mock. See README.md for the two commands that provision it.
 */
export const dbSkip: string | false =
  process.env['DATABASE_URL'] && process.env['DATABASE_ADMIN_URL']
    ? false
    : 'set DATABASE_URL and DATABASE_ADMIN_URL to run integration tests';

/** A master key for the test run only; nothing here outlives the process. */
export const testMasterKey = generateKey();

export async function createTestTenant(label: string): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  return withAdmin(`integration test: ${label}`, async (tx) => {
    const rows = await tx.insert(tenants).values({
      firmName: `test-${label}-${suffix}`,
      partnerEmail: `partner-${suffix}@test.invalid`,
      fromEmail: `office-${suffix}@test.invalid`,
    }).returning({ id: tenants.id });
    const id = rows[0]?.id;
    if (!id) throw new Error('failed to create test tenant');
    await ensureDataKey(tx, id, testMasterKey);
    return id;
  });
}

/**
 * SQLSTATE of a failed query, dug out of Drizzle's wrapper.
 *
 * Drizzle throws DrizzleQueryError('Failed query: ...') with the pg error on `cause`, so
 * `err.code` on the thrown object is undefined. Asserting on that is how the same
 * oversight in src/api/pgErrors.ts was found — it was mapping the wrapper, not the error.
 */
export function pgCode(err: unknown): string | undefined {
  let current = err;
  for (let i = 0; i < 4 && current; i += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** ON DELETE CASCADE removes every child row, so this is a complete teardown. */
export async function dropTestTenant(id: string): Promise<void> {
  await withAdmin(`integration test cleanup ${id}`, (tx) =>
    tx.delete(tenants).where(eq(tenants.id, id)));
}
