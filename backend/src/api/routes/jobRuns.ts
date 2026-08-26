/**
 * Job-run routes. The claim endpoint is the one that matters — see domain/jobRuns.ts for
 * why it exists and why "already claimed" is a 200 with claimed:false rather than a 409.
 * Callers should branch on the field, not on the status code, because a duplicate claim
 * is a normal, expected outcome of a healthy retry.
 */
import { and, desc, eq, gte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant } from '../../db/client.ts';
import { jobRuns, tenants } from '../../db/schema.ts';
import { claimJobRun, releaseJobRun, settleJobRun, todayInTimezone } from '../../domain/jobRuns.ts';
import { tenantOf } from '../auth.ts';
import { entityRef } from './entities.ts';

const claimBody = z.strictObject({
  kind: z.string().trim().min(1).max(64),
  entityRef,
  stage: z.string().trim().min(1).max(64),
  /** Omit to use today in the tenant's own timezone, which is almost always what you want. */
  runDate: z.iso.date().optional(),
});

const settleBody = z.strictObject({
  status: z.enum(['sent', 'failed', 'skipped']),
  detail: z.string().max(2000).optional(),
});

export function registerJobRunRoutes(app: FastifyInstance): void {
  app.post('/v1/job-runs/claim', async (req, reply) => {
    const parsed = claimBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    const tenantId = tenantOf(req);

    const result = await withTenant(tenantId, async (tx) => {
      let runDate = parsed.data.runDate;
      if (!runDate) {
        const rows = await tx.select({ timezone: tenants.timezone }).from(tenants)
          .where(eq(tenants.id, tenantId)).limit(1);
        const timezone = rows[0]?.timezone;
        if (!timezone) return null;   // tenant does not exist, or RLS hid it
        runDate = await todayInTimezone(tx, timezone);
      }
      const claim = await claimJobRun(tx, { tenantId, ...parsed.data, runDate });
      return { ...claim, runDate };
    });

    if (!result) return reply.code(404).send({ error: 'unknown tenant' });
    return reply.send(result);
  });

  app.post('/v1/job-runs/:id/settle', async (req, reply) => {
    const params = z.object({ id: z.uuid() }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const parsed = settleBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    const tenantId = tenantOf(req);
    const ok = await withTenant(tenantId, (tx) =>
      settleJobRun(tx, tenantId, params.data.id, parsed.data.status, parsed.data.detail));
    if (!ok) return reply.code(404).send({ error: 'not found' });
    return reply.send({ ok: true });
  });

  /** Undo a claim so the next run can retry. Only for a send that provably did not go out. */
  app.delete('/v1/job-runs/:id/claim', async (req, reply) => {
    const params = z.object({ id: z.uuid() }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const tenantId = tenantOf(req);
    const released = await withTenant(tenantId, (tx) =>
      releaseJobRun(tx, tenantId, params.data.id));
    if (!released) {
      return reply.code(409).send({
        error: 'not releasable — it is already settled, or does not exist',
      });
    }
    return reply.send({ released: true });
  });

  app.get('/v1/job-runs', async (req, reply) => {
    const query = z.object({
      since: z.iso.date().optional(),
      kind: z.string().optional(),
      status: z.enum(['claimed', 'sent', 'failed', 'skipped']).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }).safeParse(req.query);
    if (!query.success) {
      return reply.code(400).send({ error: 'bad query', issues: query.error.issues });
    }
    const { since, kind, status, limit } = query.data;

    const rows = await withTenant(tenantOf(req), (tx) => {
      const filters = [
        ...(since ? [gte(jobRuns.runDate, since)] : []),
        ...(kind ? [eq(jobRuns.kind, kind)] : []),
        ...(status ? [eq(jobRuns.status, status)] : []),
      ];
      const q = tx.select().from(jobRuns).$dynamic();
      if (filters.length) q.where(and(...filters));
      return q.orderBy(desc(jobRuns.createdAt)).limit(limit);
    });
    return reply.send({ data: rows, limit });
  });
}
