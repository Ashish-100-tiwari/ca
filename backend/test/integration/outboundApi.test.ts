/**
 * `POST /v1/messages/outbound`, over the real HTTP stack.
 *
 * This route exists because the plain CRUD `POST /v1/messages` cannot queue a *sendable*
 * message — a row written that way has no `Message-ID` and the queue refuses it. So the two
 * things worth proving here are that what this route writes is sendable, and that a refusal
 * arrives as a reported outcome rather than as a swallowed one or a 500.
 *
 * Each test gets its own document, because threading is resolved from `entity_ref` alone:
 * two tests sharing one document would silently share one conversation.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { closePools, withTenant, type Tx } from '../../src/db/client.ts';
import { clients, documents, messages } from '../../src/db/schema.ts';
import { buildServer } from '../../src/api/server.ts';
import { loadApiConfig } from '../../src/config.ts';
import { CONTACT_HOURLY_LIMIT } from '../../src/email/quota.ts';
import { createTestTenant, dbSkip, dropTestTenant, testMasterKey } from './helpers.ts';

describe('queueing outbound mail over the API', { skip: dbSkip }, () => {
  let app: FastifyInstance;
  let tenantId = '';
  let token = '';
  let clientId = '';

  const post = (body: unknown): Promise<LightMyRequestResponse> => app.inject({
    method: 'POST',
    url: '/v1/messages/outbound',
    headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    payload: body as Record<string, unknown>,
  });

  /** A fresh document, so each test's threading is its own. */
  const newDocument = async (name: string): Promise<string> => withTenant(tenantId, async (tx: Tx) => {
    const [doc] = await tx.insert(documents).values({
      tenantId, clientId, complianceType: 'GSTR-3B', name, status: 'pending',
    }).returning({ id: documents.id });
    return doc!.id;
  });

  const rowById = (id: string) => withTenant(tenantId, async (tx: Tx) => {
    const [row] = await tx.select().from(messages).where(eq(messages.id, id));
    return row;
  });

  const messageCount = () => withTenant(tenantId, async (tx: Tx) => {
    const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(messages)
      .where(eq(messages.tenantId, tenantId));
    return row!.n;
  });

  before(async () => {
    tenantId = await createTestTenant('outbound-api');
    const config = loadApiConfig();
    token = config.INTERNAL_API_TOKEN;
    app = buildServer(config, testMasterKey);
    await app.ready();

    clientId = await withTenant(tenantId, async (tx: Tx) => {
      const [client] = await tx.insert(clients).values({
        tenantId, clientRef: 'CL-OUT', name: 'Sharma Traders', email: 'ops@sharma.test.invalid',
      }).returning({ id: clients.id });
      return client!.id;
    });
  });

  after(async () => {
    await app.close();
    await dropTestTenant(tenantId);
    await closePools();
  });

  it('queues a message the sender can actually send', async () => {
    const documentId = await newDocument('Sales register');
    const res = await post({
      contact: 'first@sharma.test.invalid',
      subject: 'Sales register for August',
      body: 'Please send the sales register.',
      entityRef: `document:${documentId}`,
    });
    assert.equal(res.statusCode, 201);
    const payload = res.json();
    assert.equal(payload.queued, true);

    const row = await rowById(payload.data.id);
    // Exactly the three things drainQueue checks before it will send anything.
    assert.equal(row!.status, 'queued');
    assert.ok(row!.messageId, 'a Message-ID is minted here, not at send time');
    assert.ok(row!.body);
    // Minted from the From domain, because Gmail rewrites an id whose domain does not match
    // the authenticated sender — and a rewritten id is one no reply can ever match.
    assert.match(row!.messageId!, /@test\.invalid$/);
    assert.equal(row!.threadId, row!.messageId, 'the first message in a thread is its own root');
    assert.equal(row!.entityRef, `document:${documentId}`);
    assert.equal(row!.direction, 'outbound');
    assert.equal(payload.data.messageId, row!.messageId, 'the caller is told the id on the wire');
  });

  it('threads a follow-up onto the first message', async () => {
    const documentId = await newDocument('Purchase register');
    const first = (await post({
      contact: 'threaded@sharma.test.invalid',
      subject: 'Purchase register for August',
      body: 'Please send the purchase register.',
      entityRef: `document:${documentId}`,
    })).json();
    assert.equal(first.queued, true);

    const second = (await post({
      contact: 'threaded@sharma.test.invalid',
      subject: 'ignored — the thread supplies the subject',
      body: 'A gentle reminder.',
      entityRef: `document:${documentId}`,
    })).json();
    assert.equal(second.queued, true);

    const row = await rowById(second.data.id);
    assert.equal(row!.threadId, first.data.threadId, 'the same conversation');
    assert.equal(row!.inReplyTo, first.data.messageId);
    assert.match(row!.referencesHeader ?? '', new RegExp(`<${first.data.messageId}>`));
    // Threading is only half headers: a client scanning their inbox groups by subject too,
    // so the follow-up keeps the original with one Re: rather than the caller's placeholder.
    assert.equal(row!.subject, 'Re: Purchase register for August');
  });

  it('reports the rate limit as an outcome, not an error', async () => {
    const contact = `flood-${randomUUID().slice(0, 8)}@sharma.test.invalid`;
    const send = () => post({ contact, subject: 'Reminder', body: 'Due soon.' });

    for (let i = 0; i < CONTACT_HOURLY_LIMIT; i += 1) {
      assert.equal((await send()).statusCode, 201, 'under the limit these are ordinary queues');
    }

    const res = await send();
    assert.equal(res.statusCode, 202, 'the per-contact hourly limit refuses the next one');
    const payload = res.json();
    assert.equal(payload.queued, false);
    assert.match(payload.reason, /rate limit/);

    // 202 and not 400: the decision is recorded where the firm can see it. "Why did my client
    // never get the reminder" is answerable from the row rather than from a log line.
    const row = await rowById(payload.data.id);
    assert.equal(row!.status, 'skipped');
    assert.match(row!.error ?? '', /rate limit/);
    assert.equal(row!.messageId, null, 'nothing was sent, so there is no id on any wire');
  });

  it('lets an escalation to the partner past the limit when asked', async () => {
    const contact = `partner-${randomUUID().slice(0, 8)}@test.invalid`;
    for (let i = 0; i < CONTACT_HOURLY_LIMIT; i += 1) {
      assert.equal((await post({ contact, subject: 'Reminder', body: 'Due soon.' })).statusCode, 201);
    }
    const res = await post({
      contact, subject: 'Escalation', body: 'Three clients are overdue.', bypassRateLimit: true,
    });
    assert.equal(res.statusCode, 201, 'the partner may hear about many clients in one hour');
  });

  it('refuses an address that is not an address, recording nothing', async () => {
    const countBefore = await messageCount();
    const res = await post({ contact: 'not-an-address', subject: 'Hi', body: 'Hello.' });
    assert.equal(res.statusCode, 400);
    assert.match(JSON.stringify(res.json()), /is not an address/);
    assert.equal(await messageCount(), countBefore,
      'nothing to record it against, so nothing recorded');
  });

  it('records a role address as skipped rather than rejecting it', async () => {
    // A `noreply@` recipient is a well-formed address and a real decision not to write to it,
    // which is the difference between this and the malformed case above.
    const res = await post({
      contact: 'noreply@sharma.test.invalid', subject: 'Reminder', body: 'Due soon.',
    });
    assert.equal(res.statusCode, 202);
    const row = await rowById(res.json().data.id);
    assert.equal(row!.status, 'skipped');
    assert.match(row!.error ?? '', /role address/);
  });

  it('rejects an unknown field rather than ignoring it', async () => {
    // strictObject: a caller passing `messageId` is trying to set something this route owns,
    // and quietly dropping it would leave them believing they had set it.
    const countBefore = await messageCount();
    const res = await post({
      contact: 'strict@sharma.test.invalid', subject: 'Hi', body: 'Hello.',
      messageId: 'caller-supplied@elsewhere.example',
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /invalid body/);
    assert.equal(await messageCount(), countBefore);
  });

  it('rejects an empty body, which would be queued and then refused by the sender', async () => {
    const res = await post({ contact: 'blank@sharma.test.invalid', subject: 'Hi', body: '   ' });
    assert.equal(res.statusCode, 400);
  });

  it('is behind the tenant header, like every other /v1 route', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages/outbound',
      headers: { authorization: `Bearer ${token}` },
      payload: { contact: 'ops@sharma.test.invalid', subject: 'Hi', body: 'Hello.' },
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /X-Tenant-Id/);
  });

  it('is behind the API token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages/outbound',
      headers: { 'x-tenant-id': tenantId },
      payload: { contact: 'ops@sharma.test.invalid', subject: 'Hi', body: 'Hello.' },
    });
    assert.equal(res.statusCode, 401);
    // And nothing was queued on the way to being refused.
    const rows = await withTenant(tenantId, (tx: Tx) => tx.select().from(messages)
      .where(and(eq(messages.tenantId, tenantId), eq(messages.contact, 'ops@sharma.test.invalid'))));
    assert.equal(rows.length, 0);
  });
});
