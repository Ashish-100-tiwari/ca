/**
 * The ladder primitive, tested on its own small ladder.
 *
 * The two properties worth protecting are the two Phase 0 defects it exists to fix: the tail has
 * to terminate, and a missed morning must not lose a rung.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pickRung, type Rung } from '../../src/domain/ladder.ts';

const LADDER: readonly Rung<'early' | 'soon' | 'now' | 'late'>[] = [
  { threshold: -7, stage: 'early' },
  { threshold: -3, stage: 'soon' },
  { threshold: 0, stage: 'now' },
  { threshold: 10, stage: 'late' },
];

const none: ReadonlySet<string> = new Set();

describe('pickRung', () => {
  it('sends nothing before the first rung', () => {
    assert.deepEqual(pickRung(LADDER, -8, none),
      { action: 'none', reason: 'too early for the first reminder' });
    assert.deepEqual(pickRung(LADDER, -100, none).action, 'none');
  });

  it('fires a rung on its threshold', () => {
    assert.deepEqual(pickRung(LADDER, -7, none), { action: 'send', stage: 'early' });
    assert.deepEqual(pickRung(LADDER, -3, none), { action: 'send', stage: 'soon' });
    assert.deepEqual(pickRung(LADDER, 0, none), { action: 'send', stage: 'now' });
    assert.deepEqual(pickRung(LADDER, 10, none), { action: 'send', stage: 'late' });
  });

  it('holds the rung between thresholds, which is what makes catch-up work', () => {
    // The whole point: on a morning the scheduler did not run, the following morning still sends
    // the rung that was reached. Phase 0 matched the day exactly and lost it.
    assert.deepEqual(pickRung(LADDER, -6, none), { action: 'send', stage: 'early' });
    assert.deepEqual(pickRung(LADDER, -1, none), { action: 'send', stage: 'soon' });
    assert.deepEqual(pickRung(LADDER, 9, none), { action: 'send', stage: 'now' });
  });

  it('terminates: past the last rung there is nothing further to send', () => {
    const sent = new Set(['late']);
    for (const value of [10, 11, 50, 5000]) {
      assert.deepEqual(pickRung(LADDER, value, sent), { action: 'none', reason: 'already sent late' });
    }
  });

  it('does not backfill rungs it skipped past', () => {
    // An invoice imported 40 days overdue gets the rung it has reached, not four emails in one
    // morning. A burst reads to the client as the system malfunctioning.
    assert.deepEqual(pickRung(LADDER, 40, none), { action: 'send', stage: 'late' });
    assert.deepEqual(pickRung(LADDER, 40, new Set(['late'])).action, 'none');
    // 'early' was never sent and stays unsent, even though its threshold is long past.
    assert.deepEqual(pickRung(LADDER, 40, new Set(['early'])), { action: 'send', stage: 'late' });
  });

  it('sends each rung exactly once over the whole life of an entity', () => {
    const sent = new Set<string>();
    const stages: string[] = [];
    for (let value = -20; value <= 60; value++) {
      const picked = pickRung(LADDER, value, sent);
      if (picked.action === 'send') {
        stages.push(picked.stage);
        sent.add(picked.stage);
      }
    }
    assert.deepEqual(stages, ['early', 'soon', 'now', 'late']);
  });

  it('sends nothing at all from an empty ladder', () => {
    assert.equal(pickRung([], 99, none).action, 'none');
  });
});
