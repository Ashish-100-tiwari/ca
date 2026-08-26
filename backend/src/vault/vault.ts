/**
 * The credential vault: database side of the envelope scheme in crypto.ts.
 *
 * Everything here takes an explicit transaction handle so the caller controls atomicity
 * — rotation in particular must rewrite the key row and every credential together or
 * not at all.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { assertUuid } from '../db/client.ts';
import { tenantCredentials, tenantDataKeys } from '../db/schema.ts';
import {
  credentialAad, decrypt, encrypt, generateKey, Secret, unwrapDataKey, wrapDataKey,
} from './crypto.ts';

export const CREDENTIAL_KINDS = ['gmail_smtp', 'gmail_imap', 'ai_key'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export type CredentialMeta = Record<string, string | number | boolean>;

/**
 * Keys that must never appear in `meta`. meta is stored in plaintext jsonb and is
 * returned by the API, so a password landing there would defeat the entire vault. The
 * check is on the key name because that is the mistake people actually make — copying a
 * whole SMTP config object into meta.
 */
const FORBIDDEN_META_KEYS = [
  'password', 'pass', 'secret', 'token', 'key', 'apikey', 'api_key', 'app_password',
  'credential', 'auth',
];

export function assertSafeMeta(meta: CredentialMeta): CredentialMeta {
  for (const raw of Object.keys(meta)) {
    // Normalise away case, digits and separators so app_password, appPassword and
    // APP_PASSWORD_2 all collapse to the same word. Matching on equality-or-suffix
    // rather than substring keeps keyVersion, hostname and passive allowed while still
    // catching clientSecret and apiKey.
    const k = raw.toLowerCase().replace(/[^a-z]/g, '');
    if (FORBIDDEN_META_KEYS.some((word) => k === word || k.endsWith(word))) {
      throw new Error(
        `meta key ${JSON.stringify(raw)} looks like a secret; meta is stored in plaintext — ` +
        'pass the secret itself as the credential value',
      );
    }
  }
  return meta;
}

export function assertKind(kind: string): CredentialKind {
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`unknown credential kind ${JSON.stringify(kind)}`);
  }
  return kind as CredentialKind;
}

type DataKey = { keyVersion: number; dek: Buffer };

/** Current (non-retired) data key for a tenant, creating the first one on demand. */
export async function ensureDataKey(
  tx: Tx, tenantId: string, masterKey: Buffer,
): Promise<DataKey> {
  assertUuid(tenantId, 'tenantId');
  const existing = await tx
    .select({ keyVersion: tenantDataKeys.keyVersion, wrappedKey: tenantDataKeys.wrappedKey })
    .from(tenantDataKeys)
    .where(and(eq(tenantDataKeys.tenantId, tenantId), sql`retired_at is null`))
    .orderBy(sql`key_version desc`)
    .limit(1);

  const current = existing[0];
  if (current) {
    return {
      keyVersion: current.keyVersion,
      dek: unwrapDataKey(masterKey, tenantId, current.keyVersion, current.wrappedKey),
    };
  }

  const keyVersion = 1;
  const dek = generateKey();
  await tx.insert(tenantDataKeys).values({
    tenantId,
    keyVersion,
    wrappedKey: wrapDataKey(masterKey, tenantId, keyVersion, dek),
  });
  return { keyVersion, dek };
}

export async function putCredential(
  tx: Tx,
  tenantId: string,
  kind: CredentialKind,
  value: Secret | string,
  meta: CredentialMeta,
  masterKey: Buffer,
): Promise<void> {
  assertKind(kind);
  assertSafeMeta(meta);
  const plaintext = value instanceof Secret ? value.expose() : value;
  if (!plaintext) throw new Error('refusing to store an empty credential');

  const { keyVersion, dek } = await ensureDataKey(tx, tenantId, masterKey);
  const ciphertext = encrypt(dek, credentialAad(tenantId, kind, keyVersion), plaintext);

  await tx
    .insert(tenantCredentials)
    .values({ tenantId, kind, keyVersion, ciphertext, meta })
    .onConflictDoUpdate({
      target: [tenantCredentials.tenantId, tenantCredentials.kind],
      set: { keyVersion, ciphertext, meta, rotatedAt: sql`now()` },
    });
}

export type LoadedCredential = { secret: Secret; meta: CredentialMeta; keyVersion: number };

