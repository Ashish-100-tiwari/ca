/**
 * Cross-tenant routes. Everything here runs as ca_admin (BYPASSRLS) and is therefore
 * kept to the minimum that genuinely cannot be tenant-scoped: creating a tenant, listing
 * tenants for the operator, and recording a platform-level error that belongs to nobody.
 *
 * A tenant-attributable error goes through the tenant path instead, so RLS still applies
 * to it. The distinction is worth keeping: it means an audit of BYPASSRLS use has a short
 * list to read.
 */
import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withAdmin, withTenant } from '../../db/client.ts';
import { errors, tenants } from '../../db/schema.ts';
import { ensureDataKey } from '../../vault/vault.ts';

const createTenant = z.strictObject({
  firmName: z.string().trim().min(1).max(200),
  partnerEmail: z.email(),
  fromEmail: z.email(),
  timezone: z.string().trim().min(1).default('Asia/Kolkata'),
  plan: z.enum(['phase0', 'starter', 'pro']).default('phase0'),
  /**
   * Well under Gmail's own ceiling (~500/day consumer, ~2,000 Workspace). The point of a
   * cap in our code is to fail loudly with a deferred queue rather than have Google
   * throttle the firm's actual mailbox, which affects their human correspondence too.
   */
  dailySendCap: z.number().int().min(1).max(2000).default(300),
});

const reportError = z.strictObject({
  tenantId: z.uuid().optional(),
  source: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(4000),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export function registerAdminRoutes(app: FastifyInstance, masterKey: Buffer): void {
  app.post('/internal/tenants', async (req, reply) => {
    const parsed = createTenant.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    const values = parsed.data;

    const tenant = await withAdmin(`provision tenant ${values.firmName}`, async (tx) => {
      const rows = await tx.insert(tenants).values(values).returning();
      const row = rows[0];
      if (!row) throw new Error('tenant insert returned no row');
      // Mint the vault key now, in the same transaction. A tenant without one is a
      // half-provisioned tenant, and the first credential write would create it anyway —
      // better that provisioning either fully succeeds or leaves nothing behind.
      await ensureDataKey(tx, row.id, masterKey);
      return row;
    });

    return reply.code(201).send({ data: tenant });
  });

  app.get('/internal/tenants', async (_req, reply) => {
    const rows = await withAdmin('list tenants for the operator', (tx) =>
      tx.select({
        id: tenants.id,
        firmName: tenants.firmName,
        status: tenants.status,
        plan: tenants.plan,
        timezone: tenants.timezone,
        createdAt: tenants.createdAt,
      }).from(tenants).orderBy(desc(tenants.createdAt)));
    return reply.send({ data: rows });
  });

  app.patch('/internal/tenants/:id/status', async (req, reply) => {
    const params = z.object({ id: z.uuid() }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const parsed = z.strictObject({
      status: z.enum(['active', 'suspended', 'closed']),
    }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }

    const rows = await withAdmin(`set tenant ${params.data.id} status`, (tx) =>
      tx.update(tenants).set({ status: parsed.data.status })
        .where(eq(tenants.id, params.data.id)).returning());
    if (!rows[0]) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: rows[0] });
  });

  /**
   * The error sink. Phase 0 wrote a row to an Error_Log tab and emailed the partner; this
   * is the same idea with a schema. Deliberately permissive about `payload` — an error
   * report that gets rejected for shape is an error report you never see.
   */
  app.post('/internal/errors', async (req, reply) => {
    const parsed = reportError.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    const { tenantId, source, message, payload } = parsed.data;

    if (tenantId) {
      // Tenant-attributable: insert under RLS, so a wrong tenant id is refused rather
      // than silently filed against someone else.
      const rows = await withTenant(tenantId, (tx) =>
        tx.insert(errors).values({ tenantId, source, message, payload }).returning({ id: errors.id }));
      return reply.code(201).send({ id: rows[0]?.id ?? null });
    }

    const rows = await withAdmin(`platform error from ${source}`, (tx) =>
      tx.insert(errors).values({ source, message, payload }).returning({ id: errors.id }));
    return reply.code(201).send({ id: rows[0]?.id ?? null });
  });
}
