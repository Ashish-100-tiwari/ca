/**
 * Logging in: the one genuinely cross-tenant read in the product.
 *
 * An email address arrives with no tenant attached, and working out which firm it belongs to is
 * the lookup — there is no way to do it inside a tenant-scoped transaction, because knowing the
 * tenant is the *result*. So this is `withAdmin` with a reason, which is precisely what that
 * function exists for: the README's claim that `grep DATABASE_ADMIN_URL` finds every cross-tenant
 * code path stays true, and this path is one of the handful it should find.
 *
 * The BYPASSRLS window is kept to a single SELECT. Everything after it — the session row, the
 * `last_login_at` stamp, the opportunistic re-hash — happens in a normal `withTenant` transaction
 * fenced to the tenant that lookup returned, so the only thing the admin role is trusted with is
 * reading one row by an indexed unique key.
 *
 * **Three things happen in a deliberate order**, and the order is the security-relevant part:
 *
 *   1. the throttle is asked *before* any hashing, so a locked-out caller costs no CPU;
 *   2. the password is verified even when the address is unknown, against `DUMMY_HASH`, so the
 *      response time does not answer "does this firm have an account here?";
 *   3. `status` is checked only *after* the password verifies, so "suspended" is told to someone
 *      who has proved they own the account and to nobody else.
 *
 * Failures are one word to the caller. `invalid` covers a wrong password, an unknown address and
 * a malformed one, because a login form that distinguishes them is an account enumerator with a
 * nice UI.
 */
import { and, eq, sql } from 'drizzle-orm';
import { withAdmin, withTenant } from '../db/client.ts';
import { users } from '../db/schema.ts';
import {
  DUMMY_HASH, hashPassword, needsRehash, verifyPassword,
} from './password.ts';
import { createSession, type SessionUser } from './sessions.ts';
import type { LoginThrottle } from './throttle.ts';

export type LoginMeta = { userAgent?: string | null; ip?: string | null };

export type LoginResult =
  | { ok: true; cookie: string; expiresAt: Date; user: SessionUser }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'suspended' }
  | { ok: false; reason: 'throttled'; retryAfterMs: number };

type Candidate = {
  id: string;
  tenantId: string;
  passwordHash: string;
  status: string;
  role: string;
  email: string;
  name: string | null;
};

/**
 * `lower(email) = lower($1)` so the functional unique index from 0007 is used. Written as raw
 * `lower()` on both sides rather than lowercasing in JavaScript, because the index is on the
 * expression and a mismatch between the two normalisations would silently turn a unique lookup
 * into a sequential scan.
 */
async function findByEmail(email: string): Promise<Candidate | null> {
  const rows = await withAdmin('login: resolve an email address to a tenant', (tx) => tx
    .select({
      id: users.id,
      tenantId: users.tenantId,
      passwordHash: users.passwordHash,
      status: users.status,
      role: users.role,
      email: users.email,
      name: users.name,
    })
    .from(users)
    .where(sql`lower(${users.email}) = lower(${email})`)
    .limit(1));
  return rows[0] ?? null;
}

export async function login(
  email: string,
  password: string,
  throttle: LoginThrottle,
  now: Date,
  meta: LoginMeta = {},
): Promise<LoginResult> {
  const ip = meta.ip ?? null;
  const decision = throttle.check(email, ip, now.getTime());
  if (!decision.allowed) {
    return { ok: false, reason: 'throttled', retryAfterMs: decision.retryAfterMs };
  }

  const candidate = await findByEmail(email);

  // Step 2. The work is done and the answer thrown away, so that an unknown address and a wrong
  // password take the same time. Without this the 401s are distinguishable by a stopwatch.
  if (!candidate) {
    await verifyPassword(password, DUMMY_HASH);
    throttle.recordFailure(email, ip, now.getTime());
    return { ok: false, reason: 'invalid' };
  }

  let matches: boolean;
  try {
    matches = await verifyPassword(password, candidate.passwordHash);
  } catch {
    // A hash this cannot parse is a corrupt row, not a wrong password. It must not be reported as
    // bad credentials — that would send someone to a password reset for a fault in our own data —
    // and it must not authenticate either.
    throw new Error(`user ${candidate.id} has an unreadable password hash`);
  }

  if (!matches) {
    throttle.recordFailure(email, ip, now.getTime());
    return { ok: false, reason: 'invalid' };
  }

  // Step 3. Only now, when the caller has proved the account is theirs.
  if (candidate.status !== 'active') return { ok: false, reason: 'suspended' };

  throttle.recordSuccess(email);

  return withTenant(candidate.tenantId, async (tx) => {
    const session = await createSession(tx, candidate, now, meta);

    // Both writes are inside the tenant transaction, so a failure to record the login cannot
    // leave a usable session behind — and a failed re-hash cannot cost someone their login.
    await tx.update(users).set({ lastLoginAt: now, updatedAt: now })
      .where(and(eq(users.id, candidate.id), eq(users.tenantId, candidate.tenantId)));

    // The only moment the plaintext exists, so the only moment a cost upgrade is possible.
    if (needsRehash(candidate.passwordHash)) {
      await tx.update(users).set({ passwordHash: await hashPassword(password), updatedAt: now })
        .where(and(eq(users.id, candidate.id), eq(users.tenantId, candidate.tenantId)));
    }

    return {
      ok: true,
      cookie: session.cookie,
      expiresAt: session.expiresAt,
      user: {
        sessionId: session.sessionId,
        userId: candidate.id,
        tenantId: candidate.tenantId,
        email: candidate.email,
        name: candidate.name,
        role: candidate.role === 'partner' ? 'partner' : 'staff',
      },
    } satisfies LoginResult;
  });
}
