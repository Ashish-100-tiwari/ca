/**
 * Envelope encryption for tenant credentials. Node's own crypto, no dependencies.
 *
 *   master key (env, never in the database)
 *     wraps -> per-tenant data key (stored wrapped in tenant_data_keys)
 *       encrypts -> the credential itself (tenant_credentials.ciphertext)
 *
 * Why bother with two layers rather than encrypting with the master key directly:
 * rotating a tenant's key touches one small row instead of rewriting every secret, a
 * compromised data key exposes one tenant rather than all of them, and the blast radius
 * of a leaked database backup is "nothing" because the master key was never in it.
 *
 * AES-256-GCM throughout, with additional authenticated data binding every ciphertext
 * to the tenant, the credential kind and the key version. AAD is not stored — it is
 * recomputed from context at decrypt time — so a row copied from tenant A to tenant B,
 * or from the smtp slot to the ai_key slot, fails authentication instead of decrypting.
 * GCM without AAD would have decrypted it happily.
 */
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12; // 96 bits, the size GCM is specified for
const TAG_BYTES = 16;
const PREFIX = 'ca1';

export type Aad = string;

const b64u = (b: Buffer): string => b.toString('base64url');
const unb64u = (s: string): Buffer => Buffer.from(s, 'base64url');

export function assertKey(key: Buffer, what = 'key'): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error(`${what} must be ${KEY_BYTES} bytes, got ${key.length}`);
  }
  return key;
}

/** A fresh 256-bit key from the OS CSPRNG. */
export const generateKey = (): Buffer => randomBytes(KEY_BYTES);

/**
 * Wraps a value in something that will not appear in a log line, a JSON response or a
 * stack trace. Gmail app passwords are full mailbox access; the only way to keep them
 * out of logs reliably is to make the plaintext unreachable without saying `.expose()`.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  expose(): string {
    return this.#value;
  }

  get length(): number {
    return this.#value.length;
  }

  /** Constant-time comparison, so Secret can be used for token checks too. */
  equals(other: Secret | string): boolean {
    const a = Buffer.from(this.#value, 'utf8');
    const b = Buffer.from(other instanceof Secret ? other.expose() : other, 'utf8');
    // timingSafeEqual throws on a length mismatch, which itself leaks length. Compare
    // fixed-width digests of equal size instead of branching on it.
    if (a.length !== b.length) {
      const pad = Buffer.alloc(Math.max(a.length, b.length));
      const aPad = Buffer.concat([a, pad]).subarray(0, pad.length);
      const bPad = Buffer.concat([b, pad]).subarray(0, pad.length);
      timingSafeEqual(aPad, bPad);
      return false;
    }
    return timingSafeEqual(a, b);
  }

  toString(): string {
    return '[Secret]';
  }

  toJSON(): string {
    return '[Secret]';
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[Secret]';
  }
}

/**
 * `ca1.<iv>.<tag>.<ciphertext>`, all base64url. Single-line and safe in a text column,
 * a log file or a CSV. The prefix is a format version: if the algorithm ever changes,
 * old rows are still identifiable and decryptable.
 */
export function encrypt(key: Buffer, aad: Aad, plaintext: string): string {
  assertKey(key);
  if (!aad) throw new Error('aad is required — an unbound ciphertext is relocatable');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [PREFIX, b64u(iv), b64u(cipher.getAuthTag()), b64u(ct)].join('.');
}

export function decrypt(key: Buffer, aad: Aad, envelope: string): Secret {
  assertKey(key);
  if (!aad) throw new Error('aad is required');
  const parts = envelope.split('.');
  if (parts.length !== 4 || parts[0] !== PREFIX) {
    throw new Error('malformed ciphertext envelope');
  }
  const [, ivRaw, tagRaw, ctRaw] = parts as [string, string, string, string];
  const iv = unb64u(ivRaw);
  const tag = unb64u(tagRaw);
  if (iv.length !== IV_BYTES) throw new Error('malformed ciphertext envelope: iv length');
  if (tag.length !== TAG_BYTES) throw new Error('malformed ciphertext envelope: tag length');
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  try {
    const pt = Buffer.concat([decipher.update(unb64u(ctRaw)), decipher.final()]);
    return new Secret(pt.toString('utf8'));
  } catch {
    // Never surface the underlying reason: it differs between a wrong key, a tampered
    // tag and a mismatched AAD, and that difference is an oracle.
    throw new Error('decryption failed: wrong key, wrong context, or tampered ciphertext');
  }
}

/** AAD for a wrapped data key. Binds the key to its tenant and version. */
export const dataKeyAad = (tenantId: string, keyVersion: number): Aad =>
  `cadek:v1:${tenantId}:${keyVersion}`;

/** AAD for a credential. Binds it to its tenant, slot and the key that encrypted it. */
export const credentialAad = (tenantId: string, kind: string, keyVersion: number): Aad =>
  `cacred:v1:${tenantId}:${kind}:${keyVersion}`;

export const wrapDataKey = (
  masterKey: Buffer, tenantId: string, keyVersion: number, dataKey: Buffer,
): string => encrypt(masterKey, dataKeyAad(tenantId, keyVersion), dataKey.toString('base64'));

export function unwrapDataKey(
  masterKey: Buffer, tenantId: string, keyVersion: number, wrapped: string,
): Buffer {
  const dek = Buffer.from(
    decrypt(masterKey, dataKeyAad(tenantId, keyVersion), wrapped).expose(),
    'base64',
  );
  return assertKey(dek, 'unwrapped data key');
}
