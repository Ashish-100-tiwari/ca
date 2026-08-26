/**
 * The document receipt transition, over the real HTTP stack.
 *
 * Uses app.inject() rather than a listening socket: routing, hooks, the auth scopes and the
 * error handler all run, so this covers the part a direct call to the query would not —
 * notably that /v1/* really is behind both the token and the tenant-header hook.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { closePools, withTenant } from '../../src/db/client.ts';
import { clients, documents } from '../../src/db/schema.ts';
import { buildServer } from '../../src/api/server.ts';
import { loadApiConfig } from '../../src/config.ts';
import { createTestTenant, dbSkip, dropTestTenant, testMasterKey } from './helpers.ts';

describe('marking a document received', { skip: dbSkip }, () => {
  let app: FastifyInstance;
  let tenantId = '';
  let token = '';

  // The return type is annotated because inject() is overloaded on whether a callback is
  // passed, and without it TypeScript resolves to the chainable-builder overload.
  const post = (
    id: string, body: Record<string, unknown> = {},
  ): Promise<LightMyRequestResponse> => app.inject({
    method: 'POST',
    url: `/v1/documents/${id}/received`,
    headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    payload: body,
  });

  /** Creates a document in the given state and returns its id. */
  async function makeDoc(name: string, status: string, attempts: number): Promise<string> {
    return withTenant(tenantId, async (tx) => {
      const client = await tx.select({ id: clients.id }).from(clients).limit(1);
      const rows = await tx.insert(documents).values({
        tenantId,
        clientId: client[0]!.id,
        complianceType: 'GSTR-3B',
        name,
        status,
        attempts,
      }).returning({ id: documents.id });
      return rows[0]!.id;
    });
  }

  before(async () => {
    tenantId = await createTestTenant('documents-api');
    const config = loadApiConfig();
    token = config.INTERNAL_API_TOKEN;
    app = buildServer(config, testMasterKey);
    await app.ready();
    await withTenant(tenantId, (tx) => tx.insert(clients).values({
      tenantId, clientRef: 'CL-001', name: 'Sharma', email: 'ops@sharma.test.invalid',
    }));
  });

  after(async () => {
    await app.close();
    await dropTestTenant(tenantId);
    await closePools();
  });

  it('receives a pending document and sets the timestamp with it', async () => {
    const id = await makeDoc('Sales register', 'pending', 1);
    const res = await post(id, { receivedAt: '2026-08-24T10:00:00Z' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.data.status, 'received');
    assert.equal(body.data.receivedAt, '2026-08-24T10:00:00.000Z');
    assert.equal(body.alreadyReceived, false);
  });

  it('receives a STALLED document — the case the chase cap creates', async () => {
    // A stalled document is one automation gave up on and handed to the partner, which
    // makes it the likeliest of all to arrive after a phone call. Before this was fixed the
    // update matched no rows and the response said alreadyReceived: true about a document
    // that had never been received.
    const id = await makeDoc('Purchase register', 'stalled', 7);
    const res = await post(id);
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.data.status, 'received');
    assert.ok(body.data.receivedAt, 'the paired CHECK constraint requires this');
    assert.equal(body.alreadyReceived, false);
    assert.equal(body.data.attempts, 7, 'the chase history is not rewritten');
  });

  it('is idempotent and does not move received_at on a repeat call', async () => {
    const id = await makeDoc('Bank statement', 'pending', 0);
    const first = await post(id, { receivedAt: '2026-08-20T08:00:00Z' });
    const second = await post(id, { receivedAt: '2026-08-24T08:00:00Z' });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().alreadyReceived, true);
    assert.equal(second.json().data.receivedAt, first.json().data.receivedAt,
      'a redelivered IMAP message must not rewrite history');
  });

  it('does not claim a cancelled document was already received', async () => {
    const id = await makeDoc('Ledger', 'cancelled', 2);
    const res = await post(id);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().alreadyReceived, false, 'that would be an undetectable lie');
    assert.equal(res.json().data.status, 'cancelled', 'reviving it needs a deliberate change');
  });

  it('404s for a document in another tenant, via RLS rather than a check', async () => {
    const other = await createTestTenant('documents-api-other');
    try {
      const foreign = await withTenant(other, async (tx) => {
        const c = await tx.insert(clients).values({
          tenantId: other, clientRef: 'CL-X', name: 'Other', email: 'x@test.invalid',
        }).returning({ id: clients.id });
        const d = await tx.insert(documents).values({
          tenantId: other, clientId: c[0]!.id, complianceType: 'ITR', name: 'Form 16',
        }).returning({ id: documents.id });
        return d[0]!.id;
      });
      assert.equal((await post(foreign)).statusCode, 404);

      // And it is untouched, not merely invisible.
      const still = await withTenant(other, (tx) =>
        tx.select({ status: documents.status }).from(documents).where(eq(documents.id, foreign)));
      assert.equal(still[0]!.status, 'pending');
    } finally {
      await dropTestTenant(other);
    }
  });

  it('refuses the call with no tenant header, before it reaches any query', async () => {
    const id = await makeDoc('Trial balance', 'pending', 0);
    const res = await app.inject({
      method: 'POST',
      url: `/v1/documents/${id}/received`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 400);
  });

  it('refuses the call with no token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/documents/00000000-0000-4000-8000-000000000000/received',
      headers: { 'x-tenant-id': tenantId },
    });
    assert.equal(res.statusCode, 401);
  });
});
