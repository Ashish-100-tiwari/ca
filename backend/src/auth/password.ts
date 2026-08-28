/**
 * Password hashing, with `node:crypto` and nothing else.
 *
 * scrypt rather than bcrypt or argon2 for one reason that decides it: scrypt is in the standard
 * library and the other two are native addons. A CA firm's deployment is one small VPS and
 * `npm ci` on it must not need a compiler — the same argument that keeps the rest of this
 * codebase dependency-light, applied to the one place where a weak choice is unrecoverable.
 *
 * The stored form carries its own parameters:
 *
 *     scrypt$32768$8$1$<salt base64>$<hash base64>
 *          │     │  │ │
 *          │     │  │ └── p, parallelisation
 *          │     │  └──── r, block size
 *          │     └─────── N, cost. The expensive one.
 *          └───────────── the algorithm, so a later migration to argon2 can co-exist
 *
 * Written that way because the cost has to be raised every few years and the rows hashed under
 * the old cost must keep working. `verify` reads N, r and p back out of the row it is checking
 * rather than from a constant here, so raising `SCRYPT` below is a one-line change that breaks
 * nobody: old rows verify at their old cost and re-hash to the new one on next login (see
 * `needsRehash`). A scheme with the parameters implied by a constant instead has to choose
 * between never raising the cost and logging everybody out.
 *
 * Two things deliberately absent. There is no pepper: it would live in the same env file as
 * CA_MASTER_KEY and an attacker with the database usually has that too, so it buys less than it
 * costs in key management. And there is no maximum password length beyond the DoS bound in
 * `MAX_LENGTH` — scrypt has no 72-byte truncation the way bcrypt does, so a passphrase is
 * hashed whole.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Wrapped by hand rather than with `promisify`, whose type for the overloaded `scrypt` drops the
 * options argument — and the options are where N, r, p and maxmem live, so the promisified form is
 * unusable here.
 */
const scrypt = (
  password: Buffer, salt: Buffer, keylen: number, options: ScryptOptions,
): Promise<Buffer> => new Promise((resolve, reject) => {
  scryptCb(password, salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key)));
});

/**
 * N=32768 is ~50-100ms per hash on the VPS class this runs on, which is the usual target: slow
 * enough that an offline attack on a leaked table is expensive, fast enough that a login does
 * not feel broken and that a burst of them cannot exhaust the event loop.
 *
 * `maxmem` is not a cost parameter, it is a ceiling Node imposes: scrypt needs roughly
 * 128 * N * r bytes — 32MB at these settings — and Node's default maxmem is exactly 32MB, so
 * the call fails by a hair without this. Set to 64MB to leave room for one cost increase.
 */
const SCRYPT = { N: 32768, r: 8, p: 1 } as const;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MAXMEM = 64 * 1024 * 1024;

/**
 * A bound on work an unauthenticated caller can ask for, not a rule about good passwords.
 * scrypt's cost is in N and not in the input length, so this is generous on purpose.
 */
const MAX_LENGTH = 1024;

/** The shortest thing we will store. Enforced here so no caller can forget to. */
export const MIN_LENGTH = 12;

export class PasswordError extends Error {}

const encode = (buf: Buffer): string => buf.toString('base64');

/**
 * Normalised before hashing, because the same passphrase typed on two keyboards can arrive as
 * two different byte sequences — an accented character is one code point or two depending on the
 * input method, and a user who cannot log in from their phone has no way to discover why. NFKC
 * is what WebAuthn and PRECIS settled on for the same problem.
 */
const bytes = (password: string): Buffer => Buffer.from(password.normalize('NFKC'), 'utf8');

export function assertUsable(password: string): void {
  // Length in code points, so a passphrase of emoji is not counted as four characters each.
  const length = [...password.normalize('NFKC')].length;
  if (length < MIN_LENGTH) {
    throw new PasswordError(`password must be at least ${MIN_LENGTH} characters`);
  }
  if (password.length > MAX_LENGTH) {
    throw new PasswordError(`password must be at most ${MAX_LENGTH} characters`);
  }
}

export async function hashPassword(password: string): Promise<string> {
  assertUsable(password);
  const salt = randomBytes(SALT_LENGTH);
  const { N, r, p } = SCRYPT;
  const hash = await scrypt(bytes(password), salt, KEY_LENGTH, { N, r, p, maxmem: MAXMEM });
  return `scrypt$${N}$${r}$${p}$${encode(salt)}$${encode(hash)}`;
}

/**
 * A syntactically valid hash that no password matches, for the timing-equalisation path in
 * login.ts: an unknown email must cost the same scrypt as a known one, or the response time
 * answers "does this address have an account?" for anyone who cares to measure.
 *
 * Built from the same `SCRYPT` constant as a real hash rather than hardcoded, so raising the cost
 * keeps the two paths equal — a stale constant here would silently re-open the oracle it exists
 * to close.
 */
export const DUMMY_HASH = [
  'scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
  encode(Buffer.alloc(SALT_LENGTH)), encode(Buffer.alloc(KEY_LENGTH)),
].join('$');

type Parsed = { N: number; r: number; p: number; salt: Buffer; hash: Buffer };

/**
 * Strict, and it throws rather than returning false.
 *
 * A row this cannot parse is a corrupt or truncated hash, not a wrong password, and the two must
 * not look the same to the caller: "false" would be reported to the user as bad credentials and
 * the real fault — a column that got rewritten by something — would never surface.
 */
function parse(stored: string): Parsed {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    throw new PasswordError('stored password hash is not in the expected format');
  }
  const [, rawN, rawR, rawP, salt, hash] = parts as [string, string, string, string, string, string];
  const N = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  // A cost read out of the database and handed to scrypt is untrusted input in the one way that
  // matters: an absurd N is a memory allocation, so it is bounded rather than merely numeric.
  const sane = (v: number, max: number) => Number.isInteger(v) && v > 0 && v <= max;
  if (!sane(N, 1 << 20) || !sane(r, 32) || !sane(p, 16)) {
    throw new PasswordError('stored password hash has implausible scrypt parameters');
  }
  return { N, r, p, salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64') };
}

/**
 * Constant-time in the comparison, and it does not short-circuit on length: `timingSafeEqual`
 * throws on a length mismatch, so the lengths are checked first and a mismatch is a plain false.
 * That leak is the length of a hash we generated, which is a constant.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const { N, r, p, salt, hash } = parse(stored);
  // Not assertUsable: a password that is now too short by today's rules must still verify, or
  // raising MIN_LENGTH would lock out every existing user. The DoS bound still applies.
  if (password.length > MAX_LENGTH) return false;
  const candidate = await scrypt(
    bytes(password), salt, hash.length, { N, r, p, maxmem: MAXMEM },
  );
  return candidate.length === hash.length && timingSafeEqual(candidate, hash);
}

/**
 * Whether a row that just verified should be written back at today's cost.
 *
 * Called after a successful login, which is the only moment the plaintext exists and therefore
 * the only moment a re-hash is possible.
 */
export function needsRehash(stored: string): boolean {
  try {
    const { N, r, p } = parse(stored);
    return N !== SCRYPT.N || r !== SCRYPT.r || p !== SCRYPT.p;
  } catch {
    // Unparseable is not "needs rehashing" — it is a fault, and verifyPassword will say so.
    return false;
  }
}
