/**
 * Which of the day's four slots a tenant's local clock has reached.
 *
 * This is the file that decides whether a firm in Kolkata gets its reminders at 9am or at 2:30pm,
 * which was the Phase 0 bug, so the boundaries are tested to the minute.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SLOTS, SLOT_LATEST_START, slotByName, slotsDue } from '../../src/schedule/slots.ts';

const names = (localTime: string): string[] => slotsDue(localTime).map((s) => s.name);

describe('the slot table', () => {
  it('is ordered, half an hour apart, and one kind each', () => {
    assert.deepEqual(SLOTS.map((s) => s.at), ['09:00', '09:30', '10:00', '10:30']);
    assert.deepEqual(SLOTS.map((s) => s.name), ['compliance', 'documents', 'leads', 'invoices']);
    assert.equal(new Set(SLOTS.map((s) => s.kind)).size, SLOTS.length);
  });

  it('puts compliance first, because a filing deadline outranks a lead', () => {
    // The staggering is also a priority order: if the day's send cap runs out, it runs out on
    // lead follow-ups and not on a return due today.
    assert.equal(SLOTS[0]?.name, 'compliance');
    assert.equal(SLOTS[SLOTS.length - 1]?.name, 'invoices');
  });

  it('uses zero-padded times, so a string comparison is a time comparison', () => {
    for (const slot of SLOTS) assert.match(slot.at, /^\d{2}:\d{2}$/);
  });
});

describe('slotsDue', () => {
  it('is empty before the first slot', () => {
    assert.deepEqual(names('00:00'), []);
    assert.deepEqual(names('08:59'), []);
  });

  it('opens each slot on its minute', () => {
    assert.deepEqual(names('09:00'), ['compliance']);
    assert.deepEqual(names('09:30'), ['compliance', 'documents']);
    assert.deepEqual(names('10:00'), ['compliance', 'documents', 'leads']);
    assert.deepEqual(names('10:30'), ['compliance', 'documents', 'leads', 'invoices']);
  });

  it('does not open a slot a minute early', () => {
    assert.deepEqual(names('09:29'), ['compliance']);
    assert.deepEqual(names('10:29'), ['compliance', 'documents', 'leads']);
  });

  it('still offers every missed slot in the afternoon, so nothing is lost to an outage', () => {
    assert.deepEqual(names('14:30').length, 4);
    assert.deepEqual(names('20:59').length, 4);
    assert.deepEqual(names(SLOT_LATEST_START).length, 4);
  });

  it('stops offering them once it is too late in the evening to email a client', () => {
    // A payment reminder at 23:50 reads as a firm that is automated badly, and tomorrow's 9am
    // pass sends exactly the same thing — every rule is expressed against dates, not against
    // "did we run today".
    assert.deepEqual(names('21:01'), []);
    assert.deepEqual(names('23:59'), []);
  });

  it('accepts the seconds Postgres will sometimes hand it', () => {
    assert.deepEqual(names('09:00:00'), ['compliance']);
    assert.deepEqual(names('09:29:59'), ['compliance']);
    assert.deepEqual(names('09:30:00.123'), ['compliance', 'documents']);
  });

  it('throws on anything that is not a local time', () => {
    for (const bad of ['9:00', '0900', '', 'noon', '09:00 AM']) {
      assert.throws(() => slotsDue(bad), /not an 'HH:MM' local time/);
    }
  });
});

describe('slotByName', () => {
  it('finds each slot', () => {
    for (const slot of SLOTS) assert.equal(slotByName(slot.name), slot);
  });

  it('lists the valid names when given a wrong one', () => {
    assert.throws(() => slotByName('invoice'), /no such slot "invoice"/);
    assert.throws(() => slotByName('invoice'), /compliance, documents, leads, invoices/);
  });
});
