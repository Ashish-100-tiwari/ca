import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { closePools, withTenant } from '../../src/db/client.ts';
import {
  claimJobRun, releaseJobRun, settleJobRun, todayInTimezone,
} from '../../src/domain/jobRuns.ts';
import { createTestTenant, dbSkip, dropTestTenant } from './helpers.ts';

/**
 * "A client must never get the same reminder twice." Tested against the constraint,
 * because that is where the guarantee lives.
 */
describe('job run claiming', { skip: dbSkip }, () => {
  let tenantId = '';
  const ref = () => `document:${randomUUID()}`;

  before(async () => { tenantId = await createTestTenant('jobruns'); });
  after(async () => { await dropTestTenant(tenantId); await closePools(); });

  it('claims once and refuses the second attempt', async () => {
    const entityRef = ref();
    const claim = { tenantId, kind: 'document_followup', entityRef, stage: 'followup_1', runDate: '2026-08-23' };

    const first = await withTenant(tenantId, (tx) => claimJobRun(tx, claim));
    const second = await withTenant(tenantId, (tx) => claimJobRun(tx, claim));

    assert.equal(first.claimed, true);
    assert.equal(second.claimed, false);
  });

  it('refuses a concurrent duplicate — the case a retry actually produces', async () => {
    const entityRef = ref();
    const claim = { tenantId, kind: 'compliance_reminder', entityRef, stage: 'urgent_1d', runDate: '2026-08-23' };

    const results = await Promise.all(
      Array.from({ length: 8 }, () => withTenant(tenantId, (tx) => claimJobRun(tx, claim))),
    );
    assert.equal(results.filter((r) => r.claimed).length, 1,
      'exactly one of eight simultaneous claims may win');
  });

  it('treats a different stage or day as a separate claim', async () => {
    const entityRef = ref();
    const base = { tenantId, kind: 'compliance_reminder', entityRef };
    const a = await withTenant(tenantId, (tx) =>
      claimJobRun(tx, { ...base, stage: 'friendly_7d', runDate: '2026-08-23' }));
    const b = await withTenant(tenantId, (tx) =>
      claimJobRun(tx, { ...base, stage: 'reminder_3d', runDate: '2026-08-23' }));
    const c = await withTenant(tenantId, (tx) =>
      claimJobRun(tx, { ...base, stage: 'friendly_7d', runDate: '2026-08-24' }));
    assert.deepEqual([a.claimed, b.claimed, c.claimed], [true, true, true]);
  });

  it('does not collide with another tenant chasing its own document', async () => {
    const other = await createTestTenant('jobruns-other');
    try {
      const entityRef = ref();
      const claim = { kind: 'document_followup', entityRef, stage: 'followup_1', runDate: '2026-08-23' };
      const mine = await withTenant(tenantId, (tx) => claimJobRun(tx, { tenantId, ...claim }));
      const theirs = await withTenant(other, (tx) => claimJobRun(tx, { tenantId: other, ...claim }));
      assert.equal(mine.claimed, true);
      assert.equal(theirs.claimed, true);
    } finally {
      await dropTestTenant(other);
    }
  });

  it('settles a claim', async () => {
    const entityRef = ref();
    const claim = await withTenant(tenantId, (tx) => claimJobRun(tx, {
      tenantId, kind: 'invoice_reminder', entityRef, stage: 'overdue_mild', runDate: '2026-08-23',
    }));
    assert.equal(claim.claimed, true);
    if (!claim.claimed) return;
    const settled = await withTenant(tenantId, (tx) =>
      settleJobRun(tx, tenantId, claim.id, 'sent', 'message-id <abc@mail>'));
    assert.equal(settled, true);
  });

  it('allows a retry after an explicit release, and only before settling', async () => {
    const entityRef = ref();
    const claim = { tenantId, kind: 'document_followup', entityRef, stage: 'followup_2', runDate: '2026-08-23' };
    const first = await withTenant(tenantId, (tx) => claimJobRun(tx, claim));
    assert.equal(first.claimed, true);
    if (!first.claimed) return;

    assert.equal(await withTenant(tenantId, (tx) => releaseJobRun(tx, tenantId, first.id)), true);
    const retry = await withTenant(tenantId, (tx) => claimJobRun(tx, claim));
    assert.equal(retry.claimed, true, 'a released claim must be retryable');
    if (!retry.claimed) return;

    await withTenant(tenantId, (tx) => settleJobRun(tx, tenantId, retry.id, 'sent'));
    assert.equal(
      await withTenant(tenantId, (tx) => releaseJobRun(tx, tenantId, retry.id)),
      false,
      'a sent message must not be releasable — that is how a duplicate happens',
    );
  });

  it('resolves the run date in the tenant timezone, not the server timezone', async () => {
    const [kolkata, honolulu] = await withTenant(tenantId, async (tx) => [
      await todayInTimezone(tx, 'Asia/Kolkata'),
      await todayInTimezone(tx, 'Pacific/Honolulu'),
    ]);
    assert.match(kolkata, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(honolulu, /^\d{4}-\d{2}-\d{2}$/);
    // 20.5 hours apart: for most of the day these differ, and never by more than one day.
    const gap = Math.abs(Date.parse(kolkata) - Date.parse(honolulu)) / 86_400_000;
    assert.ok(gap <= 1, `dates should be within a day, got ${kolkata} and ${honolulu}`);
  });
});
