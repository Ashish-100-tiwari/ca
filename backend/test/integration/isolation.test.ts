import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { closePools, verifyIsolation, withTenant } from '../../src/db/client.ts';
import { clients, documents } from '../../src/db/schema.ts';
import { createTestTenant, dbSkip, dropTestTenant, pgCode } from './helpers.ts';

/**
 * The whole point of Phase 1's tenancy work, tested against the database rather than
 * against the application's intentions. Every assertion here would still pass if the
 * application code contained a missing WHERE clause — that is what makes it worth having.
 */
describe('tenant isolation', { skip: dbSkip }, () => {
  let alpha = '';
  let beta = '';

  before(async () => {
    alpha = await createTestTenant('alpha');
    beta = await createTestTenant('beta');
    for (const [tenant, ref] of [[alpha, 'A-1'], [beta, 'B-1']] as const) {
      await withTenant(tenant, (tx) => tx.insert(clients).values({
        tenantId: tenant, clientRef: ref, name: ref, email: `${ref.toLowerCase()}@test.invalid`,
      }));
    }
  });

  after(async () => {
    await dropTestTenant(alpha);
    await dropTestTenant(beta);
    await closePools();
  });

  it('boots only if isolation is actually enforced', async () => {
    const report = await verifyIsolation();
    assert.deepEqual(report.problems, []);
    assert.equal(report.ok, true);
    assert.equal(report.bypassesRls, false, 'the runtime role must not have BYPASSRLS');
  });

  it('shows a tenant only its own rows', async () => {
    const seen = await withTenant(alpha, (tx) => tx.select().from(clients));
    assert.deepEqual(seen.map((c) => c.clientRef), ['A-1']);
  });

  it('hides another tenant\'s row even when queried by its exact id', async () => {
    const betaClient = await withTenant(beta, (tx) => tx.select().from(clients));
    const id = betaClient[0]!.id;
    const found = await withTenant(alpha, (tx) =>
      tx.select().from(clients).where(eq(clients.id, id)));
    assert.deepEqual(found, [], 'a known uuid from another tenant must not be readable');
  });

  it('refuses a write that labels the row with another tenant', async () => {
    await assert.rejects(
      () => withTenant(alpha, (tx) => tx.insert(clients).values({
        tenantId: beta, clientRef: 'SMUGGLED', name: 'x', email: 'x@test.invalid',
      })),
      (err: unknown) => pgCode(err) === '42501',
      'RLS WITH CHECK should reject it with insufficient_privilege',
    );
  });

  it('refuses an update that would move a row to another tenant', async () => {
    await assert.rejects(
      () => withTenant(alpha, (tx) =>
        tx.update(clients).set({ tenantId: beta }).where(eq(clients.clientRef, 'A-1'))),
      (err: unknown) => pgCode(err) === '42501',
    );
  });

  it('cannot delete another tenant\'s row', async () => {
    await withTenant(alpha, (tx) => tx.delete(clients).where(eq(clients.clientRef, 'B-1')));
    const stillThere = await withTenant(beta, (tx) => tx.select().from(clients));
    assert.equal(stillThere.length, 1, "beta's row must survive alpha's delete");
  });

  it('sees nothing at all when no tenant is set', async () => {
    // Mirrors the fail-closed behaviour app_current_tenant() is built for.
    const visible = await withTenant(alpha, async (tx) => {
      await tx.execute(sql`select set_config('app.tenant_id', '', true)`);
      return tx.select().from(clients);
    });
    assert.deepEqual(visible, []);
  });

  it('discards the tenant setting at the end of the transaction', async () => {
    await withTenant(alpha, async () => { /* borrow and release a pooled connection */ });
    const leaked = await withTenant(beta, (tx) => tx.select().from(clients));
    assert.deepEqual(leaked.map((c) => c.clientRef), ['B-1'],
      'a reused connection must not carry the previous tenant');
  });

  it('blocks a cross-tenant foreign key at the database, not in the application', async () => {
    const betaClient = await withTenant(beta, (tx) => tx.select().from(clients));
    await assert.rejects(
      () => withTenant(alpha, (tx) => tx.insert(documents).values({
        tenantId: alpha,
        clientId: betaClient[0]!.id,   // another tenant's client
        complianceType: 'GSTR-3B',
        name: 'Sales register',
      })),
      (err: unknown) => pgCode(err) === '23503',
      'the composite (tenant_id, client_id) FK should reject it',
    );
  });
});
