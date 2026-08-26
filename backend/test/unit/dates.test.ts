/**
 * Calendar-day arithmetic. The plan's warning for this phase is that "off-by-one days are
 * invisible until a client is annoyed", so the cases here are the boundaries: month ends, year
 * ends, February in a leap year, and the two days a year a clock moves.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addDaysToDate, daysBetweenDates, parseIsoDate } from '../../src/domain/dates.ts';

describe('parseIsoDate', () => {
  it('anchors at UTC midnight', () => {
    assert.equal(parseIsoDate('2026-08-24').toISOString(), '2026-08-24T00:00:00.000Z');
  });

  it('rejects anything that is not exactly YYYY-MM-DD', () => {
    for (const bad of ['2026-8-24', '24-08-2026', '2026/08/24', '2026-08-24T00:00:00Z', '', ' ']) {
      assert.throws(() => parseIsoDate(bad), /not a 'YYYY-MM-DD' date/);
    }
  });

  it('rejects a day that does not exist, instead of rolling it into next month', () => {
    // Date.UTC(2026, 1, 30) is 2026-03-02. Accepting it would mean a due date silently landing
    // in the wrong month — and every reminder about it being two days early.
    assert.throws(() => parseIsoDate('2026-02-30'), /not a real date/);
    assert.throws(() => parseIsoDate('2026-13-01'), /not a real date/);
    assert.throws(() => parseIsoDate('2026-04-31'), /not a real date/);
    assert.throws(() => parseIsoDate('2027-02-29'), /not a real date/);
  });

  it('accepts 29 February in a leap year', () => {
    assert.equal(parseIsoDate('2028-02-29').toISOString(), '2028-02-29T00:00:00.000Z');
  });
});

describe('daysBetweenDates', () => {
  it('counts forwards, backwards and to itself', () => {
    assert.equal(daysBetweenDates('2026-08-24', '2026-08-31'), 7);
    assert.equal(daysBetweenDates('2026-08-31', '2026-08-24'), -7);
    assert.equal(daysBetweenDates('2026-08-24', '2026-08-24'), 0);
  });

  it('crosses month and year ends', () => {
    assert.equal(daysBetweenDates('2026-08-31', '2026-09-01'), 1);
    assert.equal(daysBetweenDates('2025-12-31', '2026-01-01'), 1);
    assert.equal(daysBetweenDates('2028-02-28', '2028-03-01'), 2);
    assert.equal(daysBetweenDates('2026-02-28', '2026-03-01'), 1);
  });

  it('is unaffected by a daylight-saving transition', () => {
    // 29 March 2026 is the day the UK and most of Europe lose an hour. A local-midnight anchor
    // would make this pair 0.958 days and floor it to 0, so a filing due on the 30th would look
    // like it was due today.
    assert.equal(daysBetweenDates('2026-03-28', '2026-03-30'), 2);
    // And the day the hour comes back, in the other direction.
    assert.equal(daysBetweenDates('2026-10-24', '2026-10-26'), 2);
  });
});

describe('addDaysToDate', () => {
  it('handles month, year and leap-year ends', () => {
    assert.equal(addDaysToDate('2026-08-31', 1), '2026-09-01');
    assert.equal(addDaysToDate('2026-12-31', 1), '2027-01-01');
    assert.equal(addDaysToDate('2026-03-01', -1), '2026-02-28');
    assert.equal(addDaysToDate('2028-02-28', 1), '2028-02-29');
    assert.equal(addDaysToDate('2026-08-24', 0), '2026-08-24');
  });

  it('round-trips with daysBetweenDates', () => {
    for (const n of [1, 3, 7, 15, 31, 365]) {
      const later = addDaysToDate('2026-08-24', n);
      assert.equal(daysBetweenDates('2026-08-24', later), n);
    }
  });
});
