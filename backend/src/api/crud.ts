/**
 * A small CRUD factory for the entity routes.
 *
 * Six of the tables need the same five endpoints over different columns. Written out by
 * hand that is ~300 lines of near-identical code, where a copy-paste slip (the wrong
 * table in one WHERE clause) is both easy to make and hard to spot in review. So the
 * shape lives here once, and each entity contributes only what actually differs: its
 * table, its zod schemas, and which columns may be filtered on.
 *
 * The trade is that drizzle's types do not survive being made generic over "any table",
 * so the query builders below take a cast. Every value that reaches SQL is still
 * parameterised by drizzle, and every column name is resolved against the real table via
 * getTableColumns() rather than taken from the request — a filter key that is not a
 * column is a 400, not a query fragment.
 */
import { and, asc, desc, eq, getTableColumns, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant } from '../db/client.ts';
import { tenantOf } from './auth.ts';

export type CrudSpec = {
  /** URL segment, e.g. 'clients' -> /v1/clients */
  path: string;
  table: PgTable;
  /** Body schema for POST. Must be strict: tenant_id is ours to set, never the caller's. */
  create: z.ZodType<Record<string, unknown>>;
  /** Body schema for PATCH, all-optional. Omit to make the entity append-only. */
  update?: z.ZodType<Record<string, unknown>>;
  /** Property names permitted as query filters. */
  filters?: readonly string[];
  /** Default sort column; descending. */
  orderBy?: string;
};

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  order: z.enum(['asc', 'desc']).default('desc'),
});

const idParam = z.object({ id: z.uuid() });

export function registerCrud(app: FastifyInstance, spec: CrudSpec): void {
  const columns = getTableColumns(spec.table) as Record<string, never>;
  const filterable = new Set(spec.filters ?? []);
  const sortColumn = columns[spec.orderBy ?? 'createdAt'] ?? columns['createdAt'];
  if (!sortColumn) {
    throw new Error(`${spec.path}: no sort column (${spec.orderBy ?? 'createdAt'} is not a column)`);
  }
  for (const key of filterable) {
    if (!columns[key]) throw new Error(`${spec.path}: filter ${key} is not a column`);
  }
  // Guard the factory's core assumption rather than trusting it.
  if (!columns['tenantId']) throw new Error(`${spec.path}: table has no tenant_id column`);
  if (!columns['id']) throw new Error(`${spec.path}: table has no id column`);

  const base = `/v1/${spec.path}`;
  // Casts confined to these two locals; see the file header.
  const table = spec.table as never;
  const col = (key: string) => columns[key] as never;

  app.get(base, async (req, reply) => {
    const parsedQuery = listQuery.safeParse(req.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({ error: 'bad query', issues: parsedQuery.error.issues });
    }
    const { limit, offset, order } = parsedQuery.data;

    const conditions: SQL[] = [];
    for (const [key, value] of Object.entries(req.query as Record<string, unknown>)) {
      if (key === 'limit' || key === 'offset' || key === 'order') continue;
      if (!filterable.has(key)) {
        return reply.code(400).send({
          error: `cannot filter on ${JSON.stringify(key)}`,
          filterable: [...filterable],
        });
      }
      conditions.push(eq(col(key), value as never));
    }

    const tenantId = tenantOf(req);
    const rows = await withTenant(tenantId, async (tx) => {
      const q = tx.select().from(table).$dynamic();
      if (conditions.length) q.where(and(...conditions));
      return q
        .orderBy(order === 'asc' ? asc(sortColumn as never) : desc(sortColumn as never))
        .limit(limit)
        .offset(offset);
    });
    return reply.send({ data: rows, limit, offset });
  });

  app.get(`${base}/:id`, async (req, reply) => {
    const parsed = idParam.safeParse(req.params);
    if (!parsed.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const rows = await withTenant(tenantOf(req), (tx) =>
      tx.select().from(table).where(eq(col('id'), parsed.data.id as never)).limit(1));
    const row = rows[0];
    // RLS makes "another tenant's row" and "no such row" indistinguishable here, which
    // is the correct behaviour: a 404 leaks nothing about other tenants' data.
    if (!row) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: row });
  });

  app.post(base, async (req, reply) => {
    const parsed = spec.create.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    }
    const tenantId = tenantOf(req);
    const rows = await withTenant(tenantId, (tx) =>
      tx.insert(table).values({ ...parsed.data, tenantId } as never).returning());
    return reply.code(201).send({ data: rows[0] });
  });

  if (spec.update) {
    const updateSchema = spec.update;
    app.patch(`${base}/:id`, async (req, reply) => {
      const params = idParam.safeParse(req.params);
      if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
      }
      if (Object.keys(parsed.data).length === 0) {
        return reply.code(400).send({ error: 'empty patch' });
      }

      const rows = await withTenant(tenantOf(req), (tx) =>
        tx.update(table)
          .set(parsed.data as never)
          .where(eq(col('id'), params.data.id as never))
          .returning());
      const row = rows[0];
      if (!row) return reply.code(404).send({ error: 'not found' });
      return reply.send({ data: row });
    });
  }
}
