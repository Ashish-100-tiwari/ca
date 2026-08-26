/**
 * Internal API authentication.
 *
 * Phase 1 has no end-user accounts — the only callers are our own processes (the
 * importer, and later the email engine and scheduler). One shared bearer token,
 * compared in constant time, is the honest weight for that. Per-user auth and sessions
 * arrive with the dashboard in Phase 5; putting them in now would be scaffolding
 * around a door nobody uses yet.
 *
 * The tenant comes from an X-Tenant-Id header rather than the token, so a caller cannot
 * widen its own scope by editing a claim. The token authenticates *our infrastructure*;
 * the header selects which tenant's transaction to open. Every read and write is then
 * fenced by RLS regardless of what the handler does.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Secret } from '../vault/crypto.ts';
import { assertUuid } from '../db/client.ts';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId?: string;
  }
}

const BEARER = /^Bearer (.+)$/;

export function makeAuthHook(token: string) {
  const expected = new Secret(token);
  return async function requireInternalToken(req: FastifyRequest, reply: FastifyReply) {
    const match = BEARER.exec(req.headers.authorization ?? '');
    if (!match?.[1] || !expected.equals(match[1])) {
      // No detail: "bad token" and "no token" are the same answer to a caller.
      await reply.code(401).send({ error: 'unauthorized' });
    }
  };
}

/**
 * Resolves and validates the tenant header. Rejecting a malformed uuid here keeps a
 * junk value from reaching set_config, where it would abort the transaction with a
 * Postgres cast error instead of a clean 400.
 */
export async function requireTenant(req: FastifyRequest, reply: FastifyReply) {
  const raw = req.headers['x-tenant-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) {
    await reply.code(400).send({ error: 'missing X-Tenant-Id header' });
    return;
  }
  try {
    req.tenantId = assertUuid(value, 'X-Tenant-Id');
  } catch {
    await reply.code(400).send({ error: 'X-Tenant-Id is not a uuid' });
  }
}

export function tenantOf(req: FastifyRequest): string {
  if (!req.tenantId) throw new Error('tenantOf called without the requireTenant hook');
  return req.tenantId;
}
