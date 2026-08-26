import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertKind, assertSafeMeta } from '../../src/vault/vault.ts';
import { assertUuid } from '../../src/db/client.ts';
import { loadApiConfig, loadDbConfig, loadMasterKey } from '../../src/config.ts';
import { generateKey } from '../../src/vault/crypto.ts';
import { mapPgError } from '../../src/api/pgErrors.ts';
import { entityRef } from '../../src/api/routes/entities.ts';

describe('assertSafeMeta', () => {
  it('accepts the non-secret companions a credential needs', () => {
    const meta = { host: 'smtp.gmail.com', port: 465, user: 'ops@x.co', secure: true };
    assert.deepEqual(assertSafeMeta(meta), meta);
  });

  it('rejects a key that looks like a secret, because meta is stored in plaintext', () => {
    for (const key of [
      'password', 'Password', 'pass', 'app_password', 'appPassword', 'apiKey', 'api_key',
      'token', 'secret', 'auth', 'credential', 'KEY',
    ]) {
      assert.throws(
        () => assertSafeMeta({ [key]: 'x' }),
        /looks like a secret/,
        `${key} should have been refused`,
      );
    }
  });

  it('does not refuse an innocent key that merely contains a substring', () => {
    assert.doesNotThrow(() => assertSafeMeta({ keyVersion: 1, hostname: 'x', passive: false }));
  });
});

describe('assertKind', () => {
  it('accepts the three known kinds', () => {
    for (const kind of ['gmail_smtp', 'gmail_imap', 'ai_key']) {
      assert.equal(assertKind(kind), kind);
    }
  });

  it('refuses anything else', () => {
    assert.throws(() => assertKind('whatsapp'), /unknown credential kind/);
    assert.throws(() => assertKind(''), /unknown credential kind/);
  });
});

describe('assertUuid', () => {
  it('accepts a uuid in either case', () => {
    assert.equal(assertUuid('3f7c1e2a-9b4d-4c6e-8a1f-2d3b4c5e6f70'), '3f7c1e2a-9b4d-4c6e-8a1f-2d3b4c5e6f70');
    assert.doesNotThrow(() => assertUuid('3F7C1E2A-9B4D-4C6E-8A1F-2D3B4C5E6F70'));
  });

  it('refuses anything that would reach set_config as junk', () => {
    for (const bad of ['', 'abc', "'; drop table clients; --", '3f7c1e2a9b4d4c6e8a1f2d3b4c5e6f70']) {
      assert.throws(() => assertUuid(bad, 'tenantId'), /tenantId is not a uuid/);
    }
  });
});

describe('config loading', () => {
  it('accepts a 32-byte base64 master key', () => {
    const key = generateKey().toString('base64');
    assert.equal(loadMasterKey({ CA_MASTER_KEY: key } as NodeJS.ProcessEnv).length, 32);
  });

  it('refuses a master key of the wrong length rather than stretching it', () => {
    assert.throws(
      () => loadMasterKey({ CA_MASTER_KEY: Buffer.alloc(16).toString('base64') } as NodeJS.ProcessEnv),
      /32 bytes/,
    );
    assert.throws(() => loadMasterKey({} as NodeJS.ProcessEnv), /invalid vault configuration/);
  });

  it('refuses a short internal API token', () => {
    assert.throws(
      () => loadApiConfig({ INTERNAL_API_TOKEN: 'short' } as NodeJS.ProcessEnv),
      /at least 32 characters/,
    );
  });

  it('applies the documented defaults', () => {
    const cfg = loadApiConfig({ INTERNAL_API_TOKEN: 'x'.repeat(32) } as NodeJS.ProcessEnv);
    assert.equal(cfg.PORT, 3000);
    assert.equal(cfg.HOST, '127.0.0.1');
    assert.equal(cfg.LOG_LEVEL, 'info');
  });

  it('requires a database url', () => {
    assert.throws(() => loadDbConfig({} as NodeJS.ProcessEnv), /invalid database configuration/);
  });
});

describe('mapPgError', () => {
  it('turns a unique violation into 409, which is what a duplicate job claim is', () => {
    const mapped = mapPgError({ code: '23505', constraint: 'job_runs_tenant_id_kind_key', message: 'dup' });
    assert.equal(mapped?.status, 409);
    assert.equal(mapped?.body.constraint, 'job_runs_tenant_id_kind_key');
  });

  it('turns a foreign key violation into 422 and says it is tenant-scoped', () => {
    const mapped = mapPgError({ code: '23503', message: 'fk' });
    assert.equal(mapped?.status, 422);
    assert.match(mapped!.body.error, /does not exist in this tenant/);
  });

  it('turns an RLS refusal into 403', () => {
    assert.equal(mapPgError({ code: '42501', message: 'rls' })?.status, 403);
  });

  it('leaves an unknown error alone so it becomes a logged 500', () => {
    assert.equal(mapPgError({ code: 'XX000', message: 'internal' }), null);
    assert.equal(mapPgError(new Error('plain')), null);
    assert.equal(mapPgError('a string'), null);
  });

  it('finds the code inside a wrapper, which is how Drizzle actually throws', () => {
    // Not hypothetical: Drizzle raises DrizzleQueryError('Failed query: ...') with the
    // pg error on `cause`. Reading only the top level turned every constraint violation
    // into a 500.
    const wrapped = new Error('Failed query: insert into "documents" ...', {
      cause: { code: '23503', constraint: 'documents_tenant_id_client_id_fkey', message: 'fk' },
    });
    const mapped = mapPgError(wrapped);
    assert.equal(mapped?.status, 422);
    assert.equal(mapped?.body.constraint, 'documents_tenant_id_client_id_fkey');
  });

  it('does not hang on a cause cycle', () => {
    const a: { message: string; cause?: unknown } = { message: 'a' };
    const b = { message: 'b', cause: a };
    a.cause = b;
    assert.equal(mapPgError(a), null);
  });
});

describe('entityRef', () => {
  it('accepts the documented shape', () => {
    assert.equal(entityRef.safeParse('document:3f7c1e2a-9b4d-4c6e-8a1f-2d3b4c5e6f70').success, true);
    assert.equal(entityRef.safeParse('invoice:3f7c1e2a-9b4d-4c6e-8a1f-2d3b4c5e6f70').success, true);
  });

  it('refuses a bare uuid, an unknown prefix, or a missing id', () => {
    for (const bad of [
      '3f7c1e2a-9b4d-4c6e-8a1f-2d3b4c5e6f70',
      'whatsapp:3f7c1e2a-9b4d-4c6e-8a1f-2d3b4c5e6f70',
      'document:',
      'document:not-a-uuid',
    ]) {
      assert.equal(entityRef.safeParse(bad).success, false, bad);
    }
  });
});