export async function getCredential(
  tx: Tx, tenantId: string, kind: CredentialKind, masterKey: Buffer,
): Promise<LoadedCredential | null> {
  assertKind(kind);
  assertUuid(tenantId, 'tenantId');

  const rows = await tx
    .select()
    .from(tenantCredentials)
    .where(and(eq(tenantCredentials.tenantId, tenantId), eq(tenantCredentials.kind, kind)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;

  const keyRows = await tx
    .select({ wrappedKey: tenantDataKeys.wrappedKey })
    .from(tenantDataKeys)
    .where(and(
      eq(tenantDataKeys.tenantId, tenantId),
      eq(tenantDataKeys.keyVersion, row.keyVersion),
    ))
    .limit(1);
  const keyRow = keyRows[0];
  if (!keyRow) {
    throw new Error(
      `credential ${kind} references data key version ${row.keyVersion}, which is missing`,
    );
  }

  const dek = unwrapDataKey(masterKey, tenantId, row.keyVersion, keyRow.wrappedKey);
  return {
    secret: decrypt(dek, credentialAad(tenantId, kind, row.keyVersion), row.ciphertext),
    meta: (row.meta ?? {}) as CredentialMeta,
    keyVersion: row.keyVersion,
  };
}

/** Metadata only — safe to return over the API. Never includes the secret. */
export async function listCredentials(tx: Tx, tenantId: string) {
  assertUuid(tenantId, 'tenantId');
  return tx
    .select({
      kind: tenantCredentials.kind,
      meta: tenantCredentials.meta,
      keyVersion: tenantCredentials.keyVersion,
      rotatedAt: tenantCredentials.rotatedAt,
    })
    .from(tenantCredentials)
    .where(eq(tenantCredentials.tenantId, tenantId));
}

/**
 * Mint a new data key and re-encrypt every credential under it, in one transaction.
 *
 * The old key row is marked retired rather than deleted: a restored backup taken
 * mid-rotation still has the key its ciphertexts were written with, and the FK from
 * tenant_credentials would block the delete anyway.
 */
export async function rotateDataKey(
  tx: Tx, tenantId: string, masterKey: Buffer,
): Promise<{ from: number; to: number; reEncrypted: number }> {
  assertUuid(tenantId, 'tenantId');
  const current = await ensureDataKey(tx, tenantId, masterKey);

  const creds = await tx
    .select()
    .from(tenantCredentials)
    .where(eq(tenantCredentials.tenantId, tenantId));

  // Decrypt everything before writing anything, so a single unreadable credential
  // aborts the rotation instead of leaving half the rows on the new key.
  const plaintexts = new Map<string, string>();
  for (const cred of creds) {
    const keyRows = await tx
      .select({ wrappedKey: tenantDataKeys.wrappedKey })
      .from(tenantDataKeys)
      .where(and(
        eq(tenantDataKeys.tenantId, tenantId),
        eq(tenantDataKeys.keyVersion, cred.keyVersion),
      ))
      .limit(1);
    const wrapped = keyRows[0]?.wrappedKey;
    if (!wrapped) throw new Error(`data key version ${cred.keyVersion} is missing`);
    const dek = unwrapDataKey(masterKey, tenantId, cred.keyVersion, wrapped);
    plaintexts.set(
      cred.kind,
      decrypt(dek, credentialAad(tenantId, cred.kind, cred.keyVersion), cred.ciphertext).expose(),
    );
  }

  const nextVersion = current.keyVersion + 1;
  const nextDek = generateKey();
  await tx.insert(tenantDataKeys).values({
    tenantId,
    keyVersion: nextVersion,
    wrappedKey: wrapDataKey(masterKey, tenantId, nextVersion, nextDek),
  });

  for (const [kind, plaintext] of plaintexts) {
    await tx
      .update(tenantCredentials)
      .set({
        keyVersion: nextVersion,
        ciphertext: encrypt(nextDek, credentialAad(tenantId, kind, nextVersion), plaintext),
        rotatedAt: sql`now()`,
      })
      .where(and(eq(tenantCredentials.tenantId, tenantId), eq(tenantCredentials.kind, kind)));
  }

  await tx
    .update(tenantDataKeys)
    .set({ retiredAt: sql`now()` })
    .where(and(
      eq(tenantDataKeys.tenantId, tenantId),
      eq(tenantDataKeys.keyVersion, current.keyVersion),
    ));

  return { from: current.keyVersion, to: nextVersion, reEncrypted: plaintexts.size };
}
