/**
 * The compliance ladder, day by day around a due date of 2026-09-10.
 *
 * Every case here is a date boundary, because that is where this rule fails in a way nobody sees
 * until a client says "you told me it was due tomorrow, and it was due today".
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COMPLIANCE_ESCALATE_AFTER_DAYS_OVERDUE, COMPLIANCE_ESCALATION_STAGE, COMPLIANCE_LADDER,
  decideComplianceEscalation, decideComplianceReminder,
} from '../../src/domain/compliance.ts';

const DUE = '2026-09-10';
const open = { status: 'open', dueDate: DUE };
const none: ReadonlySet<string> = new Set();

/** The stage this item would be sent on `today`, or null. */
const stageOn = (today: string, sent: ReadonlySet<string> = none): string | null => {
  const decision = decideComplianceReminder(open, today, sent);
  return decision.action === 'send' ? decision.stage : null;
};

describe('the compliance ladder', () => {
  it('is ordered by ascending threshold, which pickRung relies on', () => {
    const thresholds = COMPLIANCE_LADDER.map((r) => r.threshold);
    assert.deepEqual(thresholds, [...thresholds].sort((a, b) => a - b));
    assert.equal(new Set(COMPLIANCE_LADDER.map((r) => r.stage)).size, COMPLIANCE_LADDER.length);
  });

  it('keeps Phase 0\'s stage names, which the firm and the drafts both key off', () => {
    assert.deepEqual(COMPLIANCE_LADDER.map((r) => r.stage), [
      'friendly_7d', 'reminder_3d', 'urgent_1d', 'due_today',
      'overdue_d3', 'overdue_d7', 'overdue_d15',
    ]);
  });
});

describe('what goes out, and when', () => {
  it('says nothing more than a week out', () => {
    assert.equal(stageOn('2026-09-02'), null);
    assert.equal(stageOn('2026-06-01'), null);
  });

  it('walks the four pre-due rungs on their exact days', () => {
    assert.equal(stageOn('2026-09-03'), 'friendly_7d');
    assert.equal(stageOn('2026-09-07'), 'reminder_3d');
    assert.equal(stageOn('2026-09-09'), 'urgent_1d');
    assert.equal(stageOn('2026-09-10'), 'due_today');
  });

  it('reports the day count both ways round, as Phase 0 did', () => {
    const early = decideComplianceReminder(open, '2026-09-03', none);
    assert.deepEqual(early, {
      action: 'send', stage: 'friendly_7d', daysOverdue: 0, daysUntilDue: 7,
    });
    const late = decideComplianceReminder(open, '2026-09-13', none);
    assert.deepEqual(late, {
      action: 'send', stage: 'overdue_d3', daysOverdue: 3, daysUntilDue: -3,
    });
  });

  it('catches up a rung the day after it was missed', () => {
    // The host was down on the 7th. Phase 0 matched days_until_due === 3 exactly and the 3-day
    // reminder was simply never sent.
    assert.equal(stageOn('2026-09-08'), 'reminder_3d');
    assert.equal(stageOn('2026-09-11'), 'due_today');
  });

  it('goes quiet once the reached rung has been sent', () => {
    assert.deepEqual(
      decideComplianceReminder(open, '2026-09-08', new Set(['reminder_3d'])),
      { action: 'none', reason: 'already sent reminder_3d' },
    );
  });

  it('walks the three overdue rungs and then stops for good', () => {
    assert.equal(stageOn('2026-09-13'), 'overdue_d3');
    assert.equal(stageOn('2026-09-17'), 'overdue_d7');
    assert.equal(stageOn('2026-09-25'), 'overdue_d15');
    // A filing nobody ever files. Phase 0 emailed the client every single morning, forever.
    const sent = new Set(['overdue_d15']);
    for (const today of ['2026-09-26', '2026-10-31', '2027-09-10']) {
      assert.equal(stageOn(today, sent), null);
    }
  });

  it('sends seven emails over the life of an unfiled return, and not an eighth', () => {
    const sent = new Set<string>();
    const stages: string[] = [];
    // From three weeks before the due date to a year after it.
    for (let day = -21; day <= 365; day++) {
      const today = new Date(Date.UTC(2026, 8, 10) + day * 86_400_000).toISOString().slice(0, 10);
      const decision = decideComplianceReminder(open, today, sent);
      if (decision.action === 'send') {
        stages.push(decision.stage);
        sent.add(decision.stage);
      }
    }
    assert.deepEqual(stages, COMPLIANCE_LADDER.map((r) => r.stage));
  });
});

describe('termination', () => {
  it('says nothing about a filed or waived item, however overdue', () => {
    assert.deepEqual(decideComplianceReminder({ status: 'filed', dueDate: DUE }, '2026-12-01', none),
      { action: 'none', reason: 'already filed' });
    assert.deepEqual(decideComplianceReminder({ status: 'waived', dueDate: DUE }, '2026-12-01', none),
      { action: 'none', reason: 'waived' });
  });

  it('refuses to email on a status it does not recognise', () => {
    const decision = decideComplianceReminder({ status: 'Pending', dueDate: DUE }, DUE, none);
    assert.deepEqual(decision, { action: 'none', reason: 'unknown status "Pending"' });
  });
});

describe('telling the partner', () => {
  it('waits until the filing is more than three days overdue, as Phase 0 did', () => {
    assert.equal(COMPLIANCE_ESCALATE_AFTER_DAYS_OVERDUE, 3);
    assert.equal(decideComplianceEscalation(open, '2026-09-13', none).escalate, false);
    assert.deepEqual(decideComplianceEscalation(open, '2026-09-14', none),
      { escalate: true, daysOverdue: 4 });
  });

  it('escalates on day four even though the ladder has nothing to say that day', () => {
    // This is why the escalation is its own job_runs stage. On the 14th the reached rung is
    // overdue_d3, which went out on the 13th, so a partner notification riding along with the
    // client's reminder would not be sent until the 17th — or never.
    const sent = new Set(['overdue_d3']);
    assert.equal(stageOn('2026-09-14', sent), null);
    assert.equal(decideComplianceEscalation(open, '2026-09-14', sent).escalate, true);
  });

  it('tells the partner once, not every morning', () => {
    const sent = new Set([COMPLIANCE_ESCALATION_STAGE]);
    for (const today of ['2026-09-14', '2026-09-30', '2027-01-01']) {
      assert.deepEqual(decideComplianceEscalation(open, today, sent),
        { escalate: false, reason: 'partner already told' });
    }
  });

  it('does not escalate a filing that has been filed', () => {
    assert.equal(
      decideComplianceEscalation({ status: 'filed', dueDate: DUE }, '2026-12-01', none).escalate,
      false,
    );
  });
});
