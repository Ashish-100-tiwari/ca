/**
 * Tenant self-service: the tenant's own settings row, and its credentials.
 *
 * The credential endpoints are write-only by design. There is no route that returns a
 * stored app password — not to the dashboard, not to an operator, not for "let me just
 * check it's right". If a firm's password is wrong they re-enter it. Anything else means
 * building a path by which the plaintext leaves the vault over HTTP, and once that path
 * exists it will eventually be logged, cached or screenshotted.
 */
import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant } from '../../db/client.ts';
import { errors, tenants } from '../../db/schema.ts';
import {
  CREDENTIAL_KINDS, listCredentials, putCredential, rotateDataKey,
} from '../../vault/vault.ts';
import { tenantOf } from '../auth.ts';

const patchTenant = z.strictObject({
  firmName: z.string().trim().min(1).max(200).optional(),
  timezone: z.string().trim().min(1).optional(),
  partnerEmail: z.email().optional(),
  fromEmail: z.email().optional(),
  dailySendCap: z.number().int().min(1).max(2000).optional(),
});

/**
 * Shapes for `meta`, per credential kind. Only non-secret companions belong here — the
 * vault rejects anything whose key name looks like a secret, but a positive allowlist per
 * kind is the stronger guarantee, so these are strict objects.
 */
const META_SCHEMAS = {
  gmail_smtp: z.strictObject({
    host: z.string().trim().min(1).default('smtp.gmail.com'),
    port: z.number().int().min(1).max(65535).default(465),
    user: z.email(),
    secure: z.boolean().default(true),
  }),
  gmail_imap: z.strictObject({
    host: z.string().trim().min(1).default('imap.gmail.com'),
    port: z.number().int().min(1).max(65535).default(993),
    user: z.email(),
    secure: z.boolean().default(true),
  }),
  ai_key: z.strictObject({
    provider: z.enum(['groq']).default('groq'),
    model: z.string().trim().min(1).default('llama-3.3-70b-versatile'),
    baseUrl: z.url().default('https://api.groq.com/openai/v1'),
  }),
} as const;

export function registerTenantRoutes(app: FastifyInstance, masterKey: Buffer): void {
  app.get('/v1/tenant', async (req, reply) => {
    const tenantId = tenantOf(req);
    const rows = await withTenant(tenantId, (tx) =>
      tx.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1));
    if (!rows[0]) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: rows[0] });
  });

  app.patch('/v1/tenant', async (req, reply) => {
    const parsed = patchTenant.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    if (Object.keys(parsed.data).length === 0) {
      return reply.code(400).send({ error: 'empty patch' });
    }
    const tenantId = tenantOf(req);
    const rows = await withTenant(tenantId, (tx) =>
      tx.update(tenants).set(parsed.data).where(eq(tenants.id, tenantId)).returning());
    if (!rows[0]) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: rows[0] });
  });

  /** Metadata only: which credentials exist, on which key version, last rotated when. */
  app.get('/v1/credentials', async (req, reply) => {
    const tenantId = tenantOf(req);
    const rows = await withTenant(tenantId, (tx) => listCredentials(tx, tenantId));
    return reply.send({
      data: rows,
      missing: CREDENTIAL_KINDS.filter((k) => !rows.some((r) => r.kind === k)),
    });
  });

  app.put('/v1/credentials/:kind', async (req, reply) => {
    const params = z.object({ kind: z.enum(CREDENTIAL_KINDS) }).safeParse(req.params);
    if (!params.success) {
      return reply.code(400).send({ error: 'unknown credential kind', expected: CREDENTIAL_KINDS });
    }
    const kind = params.data.kind;
    const parsed = z.strictObject({
      value: z.string().min(1).max(4096),
      meta: META_SCHEMAS[kind],
    }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }

    const tenantId = tenantOf(req);
    await withTenant(tenantId, (tx) =>
      putCredential(tx, tenantId, kind, parsed.data.value, parsed.data.meta, masterKey));

    // 204: there is nothing safe to echo back.
    return reply.code(204).send();
  });

  /**
   * Mint a new data key and re-encrypt this tenant's credentials under it. Cheap enough
   * to run on a schedule, and the thing to run immediately if a database dump is ever
   * suspected of having leaked.
   */
  app.post('/v1/credentials/rotate', async (req, reply) => {
    const tenantId = tenantOf(req);
    const result = await withTenant(tenantId, (tx) => rotateDataKey(tx, tenantId, masterKey));
    return reply.send(result);
  });

  app.get('/v1/errors', async (req, reply) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'bad query' });
    const rows = await withTenant(tenantOf(req), (tx) =>
      tx.select().from(errors).orderBy(desc(errors.occurredAt)).limit(query.data.limit));
    return reply.send({ data: rows });
  });
}
