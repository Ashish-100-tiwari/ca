/**
 * The lead follow-up rule and the state it leaves behind.
 *
 * The plan asks for one termination rule here — "leads auto-close at 4 attempts" — and both
 * halves of it are tested: the decision that stops sending, and the row update that stops the
 * scan from ever looking at the lead again.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DOCUMENT_FOLLOWUP_CAP, DOCUMENT_FOLLOWUP_INTERVAL_DAYS,
} from '../../src/domain/documentChase.ts';
import {
  LEAD_CLOSED_STATUSES, LEAD_FOLLOWUP_CAP, LEAD_FOLLOWUP_INTERVAL_DAYS,
  decideLeadFollowup, nextLeadState,
} from '../../src/domain/leadFollowup.ts';

const TODAY = '2026-08-24';

const lead = (attempts: number, followupDate: string | null, status = 'new') => ({
  status, followupDate, attempts,
});

describe('the lead numbers', () => {
  it('are the same numbers as the document chase, deliberately', () => {
    // A firm told "we try four times, three days apart" should not find that leads are different.
    assert.equal(LEAD_FOLLOWUP_CAP, DOCUMENT_FOLLOWUP_CAP);
    assert.equal(LEAD_FOLLOWUP_INTERVAL_DAYS, DOCUMENT_FOLLOWUP_INTERVAL_DAYS);
    assert.equal(LEAD_FOLLOWUP_CAP, 4);
  });

  it('treats every non-open status as closed', () => {
    assert.deepEqual([...LEAD_CLOSED_STATUSES].sort(),
      ['cold_closed', 'converted', 'lost']);
  });
});

describe('deciding a follow-up', () => {
  it('sends when the follow-up date has arrived', () => {
    assert.deepEqual(decideLeadFollowup(lead(0, TODAY), TODAY),
      { action: 'send', attempt: 1, closesAfter: false });
  });

  it('sends when the date is in the past, so a missed day is caught up', () => {
    assert.deepEqual(decideLeadFollowup(lead(1, '2026-08-20'), TODAY),
      { action: 'send', attempt: 2, closesAfter: false });
  });

  it('waits when the date is still ahead, and says until when', () => {
    assert.deepEqual(decideLeadFollowup(lead(1, '2026-08-25'), TODAY),
      { action: 'wait', until: '2026-08-25' });
  });

  it('leaves an unclassified enquiry alone rather than emailing it', () => {
    // No follow-up date is "nobody has decided to chase this yet", most often a website enquiry
    // that arrived minutes ago.
    assert.deepEqual(decideLeadFollowup(lead(0, null), TODAY),
      { action: 'none', reason: 'no follow-up date set' });
  });

  it('sends the fourth attempt and flags that it is the last', () => {
    assert.deepEqual(decideLeadFollowup(lead(3, TODAY), TODAY),
      { action: 'send', attempt: 4, closesAfter: true });
  });

  it('closes at the cap instead of sending a fifth', () => {
    assert.deepEqual(decideLeadFollowup(lead(4, TODAY), TODAY),
      { action: 'close', attempts: 4 });
  });

  it('closes a row already past the cap without waiting for its date first', () => {
    // The Phase 0 import case: chased seven times, next date a week out. It must close now, not
    // sit until the 31st and then refuse.
    assert.deepEqual(decideLeadFollowup(lead(7, '2026-08-31'), TODAY),
      { action: 'close', attempts: 7 });
    assert.deepEqual(decideLeadFollowup(lead(7, null), TODAY),
      { action: 'close', attempts: 7 });
  });

  it('says nothing about a lead that is already finished', () => {
    for (const status of LEAD_CLOSED_STATUSES) {
      assert.deepEqual(decideLeadFollowup(lead(1, TODAY, status), TODAY),
        { action: 'none', reason: `already ${status}` });
    }
  });
});

describe('the row after a follow-up', () => {
  it('counts the attempt and moves the date three days out', () => {
    assert.deepEqual(nextLeadState(lead(0, TODAY), TODAY),
      { attempts: 1, status: 'new', followupDate: '2026-08-27' });
    assert.deepEqual(nextLeadState(lead(1, TODAY, 'qualifying'), TODAY),
      { attempts: 2, status: 'qualifying', followupDate: '2026-08-27' });
  });

  it('closes the lead behind the fourth follow-up and clears the date', () => {
    // The date is a real NULL, not an empty string — that is what takes the row out of the
    // partial index the scan uses, so it is never considered again.
    assert.deepEqual(nextLeadState(lead(3, TODAY), TODAY),
      { attempts: 4, status: 'cold_closed', followupDate: null });
  });

  it('never schedules a fifth follow-up, whatever the starting count', () => {
    for (const attempts of [3, 4, 9]) {
      assert.equal(nextLeadState(lead(attempts, TODAY), TODAY).followupDate, null);
    }
  });

  it('crosses a month end when moving the date', () => {
    assert.equal(nextLeadState(lead(0, '2026-08-30'), '2026-08-30').followupDate, '2026-09-02');
  });
});

describe('the whole life of a lead that never replies', () => {
  it('is four emails and then silence', () => {
    let state = lead(0, TODAY);
    const sent: number[] = [];
    let today = TODAY;

    for (let day = 0; day < 60; day++) {
      const decision = decideLeadFollowup(state, today);
      if (decision.action === 'send') {
        sent.push(decision.attempt);
        const next = nextLeadState(state, today);
        state = { status: next.status, followupDate: next.followupDate, attempts: next.attempts };
      }
      today = new Date(Date.UTC(2026, 7, 24) + (day + 1) * 86_400_000).toISOString().slice(0, 10);
    }

    assert.deepEqual(sent, [1, 2, 3, 4]);
    assert.equal(state.status, 'cold_closed');
    assert.equal(state.followupDate, null);
  });
});
