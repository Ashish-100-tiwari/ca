/**
 * Password hashing. Few tests, each one deliberately cheap in scrypt calls.
 *
 * At N=32768 a single hash is ~50-100ms, so a suite that hashes freely turns a two-second unit
 * run into a minute. Every test here either does one hash or none, and the ones that need a stored
 * hash to pick apart build the string by hand rather than paying for a real one.
 *
 * The property that matters most is the one in `verifyPassword`'s comment: parameters are read
 * back out of the stored row, not taken from the module's constant. That is what lets the cost be
 * raised later without logging everybody out, and it is the thing a refactor would quietly break.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DUMMY_HASH, MIN_LENGTH, PasswordError, assertUsable, hashPassword, needsRehash, verifyPassword,
} from '../../src/auth/password.ts';

const GOOD = 'correct horse battery staple';

describe('hashPassword', () => {
  it('produces a self-describing string, and a different one every time', async () => {
    const a = await hashPassword(GOOD);
    const b = await hashPassword(GOOD);

    assert.match(a, /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    // Different salts, so two users with the same password are not visibly the same user — and a
    // rainbow table for one is worth nothing against the other.
    assert.notEqual(a, b);
  });

  it('refuses a password shorter than the minimum, at the only place that can enforce it', async () => {
    await assert.rejects(() => hashPassword('short'), PasswordError);
    assert.throws(() => assertUsable('x'.repeat(MIN_LENGTH - 1)), PasswordError);
    assert.doesNotThrow(() => assertUsable('x'.repeat(MIN_LENGTH)));
  });

  it('counts length in code points, so an emoji passphrase is not four characters', () => {
    // Twelve astral-plane characters: 12 code points, 24 UTF-16 units. A naive `.length` check
    // would accept six of them, which is a much weaker password than it looks.
    assert.doesNotThrow(() => assertUsable('😀'.repeat(MIN_LENGTH)));
    assert.throws(() => assertUsable('😀'.repeat(MIN_LENGTH - 1)), PasswordError);
  });

  it('rejects an absurdly long one rather than hashing it', () => {
    assert.throws(() => assertUsable('x'.repeat(2000)), PasswordError);
  });
});

describe('verifyPassword', () => {
  it('accepts the right password and rejects a near miss', async () => {
    const stored = await hashPassword(GOOD);
    assert.equal(await verifyPassword(GOOD, stored), true);
    assert.equal(await verifyPassword(`${GOOD} `, stored), false);
    assert.equal(await verifyPassword(GOOD.toUpperCase(), stored), false);
  });

  it('is indifferent to how an accented passphrase was typed', async () => {
    // The same text in NFC and NFD. Different bytes, same password — and a user whose phone
    // composes differently from their laptop has no way to discover why one of them fails.
    const composed = 'Bhāratīya Praṇālī 12';
    const decomposed = composed.normalize('NFD');
    assert.notEqual(composed, decomposed, 'the two forms must really differ, or this proves nothing');

    const stored = await hashPassword(composed);
    assert.equal(await verifyPassword(decomposed, stored), true);
  });

  it('verifies a hash stored at a different cost than today\'s', async () => {
    // The whole point of writing the parameters into the row. Hashed at N=16384 by hand, which is
    // what an old row looks like after SCRYPT is raised; it must still open.
    const { scrypt } = await import('node:crypto');
    const salt = Buffer.alloc(16, 7);
    const key: Buffer = await new Promise((resolve, reject) => {
      scrypt('old password here', salt, 64, { N: 16384, r: 8, p: 1 }, (err, k) =>
        (err ? reject(err) : resolve(k)));
    });
    const legacy = `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;

    assert.equal(await verifyPassword('old password here', legacy), true);
    assert.equal(await verifyPassword('wrong password!!', legacy), false);
    // And it is recognised as due for an upgrade the next time its owner logs in.
    assert.equal(needsRehash(legacy), true);
  });

  it('throws on a corrupt row rather than calling it a wrong password', async () => {
    // The distinction the comment in password.ts argues for: "false" would send a user to a
    // password reset for what is really damage to our own column.
    for (const broken of [
      '', 'not-a-hash', 'scrypt$32768$8$1$onlyfiveparts',
      'argon2$1$2$3$c2FsdA==$aGFzaA==', 'scrypt$0$8$1$c2FsdA==$aGFzaA==',
      'scrypt$99999999$8$1$c2FsdA==$aGFzaA==', 'scrypt$abc$8$1$c2FsdA==$aGFzaA==',
    ]) {
      await assert.rejects(() => verifyPassword(GOOD, broken), PasswordError, broken);
    }
  });

  it('does not treat a now-too-short password as unverifiable', async () => {
    // Raising MIN_LENGTH must not lock out existing users, so verify does not re-check it.
    const stored = await hashPassword('exactly12chr');
    assert.equal(await verifyPassword('exactly12chr', stored), true);
  });
});

describe('DUMMY_HASH', () => {
  it('is a parseable hash that nothing matches', async () => {
    // Used on the unknown-email path so a login costs the same scrypt either way. If it were not
    // parseable, verifyPassword would throw and the 401 would become a 500 — visibly different,
    // which defeats the point.
    assert.equal(await verifyPassword(GOOD, DUMMY_HASH), false);
    assert.equal(await verifyPassword('', DUMMY_HASH), false);
  });

  it('carries today\'s cost, so both login paths do equal work', () => {
    // Hardcoding it would let the two drift apart the next time SCRYPT is raised, and the timing
    // oracle it exists to close would silently reopen.
    assert.match(DUMMY_HASH, /^scrypt\$32768\$8\$1\$/);
  });
});

describe('needsRehash', () => {
  it('is false at the current cost and true below it', async () => {
    assert.equal(needsRehash(await hashPassword(GOOD)), false);
    assert.equal(needsRehash('scrypt$16384$8$1$c2FsdA==$aGFzaA=='), true);
    assert.equal(needsRehash('scrypt$32768$4$1$c2FsdA==$aGFzaA=='), true);
  });

  it('says no about a hash it cannot read, because that is verify\'s complaint to make', () => {
    // Not "yes": a rehash needs a verified password, and this row will never verify.
    assert.equal(needsRehash('rubbish'), false);
  });
});
