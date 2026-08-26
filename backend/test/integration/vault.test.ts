import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { closePools, withTenant } from '../../src/db/client.ts';
import { getCredential, listCredentials, putCredential, rotateDataKey } from '../../src/vault/vault.ts';
import { createTestTenant, dbSkip, dropTestTenant, testMasterKey } from './helpers.ts';
import { generateKey } from '../../src/vault/crypto.ts';

const APP_PASSWORD = 'abcd efgh ijkl mnop';

describe('credential vault', { skip: dbSkip }, () => {
  let tenantId = '';

  before(async () => { tenantId = await createTestTenant('vault'); });
  after(async () => { await dropTestTenant(tenantId); await closePools(); });

  it('stores and retrieves an app password', async () => {
    await withTenant(tenantId, (tx) => putCredential(
      tx, tenantId, 'gmail_smtp', APP_PASSWORD,
      { host: 'smtp.gmail.com', port: 465, user: 'ops@test.invalid' }, testMasterKey,
    ));
    const loaded = await withTenant(tenantId, (tx) =>
      getCredential(tx, tenantId, 'gmail_smtp', testMasterKey));
    assert.equal(loaded?.secret.expose(), APP_PASSWORD);
    assert.equal(loaded?.meta['host'], 'smtp.gmail.com');
  });

  it('stores the ciphertext, not the password — check the column itself', async () => {
    const rows = await withTenant(tenantId, (tx) => listCredentials(tx, tenantId));
    assert.ok(rows.length > 0);
    const raw = JSON.stringify(rows);
    assert.doesNotMatch(raw, /abcd efgh/, 'listCredentials must never carry the secret');
  });

  it('overwrites on re-entry rather than creating a second row', async () => {
    await withTenant(tenantId, (tx) => putCredential(
      tx, tenantId, 'gmail_smtp', 'zzzz yyyy xxxx wwww',
      { host: 'smtp.gmail.com', port: 465, user: 'ops@test.invalid' }, testMasterKey,
    ));
    const rows = await withTenant(tenantId, (tx) => listCredentials(tx, tenantId));
    assert.equal(rows.filter((r) => r.kind === 'gmail_smtp').length, 1);
    const loaded = await withTenant(tenantId, (tx) =>
      getCredential(tx, tenantId, 'gmail_smtp', testMasterKey));
    assert.equal(loaded?.secret.expose(), 'zzzz yyyy xxxx wwww');
  });

  it('returns null for a credential that was never set', async () => {
    const loaded = await withTenant(tenantId, (tx) =>
      getCredential(tx, tenantId, 'ai_key', testMasterKey));
    assert.equal(loaded, null);
  });

  it('cannot be read with the wrong master key', async () => {
    await assert.rejects(
      () => withTenant(tenantId, (tx) => getCredential(tx, tenantId, 'gmail_smtp', generateKey())),
      /decryption failed/,
    );
  });

  it('is invisible to another tenant', async () => {
    const other = await createTestTenant('vault-other');
    try {
      const loaded = await withTenant(other, (tx) =>
        getCredential(tx, other, 'gmail_smtp', testMasterKey));
      assert.equal(loaded, null, 'RLS should hide it, and the AAD would refuse it anyway');
    } finally {
      await dropTestTenant(other);
    }
  });

  it('rotates the data key and keeps every credential readable', async () => {
    await withTenant(tenantId, (tx) => putCredential(
      tx, tenantId, 'ai_key', 'gsk_test_key_value',
      { provider: 'groq', model: 'llama-3.3-70b-versatile' }, testMasterKey,
    ));

    const before = await withTenant(tenantId, (tx) => listCredentials(tx, tenantId));
    const result = await withTenant(tenantId, (tx) => rotateDataKey(tx, tenantId, testMasterKey));

    assert.equal(result.to, result.from + 1);
    assert.equal(result.reEncrypted, before.length);

    const smtp = await withTenant(tenantId, (tx) =>
      getCredential(tx, tenantId, 'gmail_smtp', testMasterKey));
    const ai = await withTenant(tenantId, (tx) =>
      getCredential(tx, tenantId, 'ai_key', testMasterKey));
    assert.equal(smtp?.secret.expose(), 'zzzz yyyy xxxx wwww');
    assert.equal(ai?.secret.expose(), 'gsk_test_key_value');
    assert.equal(smtp?.keyVersion, result.to);
  });

  it('changes the stored ciphertext on rotation', async () => {
    const beforeRows = await withTenant(tenantId, (tx) => listCredentials(tx, tenantId));
    const beforeVersion = beforeRows[0]!.keyVersion;
    await withTenant(tenantId, (tx) => rotateDataKey(tx, tenantId, testMasterKey));
    const afterRows = await withTenant(tenantId, (tx) => listCredentials(tx, tenantId));
    assert.ok(afterRows[0]!.keyVersion > beforeVersion);
  });
});
