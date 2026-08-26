import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'node:test';
import {
  credentialAad, dataKeyAad, decrypt, encrypt, generateKey, Secret, unwrapDataKey, wrapDataKey,
} from '../../src/vault/crypto.ts';

const AAD = credentialAad('11111111-1111-1111-1111-111111111111', 'gmail_smtp', 1);

describe('encrypt/decrypt', () => {
  it('round-trips', () => {
    const key = generateKey();
    const secret = 'abcd efgh ijkl mnop';   // the shape of a Gmail app password
    assert.equal(decrypt(key, AAD, encrypt(key, AAD, secret)).expose(), secret);
  });

  it('round-trips values that are not ascii', () => {
    const key = generateKey();
    const value = 'Sharma & Associates — ₹12,500 — 日本';
    assert.equal(decrypt(key, AAD, encrypt(key, AAD, value)).expose(), value);
  });

  it('produces a distinct iv every time, so identical secrets differ on disk', () => {
    const key = generateKey();
    const seen = new Set(Array.from({ length: 50 }, () => encrypt(key, AAD, 'same')));
    assert.equal(seen.size, 50);
  });

  it('emits the documented single-line envelope', () => {
    const envelope = encrypt(generateKey(), AAD, 'x');
    const parts = envelope.split('.');
    assert.equal(parts.length, 4);
    assert.equal(parts[0], 'ca1');
    assert.doesNotMatch(envelope, /[\s"',]/, 'must be safe in a CSV or log line');
  });

  it('fails with the wrong key', () => {
    const envelope = encrypt(generateKey(), AAD, 'secret');
    assert.throws(() => decrypt(generateKey(), AAD, envelope), /decryption failed/);
  });

  it('fails when the aad differs — a row moved between tenants does not decrypt', () => {
    const key = generateKey();
    const envelope = encrypt(key, credentialAad('aaaa', 'gmail_smtp', 1), 'secret');
    assert.throws(
      () => decrypt(key, credentialAad('bbbb', 'gmail_smtp', 1), envelope),
      /decryption failed/,
    );
  });

  it('fails when the credential kind differs — a row moved between slots does not decrypt', () => {
    const key = generateKey();
    const envelope = encrypt(key, credentialAad('aaaa', 'gmail_smtp', 1), 'secret');
    assert.throws(
      () => decrypt(key, credentialAad('aaaa', 'ai_key', 1), envelope),
      /decryption failed/,
    );
  });

  it('fails when the key version differs', () => {
    const key = generateKey();
    const envelope = encrypt(key, credentialAad('aaaa', 'ai_key', 1), 'secret');
    assert.throws(
      () => decrypt(key, credentialAad('aaaa', 'ai_key', 2), envelope),
      /decryption failed/,
    );
  });

  it('detects a tampered ciphertext', () => {
    const key = generateKey();
    const parts = encrypt(key, AAD, 'transfer to account 1').split('.');
    const ct = Buffer.from(parts[3]!, 'base64url');
    ct[0] = ct[0]! ^ 0xff;
    parts[3] = ct.toString('base64url');
    assert.throws(() => decrypt(key, AAD, parts.join('.')), /decryption failed/);
  });

  it('detects a tampered auth tag', () => {
    const key = generateKey();
    const parts = encrypt(key, AAD, 'secret').split('.');
    const tag = Buffer.from(parts[2]!, 'base64url');
    tag[0] = tag[0]! ^ 0xff;
    parts[2] = tag.toString('base64url');
    assert.throws(() => decrypt(key, AAD, parts.join('.')), /decryption failed/);
  });

  it('rejects a malformed envelope rather than guessing', () => {
    const key = generateKey();
    for (const bad of ['', 'nope', 'ca1.a.b', 'ca2.a.b.c', 'ca1.a.b.c.d']) {
      assert.throws(() => decrypt(key, AAD, bad), /malformed|decryption failed/, bad);
    }
  });

  it('rejects a short iv or tag', () => {
    const key = generateKey();
    const parts = encrypt(key, AAD, 'x').split('.');
    assert.throws(
      () => decrypt(key, AAD, ['ca1', 'AAAA', parts[2]!, parts[3]!].join('.')),
      /iv length/,
    );
    assert.throws(
      () => decrypt(key, AAD, ['ca1', parts[1]!, 'AAAA', parts[3]!].join('.')),
      /tag length/,
    );
  });

  it('refuses a key of the wrong size instead of padding it', () => {
    assert.throws(() => encrypt(Buffer.alloc(16), AAD, 'x'), /must be 32 bytes/);
  });

  it('refuses to encrypt without an aad', () => {
    assert.throws(() => encrypt(generateKey(), '', 'x'), /aad is required/);
  });
});

describe('data key wrapping', () => {
  const tenant = '22222222-2222-2222-2222-222222222222';

  it('round-trips a data key through the master key', () => {
    const master = generateKey();
    const dek = generateKey();
    const wrapped = wrapDataKey(master, tenant, 1, dek);
    assert.deepEqual(unwrapDataKey(master, tenant, 1, wrapped), dek);
  });

  it('will not unwrap another tenant\'s key', () => {
    const master = generateKey();
    const wrapped = wrapDataKey(master, tenant, 1, generateKey());
    assert.throws(
      () => unwrapDataKey(master, '33333333-3333-3333-3333-333333333333', 1, wrapped),
      /decryption failed/,
    );
  });

  it('will not unwrap under the wrong version', () => {
    const master = generateKey();
    const wrapped = wrapDataKey(master, tenant, 1, generateKey());
    assert.throws(() => unwrapDataKey(master, tenant, 2, wrapped), /decryption failed/);
  });

  it('binds the aad to tenant and version', () => {
    assert.notEqual(dataKeyAad(tenant, 1), dataKeyAad(tenant, 2));
    assert.notEqual(dataKeyAad(tenant, 1), dataKeyAad('other', 1));
  });
});

describe('Secret', () => {
  const secret = new Secret('hunter2-app-password');

  it('does not appear in a template string', () => {
    assert.equal(`${secret}`, '[Secret]');
  });

  it('does not appear in JSON — this is the one that saves you', () => {
    assert.equal(JSON.stringify({ smtp: secret }), '{"smtp":"[Secret]"}');
  });

  it('does not appear in util.inspect, which is what a logger calls', () => {
    assert.equal(inspect({ smtp: secret }), '{ smtp: [Secret] }');
    assert.doesNotMatch(inspect(secret, { depth: 5 }), /hunter2/);
  });

  it('does not appear in String() or concatenation', () => {
    assert.equal(String(secret), '[Secret]');
    assert.equal('smtp=' + secret, 'smtp=[Secret]');
  });

  it('yields the value only when asked explicitly', () => {
    assert.equal(secret.expose(), 'hunter2-app-password');
  });

  it('compares equal values and rejects different ones', () => {
    assert.equal(secret.equals('hunter2-app-password'), true);
    assert.equal(secret.equals(new Secret('hunter2-app-password')), true);
    assert.equal(secret.equals('hunter2-app-passworD'), false);
    assert.equal(secret.equals(''), false);
    assert.equal(secret.equals('hunter2-app-password-and-more'), false);
    assert.equal(secret.equals('short'), false);
  });

  it('reports length without exposing the value', () => {
    assert.equal(secret.length, 'hunter2-app-password'.length);
  });
});
