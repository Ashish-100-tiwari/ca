/**
 * Failed-login throttling.
 *
 * The clock is a parameter throughout, so every window boundary here is exact rather than slept
 * for — the same reason the scheduler takes `now`.
 *
 * The two tests worth reading are the last two in 'recordSuccess' and 'memory': one is the
 * credential-stuffing hole that a naive "clear the counters on success" opens, and the other is
 * the memory exhaustion that a rate limiter keyed on attacker-controlled strings *is* if nothing
 * bounds the table.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EMAIL_LIMIT, IP_LIMIT, LoginThrottle } from '../../src/auth/throttle.ts';

const T0 = 1_700_000_000_000;
const EMAIL = 'partner@firm.example';
const IP = '203.0.113.7';

/** Fail `n` times at T0, which is the setup every test here begins with. */
const failTimes = (t: LoginThrottle, n: number, email = EMAIL, ip: string | null = IP) => {
  for (let i = 0; i < n; i++) t.recordFailure(email, ip, T0);
};

describe('the email limit', () => {
  it('allows attempts up to the limit and refuses the one after', () => {
    const t = new LoginThrottle();
    failTimes(t, EMAIL_LIMIT.max - 1);
    assert.equal(t.check(EMAIL, IP, T0).allowed, true, 'one under the limit still passes');

    t.recordFailure(EMAIL, IP, T0);
    const blocked = t.check(EMAIL, IP, T0);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.allowed === false && blocked.retryAfterMs, EMAIL_LIMIT.windowMs);
  });

  it('forgives once the window has passed', () => {
    const t = new LoginThrottle();
    failTimes(t, EMAIL_LIMIT.max);
    assert.equal(t.check(EMAIL, IP, T0).allowed, false);

    // One millisecond before the window closes, and one after.
    assert.equal(t.check(EMAIL, IP, T0 + EMAIL_LIMIT.windowMs - 1).allowed, false);
    assert.equal(t.check(EMAIL, IP, T0 + EMAIL_LIMIT.windowMs).allowed, true);
  });

  it('counts one address however it was capitalised or padded', () => {
    // The unique index is on lower(email), so two spellings are one account. A counter keyed on
    // the raw input would hand each of them a full allowance.
    const t = new LoginThrottle();
    failTimes(t, 5, 'Partner@Firm.Example');
    failTimes(t, 5, '  partner@firm.example  ');
    assert.equal(t.check(EMAIL, IP, T0).allowed, false);
  });

  it('keeps separate counts for separate addresses', () => {
    const t = new LoginThrottle();
    failTimes(t, EMAIL_LIMIT.max, 'one@firm.example', null);
    assert.equal(t.check('one@firm.example', null, T0).allowed, false);
    assert.equal(t.check('two@firm.example', null, T0).allowed, true);
  });
});

describe('the address limit', () => {
  it('stops one host walking a list of many addresses', () => {
    // This is the case the per-account limit cannot see: every guess is against a different
    // account, so no account's counter ever fills.
    const t = new LoginThrottle();
    for (let i = 0; i < IP_LIMIT.max; i++) t.recordFailure(`user${i}@firm.example`, IP, T0);

    assert.equal(t.check('fresh@firm.example', IP, T0).allowed, false,
      'a new address from the same host is refused');
    assert.equal(t.check('fresh@firm.example', '198.51.100.9', T0).allowed, true,
      'and a different host is unaffected');
  });

  it('is looser than the email limit, because an office shares one address', () => {
    assert.ok(IP_LIMIT.max > EMAIL_LIMIT.max);
  });

  it('is skipped entirely when there is no address to key on', () => {
    const t = new LoginThrottle();
    for (let i = 0; i < IP_LIMIT.max + 5; i++) t.recordFailure(`u${i}@firm.example`, null, T0);
    assert.equal(t.check('fresh@firm.example', null, T0).allowed, true);
  });
});

describe('recordSuccess', () => {
  it('clears the address\'s own counter', () => {
    const t = new LoginThrottle();
    failTimes(t, EMAIL_LIMIT.max);
    assert.equal(t.check(EMAIL, IP, T0).allowed, false);

    t.recordSuccess(EMAIL);
    assert.equal(t.check(EMAIL, IP, T0).allowed, true);
  });

  it('does NOT clear the host\'s counter', () => {
    // The hole this closes: if a success reset the IP window, one account you own is the reset
    // button for the whole stuffing run — guess to the limit, log in, guess again, for ever.
    const t = new LoginThrottle();
    for (let i = 0; i < IP_LIMIT.max; i++) t.recordFailure(`user${i}@firm.example`, IP, T0);
    assert.equal(t.check('mine@firm.example', IP, T0).allowed, false);

    t.recordSuccess('mine@firm.example');
    assert.equal(t.check('another@firm.example', IP, T0).allowed, false,
      'the host is still spent even though one account succeeded');
  });
});

describe('memory', () => {
  it('drops entries whose window has closed', () => {
    const t = new LoginThrottle();
    for (let i = 0; i < 50; i++) t.recordFailure(`user${i}@firm.example`, null, T0);
    assert.equal(t.size(), 50);

    // Pruning happens on write, so one failure after the window is what collects the rest.
    t.recordFailure('later@firm.example', null, T0 + EMAIL_LIMIT.windowMs + 1);
    assert.equal(t.size(), 1);
  });

  it('cannot be grown without bound by an attacker choosing addresses', () => {
    // A rate limiter keyed on untrusted strings is a memory exhaustion unless something bounds
    // it. Losing the counts at the cap is the right failure: scrypt is still in the way, and a
    // dead process protects nobody.
    const t = new LoginThrottle();
    for (let i = 0; i < 12_000; i++) t.recordFailure(`u${i}@firm.example`, null, T0);
    assert.ok(t.size() < 11_000, `table grew to ${t.size()}`);
  });
});

describe('check() before the password is verified', () => {
  it('is a pure read — asking does not consume an attempt', () => {
    // It has to be, because it is called before hashing on every login. If asking counted, a
    // user's own dashboard polling would lock them out.
    const t = new LoginThrottle();
    for (let i = 0; i < 100; i++) assert.equal(t.check(EMAIL, IP, T0).allowed, true);
    assert.equal(t.size(), 0);
  });
});
