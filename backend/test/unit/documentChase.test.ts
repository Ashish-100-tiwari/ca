import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DOCUMENT_ESCALATION_ATTEMPT, DOCUMENT_FOLLOWUP_CAP, DOCUMENT_FOLLOWUP_INTERVAL_DAYS,
  decideDocumentChase, stalledOnImport, wholeDaysBetween,
} from '../../src/domain/documentChase.ts';

const NOW = new Date('2026-08-24T09:00:00.000Z');
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * 86_400_000);

/** A pending document, chased `attempts` times, last chased `since` days ago. */
const doc = (attempts: number, since: number, status = 'pending') => ({
  status,
  attempts,
  lastFollowupAt: daysAgo(since),
  requestedAt: daysAgo(since + 10),
});

describe('the document chase cap', () => {
  it('is the same number as the lead rule, so the product has one answer', () => {
    assert.equal(DOCUMENT_FOLLOWUP_CAP, 4);
    assert.equal(DOCUMENT_FOLLOWUP_INTERVAL_DAYS, 3);
  });

  it('escalates before the cap, not after — the partner needs an attempt left to spend', () => {
    assert.ok(DOCUMENT_ESCALATION_ATTEMPT < DOCUMENT_FOLLOWUP_CAP);
  });

  it('sends when the interval has elapsed', () => {
    assert.deepEqual(decideDocumentChase(doc(1, 3), NOW),
      { action: 'send', attempt: 2, escalate: false });
  });

  it('waits when it was chased today, and says for how long', () => {
    assert.deepEqual(decideDocumentChase(doc(1, 0), NOW), { action: 'wait', daysToWait: 3 });
    assert.deepEqual(decideDocumentChase(doc(1, 2), NOW), { action: 'wait', daysToWait: 1 });
  });

  it('copies the partner in from attempt 3', () => {
    assert.deepEqual(decideDocumentChase(doc(2, 5), NOW),
      { action: 'send', attempt: 3, escalate: true });
  });

  it('sends the last permitted attempt rather than stalling one early', () => {
    // attempts = 3 means three have been sent; the fourth is allowed, and it is the last.
    assert.deepEqual(decideDocumentChase(doc(3, 5), NOW),
      { action: 'send', attempt: 4, escalate: true });
  });

  it('stalls at the cap instead of sending a fifth email', () => {
    assert.deepEqual(decideDocumentChase(doc(4, 5), NOW), { action: 'stall', attempts: 4 });
  });

  it('stalls a row already past the cap without waiting out the interval first', () => {
    // The Phase 0 import case: chased 7 times, chased today. It must not sit for three
    // days pretending it might still send.
    assert.deepEqual(decideDocumentChase(doc(7, 0), NOW), { action: 'stall', attempts: 7 });
  });

  it('measures the first follow-up from the request, not from never', () => {
    const fresh = { status: 'pending', attempts: 0, lastFollowupAt: null, requestedAt: daysAgo(1) };
    assert.deepEqual(decideDocumentChase(fresh, NOW), { action: 'wait', daysToWait: 2 });
    assert.deepEqual(decideDocumentChase({ ...fresh, requestedAt: daysAgo(3) }, NOW),
      { action: 'send', attempt: 1, escalate: false });
  });

  it('does nothing for a document that is finished, whatever the counter says', () => {
    for (const status of ['received', 'stalled', 'cancelled']) {
      assert.equal(decideDocumentChase(doc(1, 30, status), NOW).action, 'none');
    }
  });

  it('refuses to send on a status it does not recognise', () => {
    // A missed follow-up is recoverable; an email nobody can explain is not.
    assert.equal(decideDocumentChase(doc(0, 30, 'chasing'), NOW).action, 'none');
  });
});

describe('the follow-up interval', () => {
  it('counts elapsed days, so a 23:00 chase does not permit another 49 hours later', () => {
    const late = new Date('2026-08-21T23:00:00.000Z');
    const twoCalendarDaysLater = new Date('2026-08-23T08:00:00.000Z');
    assert.equal(wholeDaysBetween(late, twoCalendarDaysLater), 1);
    assert.deepEqual(
      decideDocumentChase(
        { status: 'pending', attempts: 1, lastFollowupAt: late, requestedAt: daysAgo(20) },
        twoCalendarDaysLater,
      ),
      { action: 'wait', daysToWait: 2 },
    );
  });
});

describe('what a Phase 0 row becomes on import', () => {
  it('stalls a pending document at or past the cap', () => {
    assert.equal(stalledOnImport('pending', DOCUMENT_FOLLOWUP_CAP), 'stalled');
    assert.equal(stalledOnImport('pending', 9), 'stalled');
  });

  it('leaves a chase with attempts left alone', () => {
    assert.equal(stalledOnImport('pending', DOCUMENT_FOLLOWUP_CAP - 1), null);
    assert.equal(stalledOnImport('pending', 0), null);
  });

  it('never touches a received document — the counter is history, not a queue', () => {
    assert.equal(stalledOnImport('received', 12), null);
  });
});
