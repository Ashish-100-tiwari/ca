/**
 * Sessions: opaque tokens in Postgres, and the reason the dashboard needs no JWT.
 *
 * A signed token that carries `{tenant_id, role}` would let the API skip a database read, and it
 * would also mean a suspended user staying logged in until their token expired and a stolen token
 * being unrevocable. This system's whole tenancy story is decision 1 — Postgres decides, not the
 * application — and a claim the application unpacks and trusts is the other design. So the token
 * is 32 random bytes with no meaning, and the row it points at is the truth.
 *
 * **The cookie carries the tenant, and that is not a security hole.** The value is:
 *
 *     <tenant uuid>.<token>
 *
 * The tenant half is a *routing hint*, not a claim. It exists so session validation can run in a
 * normal `withTenant` transaction as `ca_app` — the alternative is looking a token up across all
 * tenants, which means `ca_admin` and BYPASSRLS on the hot path of every single request, and the
 * README's promise that `grep DATABASE_ADMIN_URL` finds every cross-tenant code path would then
 * be true but useless. Editing the tenant half does not widen anything: the lookup is
 * `token_hash = $1` inside a transaction fenced to that tenant, so a real token with a wrong
 * tenant matches no visible row and a real tenant with no token matches nothing either. The token
 * remains the only secret, and RLS is still what enforces the boundary.
 *
 * Login is the one genuinely cross-tenant read — email arrives without a tenant, and finding
 * which firm it belongs to is the lookup — so it uses `withAdmin` with a reason, which is exactly
 * what that function is for.
 *
 * **The token is hashed at rest.** `sessions.token_hash` is SHA-256 of the token and the token
 * itself is never stored, so a database backup is not a stack of live logins. SHA-256 and not
 * scrypt: the input is 32 bytes of CSPRNG output, so there is no dictionary to attack and the
 * only property needed is that the stored form is not replayable. Stretching a random 256-bit
 * secret buys nothing and would put a 50ms hash on every request.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { assertUuid } from '../db/client.ts';
import { sessions, users } from '../db/schema.ts';

/**
 * Idle timeout, and a hard cap that no amount of activity extends.
 *
 * Twelve hours of idle is a working day: a partner who logs in at 9am is not asked again after
 * lunch, and a laptop left open in a client's office is not a standing session next morning. The
 * thirty-day cap is what makes "log everyone out" possible without a manual delete — a stolen
 * token that is being kept warm by an attacker's own traffic still dies on the absolute deadline.
 */
export const IDLE_TIMEOUT_MS = 12 * 60 * 60 * 1000;
export const ABSOLUTE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * `last_seen_at` is only written when it is this stale, so a dashboard that polls does not turn
 * every read into a write. The idle window is twelve hours; being up to a minute pessimistic
 * about the last hit costs nothing.
 */
export const TOUCH_INTERVAL_MS = 60 * 1000;

export const COOKIE_NAME = 'ca_session';

const TOKEN_BYTES = 32;

export const hashToken = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

/** base64url, so the value needs no escaping in a Set-Cookie header. */
export const mintToken = (): string => randomBytes(TOKEN_BYTES).toString('base64url');

export const cookieValue = (tenantId: string, token: string): string => `${tenantId}.${token}`;

export type ParsedCookie = { tenantId: string; token: string };

/**
 * Split and validate, without touching the database.
 *
 * Rejecting a malformed uuid here rather than at the query is the same reasoning as
 * `requireTenant` in api/auth.ts: a junk value reaching `set_config` aborts the transaction with
 * a Postgres cast error, which is a 500 for what is really a bad cookie.
 */
