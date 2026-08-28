/**
 * Authentication for the dashboard, which is a different thing from authentication for our own
 * processes.
 *
 * The API has had two scopes since Phase 1 and this is the third, added rather than bolted onto
 * one of them:
 *
 *   /internal/*  bearer token. Tenant provisioning, platform errors. `ca_admin`.
 *   /v1/*        bearer token + X-Tenant-Id. Our importer, email engine, scheduler. `ca_app`.
 *   /app/*       a session cookie, and *nothing else*. One person, one firm. `ca_app`.
 *
 * The distinction that matters: in `/v1` the caller states the tenant and we believe it, because
 * the caller is our own infrastructure holding a token that proves it. In `/app` the caller states
 * nothing. The tenant and the user are both read out of a session row, so a logged-in senior
 * cannot become a partner, and a partner at one firm cannot address another firm, by editing
 * anything they hold. That is the same reasoning as the existing scopes' — a caller must not be
 * able to widen its own scope — applied to a caller we trust much less.
 *
 * It follows that the dashboard's server must NOT hold `INTERNAL_API_TOKEN` for these calls: it
 * forwards the browser's cookie and gets exactly one firm's data back. The token stays where it
 * was, on the paths that legitimately act across tenants.
 *
 * **CSRF.** The cookie is `SameSite=Lax` and `HttpOnly`, set by the web tier where the domain is
 * known (see web/lib/session.ts). Lax is what stops a cross-site POST carrying it, and it is the
 * primary defence. This scope adds a second, cheap one: for unsafe methods, a request that
 * carries an `Origin` header must have one we recognise. A server-side call from our own web tier
 * sends no `Origin` at all and is unaffected; a browser form posting from evil.example sends one
 * and is refused. Configured via `APP_ORIGINS`; empty means "only requests with no Origin", which
 * is the correct posture for a backend bound to loopback behind the web tier.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { withTenant } from '../db/client.ts';
import {
  COOKIE_NAME, parseCookie, touchSession, validateSession, type SessionUser,
} from '../auth/sessions.ts';

declare module 'fastify' {
  interface FastifyRequest {
    sessionUser?: SessionUser;
  }
}

/**
 * Enough of RFC 6265 to read one cookie, and no dependency.
 *
 * Split on ';' and take the first match: a duplicate cookie name is a client oddity or an
 * attempt at cookie shadowing, and taking the first — the most specific path, per the RFC's
 * ordering — is the same choice a real parser makes. Values are not URL-decoded because the
 * token is base64url by construction and decoding would let `%2E` masquerade as the separator.
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    return value === '' ? undefined : value;
  }
  return undefined;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Refuses an unsafe request that carries an Origin we do not know.
 *
 * Deliberately not a check that Origin is *present*: our own web tier calls this server-side and
 * sends none, and requiring it would break the only legitimate caller while stopping nothing —
 * an attacker's browser is the thing that always sends it.
 */
export function originAllowed(req: FastifyRequest, allowed: readonly string[]): boolean {
  if (!UNSAFE.has(req.method)) return true;
  const raw = req.headers.origin;
  const origin = Array.isArray(raw) ? raw[0] : raw;
  if (!origin || origin === 'null') return true;
  return allowed.includes(origin);
}

/**
 * The hook. Resolves the cookie to a user or answers 401, and slides the idle window forward.
 *
 * One transaction, scoped to the tenant the cookie names, doing the lookup and the touch together:
 * validating in one transaction and touching in another would let a session expire between the
 * two. `touchSession` is conditional on staleness, so this is a read plus a usually-matching-
 * nothing UPDATE rather than a write per request.
 */
export function makeSessionHook(allowedOrigins: readonly string[]) {
  return async function requireSession(req: FastifyRequest, reply: FastifyReply) {
    if (!originAllowed(req, allowedOrigins)) {
      await reply.code(403).send({ error: 'cross-origin request refused' });
      return;
    }

    const parsed = parseCookie(readCookie(req.headers.cookie, COOKIE_NAME));
    if (!parsed) {
      await reply.code(401).send({ error: 'not signed in' });
      return;
    }

    const now = new Date();
    const user = await withTenant(parsed.tenantId, async (tx) => {
      const found = await validateSession(tx, parsed, now);
      if (found) await touchSession(tx, found.sessionId, now);
      return found;
    });

    if (!user) {
      // Same answer for expired, revoked, suspended and forged. The dashboard's response to all
      // four is to show the login form.
      await reply.code(401).send({ error: 'not signed in' });
      return;
    }
    req.sessionUser = user;
  };
}

export function userOf(req: FastifyRequest): SessionUser {
  if (!req.sessionUser) throw new Error('userOf called without the requireSession hook');
  return req.sessionUser;
}

/** For the routes that are inside the scope but must work before there is a session. */
export const COOKIE = COOKIE_NAME;
