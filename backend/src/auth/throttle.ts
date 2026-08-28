/**
 * Failed-login throttling, in memory.
 *
 * scrypt already makes a single guess cost ~50-100ms, which defeats brute force against one
 * account but not credential stuffing: a list of a thousand leaked address/password pairs tried
 * once each is a thousand cheap requests, and every one of them is a *different* account, so
 * per-account slowness never engages. This is the counter that engages.
 *
 * **In process, and that is a real limitation, stated rather than hidden.** The deployment this
 * is written for is one Node process on one VPS (see the README's operations section — there is
 * no daemon and no second app server), so a per-process counter and a per-deployment counter are
 * the same thing today. They stop being the same thing the moment a second instance is started
 * behind a load balancer, and at that point this must move into Postgres. It is a table's worth
 * of work and it is deliberately not done yet, because a `login_attempts` table that is written
 * on every failed login is also a write amplification an attacker controls, and the single-process
 * version has no such surface.
 *
 * Two keys are counted separately and both must pass:
 *
 *   * the email being tried — stops one account being ground down, and
 *   * the source address — stops one host walking a leaked list.
 *
 * The address limit is much looser because a whole office behind one NAT shares it, and locking
 * a firm out of its own dashboard to slow an attacker down is the wrong trade.
 *
 * A fixed window rather than a token bucket or a sliding log: it is three lines, it cannot leak
 * memory in a way that is hard to reason about, and its known weakness — up to 2x the limit
 * across a window boundary — does not matter when the limit is already generous.
 */

export type ThrottleDecision =
  | { allowed: true }
  | { allowed: false; retryAfterMs: number };

export type ThrottleLimit = { max: number; windowMs: number };

/** Ten guesses per quarter hour at one account. A human who has forgotten which of their two
 * passwords it is needs about three. */
export const EMAIL_LIMIT: ThrottleLimit = { max: 10, windowMs: 15 * 60 * 1000 };

/** Per source address, and loose on purpose: a firm's whole office may share one. */
export const IP_LIMIT: ThrottleLimit = { max: 60, windowMs: 15 * 60 * 1000 };

type Window = { count: number; resetAt: number };

/**
 * Entries are pruned lazily on write rather than on a timer, so an idle process holds no
 * interval and a busy one cleans up as it goes. `MAX_KEYS` is the backstop: an attacker cycling
 * a million distinct addresses would otherwise be filling a Map, which is a memory exhaustion
 * dressed up as rate limiting. Past the cap the whole table is dropped — losing the counts is
 * strictly better than losing the process, and the caller is left with scrypt's own slowness.
 */
const MAX_KEYS = 10_000;

export class LoginThrottle {
  private readonly windows = new Map<string, Window>();
  // Declared, not parameter properties: tsconfig sets erasableSyntaxOnly, so the shorthand
  // would be a type annotation that emits code.
  private readonly emailLimit: ThrottleLimit;
  private readonly ipLimit: ThrottleLimit;

  constructor(emailLimit: ThrottleLimit = EMAIL_LIMIT, ipLimit: ThrottleLimit = IP_LIMIT) {
    this.emailLimit = emailLimit;
    this.ipLimit = ipLimit;
  }

  /**
   * Asked before the password is checked, so a locked-out caller costs no scrypt at all — which
   * is the other half of the point: without this, a throttle that still hashed would be a
   * 100ms-per-request amplifier pointed at our own CPU.
   */
  check(email: string, ip: string | null, now: number): ThrottleDecision {
    const checks: Array<[string, ThrottleLimit]> = [[`e:${norm(email)}`, this.emailLimit]];
    if (ip) checks.push([`i:${ip}`, this.ipLimit]);
    for (const [key, limit] of checks) {
      const window = this.windows.get(key);
      if (window && window.resetAt > now && window.count >= limit.max) {
        return { allowed: false, retryAfterMs: window.resetAt - now };
      }
    }
    return { allowed: true };
  }

  /** Counted against both keys, because either one alone is a way through. */
  recordFailure(email: string, ip: string | null, now: number): void {
    this.prune(now);
    this.bump(`e:${norm(email)}`, this.emailLimit, now);
    if (ip) this.bump(`i:${ip}`, this.ipLimit, now);
  }

  /**
   * A success clears the email's counter but deliberately not the address's.
   *
   * Otherwise one known-good account is the reset button for the whole list: guess fifty-nine
   * times, log into your own account, guess fifty-nine more.
   */
  recordSuccess(email: string): void {
    this.windows.delete(`e:${norm(email)}`);
  }

  private bump(key: string, limit: ThrottleLimit, now: number): void {
    const window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + limit.windowMs });
      return;
    }
    window.count++;
  }

  private prune(now: number): void {
    if (this.windows.size >= MAX_KEYS) {
      this.windows.clear();
      return;
    }
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) this.windows.delete(key);
    }
  }

  /** For tests and for the admin panel's "is anything being ground down right now?" view. */
  size(): number {
    return this.windows.size;
  }
}

/**
 * Lowercased, because the unique index is on `lower(email)` and a counter keyed on the raw input
 * would let `Partner@firm.example` and `partner@firm.example` have ten guesses each.
 */
const norm = (email: string): string => email.trim().toLowerCase();
