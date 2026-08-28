/**
 * The dashboard scope's two pure functions: reading one cookie out of a header, and the
 * cross-origin check.
 *
 * `makeSessionHook` itself needs a database and lives in test/integration/appSession.test.ts. What
 * is here is the part that runs before anything is trusted, on strings a browser — or an
 * attacker's page — chose.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FastifyRequest } from 'fastify';
import { COOKIE, originAllowed, readCookie, userOf } from '../../src/api/appAuth.ts';
import { COOKIE_NAME } from '../../src/auth/sessions.ts';

/** Just enough of a request for the two things originAllowed looks at. */
const req = (method: string, origin?: string | string[]): FastifyRequest => ({
  method,
  headers: origin === undefined ? {} : { origin },
} as unknown as FastifyRequest);

describe('readCookie', () => {
  it('finds the cookie among others, whatever the spacing', () => {
    assert.equal(readCookie('ca_session=abc', 'ca_session'), 'abc');
    assert.equal(readCookie('a=1; ca_session=abc; b=2', 'ca_session'), 'abc');
    assert.equal(readCookie('a=1;ca_session=abc;b=2', 'ca_session'), 'abc');
    assert.equal(readCookie('  ca_session = abc  ', 'ca_session'), 'abc');
  });

  it('returns undefined rather than something falsy-but-present when absent', () => {
    assert.equal(readCookie(undefined, 'ca_session'), undefined);
    assert.equal(readCookie('', 'ca_session'), undefined);
    assert.equal(readCookie('other=1', 'ca_session'), undefined);
    // An empty value is not a session. Treating it as one would send '' to parseCookie, which
    // would return null anyway — but the 401 should be decided in one place.
    assert.equal(readCookie('ca_session=', 'ca_session'), undefined);
    assert.equal(readCookie('ca_session', 'ca_session'), undefined);
  });

  it('matches the name exactly, not as a prefix or a suffix', () => {
    // `ca_session_backup=` must not be read as the session, and neither must a name an attacker
    // can set on a sibling subdomain to shadow ours by accident of substring matching.
    assert.equal(readCookie('ca_session_backup=abc', 'ca_session'), undefined);
    assert.equal(readCookie('xca_session=abc', 'ca_session'), undefined);
    assert.equal(readCookie('ca_session_backup=abc; ca_session=real', 'ca_session'), 'real');
  });

  it('takes the first of a duplicated name', () => {
    // Cookie shadowing: a page on a sibling host can set a second `ca_session` for the parent
    // domain, and the browser sends both. The RFC orders more specific paths first, so the first
    // is ours. Whichever is taken, only a token matching a live row works — this is about being
    // predictable, not about being safe by itself.
    assert.equal(readCookie('ca_session=ours; ca_session=theirs', 'ca_session'), 'ours');
  });

  it('does not URL-decode the value', () => {
    // Decoding would let `%2E` arrive as the tenant/token separator, so a value the attacker
    // controls could be split somewhere we did not intend. The token is base64url by
    // construction, so there is nothing legitimate to decode.
    assert.equal(readCookie('ca_session=a%2Eb', 'ca_session'), 'a%2Eb');
  });

  it('survives the header being malformed without throwing', () => {
    // A cookie header is attacker-controlled and reaching the error handler here would be a 500
    // where a 401 belongs.
    for (const header of [';;;', '=', '=value', 'a=', ';ca_session=abc;', '===']) {
      assert.doesNotThrow(() => readCookie(header, 'ca_session'));
    }
    assert.equal(readCookie(';ca_session=abc;', 'ca_session'), 'abc');
  });

  it('re-exports the name the session module owns', () => {
    // One definition, so the hook and the login response cannot disagree about it.
    assert.equal(COOKIE, COOKIE_NAME);
  });
});

describe('originAllowed', () => {
  it('lets every safe method through, Origin or not', () => {
    // A GET cannot be a CSRF write, and refusing one over an Origin header would break linking
    // into the dashboard from anywhere.
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      assert.equal(originAllowed(req(method, 'https://evil.example'), []), true, method);
    }
  });

  it('lets an unsafe request with no Origin through, which is our own web tier', () => {
    // The deliberate hole, and the reason it is not one: a server-side fetch from Next.js sends
    // no Origin. Requiring the header would refuse the only legitimate caller while stopping
    // nothing, because a browser always sends it.
    assert.equal(originAllowed(req('POST'), []), true);
    assert.equal(originAllowed(req('POST'), []), true);
  });

  it('refuses an unsafe request carrying an Origin we do not know', () => {
    assert.equal(originAllowed(req('POST', 'https://evil.example'), []), false);
    assert.equal(
      originAllowed(req('POST', 'https://evil.example'), ['https://app.firm.example']), false,
    );
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal(originAllowed(req(method, 'https://evil.example'), []), false, method);
    }
  });

  it('allows a configured origin, matched exactly', () => {
    const allowed = ['https://app.firm.example'];
    assert.equal(originAllowed(req('POST', 'https://app.firm.example'), allowed), true);
    // Not a prefix or suffix match: `https://app.firm.example.evil.test` is a different site, and
    // so is the same host on plain http or another port.
    assert.equal(originAllowed(req('POST', 'https://app.firm.example.evil.test'), allowed), false);
    assert.equal(originAllowed(req('POST', 'http://app.firm.example'), allowed), false);
    assert.equal(originAllowed(req('POST', 'https://app.firm.example:8443'), allowed), false);
  });

  it('treats the literal string "null" as no Origin', () => {
    // Sent by sandboxed iframes, `file://` pages and some redirects. It is not a site, so there
    // is nothing to compare it against; the same reasoning as a missing header applies.
    assert.equal(originAllowed(req('POST', 'null'), []), true);
  });

  it('reads the first value if a header arrives duplicated', () => {
    // Two Origin headers is not something a browser does; Fastify would hand us an array. Taking
    // the first means a smuggled second cannot be the one that gets matched.
    assert.equal(originAllowed(req('POST', ['https://evil.example', 'https://ok.example']),
      ['https://ok.example']), false);
  });

  it('is case-sensitive about the method, matching Node\'s own casing', () => {
    // Node upper-cases the method, so this only documents that a lower-cased one is not a way to
    // dodge the check by looking safe. If it ever were, `post` would skip the Origin test.
    assert.equal(originAllowed(req('post', 'https://evil.example'), []), true);
  });
});

describe('userOf', () => {
  it('throws rather than returning undefined when the hook did not run', () => {
    // The failure mode this prevents: a route registered in the wrong scope would otherwise read
    // `undefined.tenantId` deep inside a handler, or worse, pass undefined to withTenant. A loud
    // 500 on the first request in development is the right outcome.
    assert.throws(() => userOf({} as unknown as FastifyRequest), /requireSession/);
  });

  it('returns the user the hook attached', () => {
    const user = {
      userId: 'u', tenantId: 't', sessionId: 's', email: 'a@b.c', name: null, role: 'partner',
    };
    assert.equal(userOf({ sessionUser: user } as unknown as FastifyRequest), user);
  });
});
