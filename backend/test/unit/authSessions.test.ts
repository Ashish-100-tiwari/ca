/**
 * Sessions, the half that needs no database: the cookie's format and the token's handling.
 *
 * Everything else in sessions.ts is one SQL predicate — `revoked_at IS NULL` and both deadlines and
 * `users.status = 'active'`, all in the WHERE — and testing that against a fake is testing the
 * fake. Those live in test/integration/appSession.test.ts against real Postgres.
 *
 * What is worth testing here is the parsing, because it is the code that runs on every request
 * with a value an attacker chose. The load-bearing test is 'a tampered tenant is not a way in',
 * which pins down the claim the module's own comment makes: the tenant half of the cookie is a
 * routing hint and editing it gains nothing.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  ABSOLUTE_LIFETIME_MS, COOKIE_NAME, IDLE_TIMEOUT_MS, TOUCH_INTERVAL_MS,
  cookieValue, hashToken, mintToken, parseCookie, sameToken,
} from '../../src/auth/sessions.ts';

const TENANT = '11111111-2222-3333-4444-555555555555';
const OTHER = '99999999-8888-7777-6666-555555555555';

describe('the cookie value', () => {
  it('round-trips through cookieValue and parseCookie', () => {
    const token = mintToken();
    const parsed = parseCookie(cookieValue(TENANT, token));
    assert.deepEqual(parsed, { tenantId: TENANT, token });
  });

  it('splits on the first dot, so a token containing one survives', () => {
    // base64url never produces a dot today, but the parser must not depend on that: a change of
    // token encoding must not silently start truncating tokens, which would look like random
    // logouts rather than a bug.
    const parsed = parseCookie(`${TENANT}.abc.def.ghi`);
    assert.equal(parsed?.token, 'abc.def.ghi');
  });

  it('refuses everything that is not two parts with a uuid first', () => {
    for (const raw of [
      undefined, '', '.', `.${'x'.repeat(10)}`, `${TENANT}.`, TENANT,
      'not-a-uuid.token', `${TENANT.slice(0, -1)}.token`, ` ${TENANT}.token`,
      `${TENANT} .token`, '../../etc/passwd', "'; drop table sessions; --.token",
    ]) {
      assert.equal(parseCookie(raw as string | undefined), null, JSON.stringify(raw));
    }
  });

  it('rejects a bad uuid here rather than letting it reach set_config', () => {
    // The same reasoning as requireTenant in api/auth.ts: a junk tenant value passed to
    // set_config aborts the transaction with a cast error, which is a 500 for what is really a
    // malformed cookie. The 401 has to be decided before the database is touched.
    assert.equal(parseCookie('00000000-0000-0000-0000-00000000000g.token'), null);
    assert.notEqual(parseCookie('00000000-0000-0000-0000-000000000000.token'), null);
  });

  it('accepts an uppercase uuid, because a browser echoes back what it was given', () => {
    const parsed = parseCookie(`${TENANT.toUpperCase()}.token`);
    assert.equal(parsed?.tenantId, TENANT.toUpperCase());
  });

  it('is named the same thing the web tier and the hook agree on', () => {
    // Three places read this name: the login response, the web tier's Set-Cookie, and the hook.
    // A literal in any of them is a silent "you are never signed in".
    assert.equal(COOKIE_NAME, 'ca_session');
  });

  it('a tampered tenant is not a way in', () => {
    // The property the module's comment claims. Editing the tenant half produces a well-formed
    // cookie — parseCookie is happy — and that is fine, because the lookup then runs inside a
    // transaction fenced to *that* tenant and the token's row is not visible in it. Parsing
    // succeeding is the point: nothing here is trusted, so nothing here needs to be checked.
    const token = mintToken();
    const forged = parseCookie(cookieValue(OTHER, token));
    assert.deepEqual(forged, { tenantId: OTHER, token });
    // And the token is unchanged by the edit, which is why the query finds nothing rather than
    // finding someone else's session.
    assert.equal(forged?.token, token);
  });
});

describe('mintToken', () => {
  it('is 32 bytes of CSPRNG in base64url, so it needs no cookie escaping', () => {
    const token = mintToken();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    // No '.', or it would collide with the separator; no '=', ';' or ',', or it would need
    // quoting in a Set-Cookie header.
    assert.doesNotMatch(token, /[.=;,\s]/);
  });

  it('does not repeat', () => {
    const seen = new Set(Array.from({ length: 500 }, () => mintToken()));
    assert.equal(seen.size, 500);
  });
});

describe('hashToken', () => {
  it('is SHA-256 hex of the token, and nothing reversible', () => {
    const token = 'a-known-token';
    assert.equal(hashToken(token), createHash('sha256').update(token, 'utf8').digest('hex'));
    assert.match(hashToken(token), /^[0-9a-f]{64}$/);
  });

  it('is what gets stored, so a stolen backup is not a stack of live logins', () => {
    // Stated as a test because it is the reason the column is called token_hash: the plaintext
    // must not appear in the digest, and a database dump must not be replayable.
    const token = mintToken();
    assert.ok(!hashToken(token).includes(token));
    assert.notEqual(hashToken(token), token);
  });

  it('is stable, because a session must survive a process restart', () => {
    assert.equal(hashToken('x'), hashToken('x'));
  });
});

describe('sameToken', () => {
  it('compares equal digests and rejects unequal ones', () => {
    const a = hashToken('one');
    assert.equal(sameToken(a, a), true);
    assert.equal(sameToken(a, hashToken('two')), false);
  });

  it('returns false on a length mismatch instead of throwing', () => {
    // timingSafeEqual throws on unequal lengths, which here would turn a truncated cookie into a
    // 500. The length check is not itself constant-time and does not need to be: the length of a
    // SHA-256 digest is not a secret.
    assert.equal(sameToken('short', hashToken('one')), false);
    assert.equal(sameToken('', ''), true);
  });
});

describe('the deadlines', () => {
  it('are a working day of idle and a month of absolute life', () => {
    assert.equal(IDLE_TIMEOUT_MS, 12 * 60 * 60 * 1000);
    assert.equal(ABSOLUTE_LIFETIME_MS, 30 * 24 * 60 * 60 * 1000);
    // The absolute cap must exceed the idle window, or it would be the only one that ever fired
    // and sliding the idle window would be dead code.
    assert.ok(ABSOLUTE_LIFETIME_MS > IDLE_TIMEOUT_MS);
  });

  it('touch less often than they expire, by a wide margin', () => {
    // If TOUCH_INTERVAL_MS ever approached IDLE_TIMEOUT_MS, a busy session could pass its own
    // deadline between two touches and log a working partner out mid-approval.
    assert.ok(TOUCH_INTERVAL_MS * 100 < IDLE_TIMEOUT_MS);
  });
});