export function parseCookie(raw: string | undefined): ParsedCookie | null {
  if (!raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const tenantId = raw.slice(0, dot);
  const token = raw.slice(dot + 1);
  if (!token) return null;
  try {
    assertUuid(tenantId, 'session tenant');
  } catch {
    return null;
  }
  return { tenantId, token };
}

/**
 * Constant-time equality for two hex digests of equal length.
 *
 * Used for the one comparison that is not done by the database: see `validateSession`, where the
 * row is found by an indexed equality and then re-checked here. Belt and braces — an index scan
 * on a hash is not a timing oracle in any practical sense — but the cost is a microsecond.
 */
export function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export type SessionUser = {
  userId: string;
  tenantId: string;
  sessionId: string;
  email: string;
  name: string | null;
  role: 'partner' | 'staff';
};

/**
 * Create a session for a user who has already proved who they are.
 *
 * Takes the plaintext token back out to the caller and stores only its hash, so this is the one
 * moment the token exists in this process. `now` is a parameter for the same reason it is one
 * everywhere else in this codebase: a test that cannot move the clock cannot test an expiry.
 */
export async function createSession(
  tx: Tx,
  user: { id: string; tenantId: string },
  now: Date,
  meta: { userAgent?: string | null; ip?: string | null } = {},
): Promise<{ sessionId: string; token: string; cookie: string; expiresAt: Date }> {
  const token = mintToken();
  const expiresAt = new Date(now.getTime() + IDLE_TIMEOUT_MS);
  const [row] = await tx.insert(sessions).values({
    tenantId: user.tenantId,
    userId: user.id,
    tokenHash: hashToken(token),
    createdAt: now,
    lastSeenAt: now,
    expiresAt,
    // Truncated rather than rejected: a long User-Agent is a browser quirk, not an attack, and
    // failing a login over one would be absurd.
    userAgent: meta.userAgent?.slice(0, 512) ?? null,
    ip: meta.ip?.slice(0, 64) ?? null,
  }).returning({ id: sessions.id });
  if (!row) throw new Error('session insert returned no row');
  return { sessionId: row.id, token, cookie: cookieValue(user.tenantId, token), expiresAt };
}

/**
 * Resolve a cookie to a user, or null.
 *
 * One query, joined to `users`, because a session whose user has been suspended must stop working
 * immediately — that is the property a stateless token cannot have, and reading the user row on
 * every request is the price of it. `revoked_at IS NULL` and both deadlines are in the predicate
 * rather than checked in JavaScript afterwards, so an expired row is not visible to this code at
 * all and cannot be used by a later refactor that forgets the check.
 *
 * Must be called inside a transaction already scoped to `parsed.tenantId`.
 */
export async function validateSession(
  tx: Tx, parsed: ParsedCookie, now: Date,
): Promise<SessionUser | null> {
  const tokenHash = hashToken(parsed.token);
  const [row] = await tx.select({
    sessionId: sessions.id,
    storedHash: sessions.tokenHash,
    userId: users.id,
    tenantId: users.tenantId,
    email: users.email,
    name: users.name,
    role: users.role,
  }).from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(
      eq(sessions.tokenHash, tokenHash),
      isNull(sessions.revokedAt),
      sql`${sessions.expiresAt} > ${now}`,
      sql`${sessions.createdAt} > ${new Date(now.getTime() - ABSOLUTE_LIFETIME_MS)}`,
      eq(users.status, 'active'),
    ))
    .limit(1);

  if (!row || !sameToken(row.storedHash, tokenHash)) return null;

  // The join is on user_id, and RLS fenced both tables to the cookie's tenant. This asserts the
  // invariant rather than trusting it: a session and a user in different tenants would mean a
  // policy has been dropped, and that is a fail-closed situation, not a log line.
  if (row.tenantId !== parsed.tenantId) return null;

  return {
    sessionId: row.sessionId,
    userId: row.userId,
    tenantId: row.tenantId,
    email: row.email,
    name: row.name,
    role: row.role === 'partner' ? 'partner' : 'staff',
  };
}

/**
 * Slide the idle window forward. Separate from `validateSession` so a read is a read.
 *
 * Conditional on staleness, so the common case is one cheap UPDATE ... WHERE that matches no row
 * rather than a write per request. Returns whether it moved, which the tests assert on.
 */
export async function touchSession(tx: Tx, sessionId: string, now: Date): Promise<boolean> {
  const stale = new Date(now.getTime() - TOUCH_INTERVAL_MS);
  const moved = await tx.update(sessions)
    .set({ lastSeenAt: now, expiresAt: new Date(now.getTime() + IDLE_TIMEOUT_MS) })
    .where(and(
      eq(sessions.id, sessionId),
      isNull(sessions.revokedAt),
      lt(sessions.lastSeenAt, stale),
    ))
    .returning({ id: sessions.id });
  return moved.length > 0;
}

/**
 * Log out. Revokes rather than deletes, so "when did this session end, and was it the user or
 * us?" is answerable — the audit log in Phase 5 reads these rows.
 */
export async function revokeSession(tx: Tx, sessionId: string, now: Date): Promise<void> {
  await tx.update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
}

/** Every session a user has, for a password change or a suspension. */
export async function revokeAllForUser(tx: Tx, userId: string, now: Date): Promise<number> {
  const gone = await tx.update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  return gone.length;
}

/**
 * Housekeeping, for the cron that already runs. Deletes rows no longer usable by anyone: past
 * the idle deadline, past the absolute cap, or revoked long enough ago to be beyond audit
 * interest. Not required for correctness — every predicate above stands on its own — which is
 * why it can be a cheap sweep rather than a guaranteed one.
 */
export async function purgeDeadSessions(tx: Tx, now: Date, keepRevokedMs = 7 * 24 * 60 * 60 * 1000): Promise<number> {
  const gone = await tx.delete(sessions)
    .where(or(
      sql`${sessions.expiresAt} < ${now}`,
      sql`${sessions.createdAt} < ${new Date(now.getTime() - ABSOLUTE_LIFETIME_MS)}`,
      sql`${sessions.revokedAt} < ${new Date(now.getTime() - keepRevokedMs)}`,
    ))
    .returning({ id: sessions.id });
  return gone.length;
}
