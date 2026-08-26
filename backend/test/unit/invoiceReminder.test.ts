/**
 * The invoice ladder, around a due date of 2026-09-10.
 *
 * Phase 0's brackets are preserved as rungs — 1–7 opens at day 1, 8–15 at day 8, `> 15` at day
 * 16 — and the behaviour that is deliberately not preserved is the daily email to a client about
 * money they owe. Of everything in the prototype that is the one most likely to cost the firm the
 * client, so it has the most tests.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  INVOICE_ESCALATE_AFTER_DAYS_OVERDUE, INVOICE_ESCALATION_STAGE, INVOICE_LADDER,
  decideInvoiceEscalation, decideInvoiceReminder,
} from '../../src/domain/invoiceReminder.ts';

const DUE = '2026-09-10';
const unpaid = { status: 'unpaid', dueDate: DUE };
const none: ReadonlySet<string> = new Set();

const stageOn = (today: string, sent: ReadonlySet<string> = none): string | null => {
  const decision = decideInvoiceReminder(unpaid, today, sent);
  return decision.action === 'send' ? decision.stage : null;
};

describe('the invoice ladder', () => {
  it('is ascending and keeps Phase 0\'s stage names', () => {
    const thresholds = INVOICE_LADDER.map((r) => r.threshold);
    assert.deepEqual(thresholds, [...thresholds].sort((a, b) => a - b));
    assert.deepEqual(INVOICE_LADDER.map((r) => r.stage), [
      'upcoming_3d', 'due_today', 'overdue_mild', 'overdue_moderate', 'overdue_severe',
    ]);
  });

  it('opens each bracket on the day Phase 0 opened it', () => {
    assert.equal(stageOn('2026-09-06'), null);
    assert.equal(stageOn('2026-09-07'), 'upcoming_3d');
    assert.equal(stageOn('2026-09-10'), 'due_today');
    assert.equal(stageOn('2026-09-11'), 'overdue_mild');
    assert.equal(stageOn('2026-09-18'), 'overdue_moderate');   // day 8
    assert.equal(stageOn('2026-09-26'), 'overdue_severe');     // day 16, first day past 15
  });

  it('holds a bracket until the next one opens', () => {
    assert.equal(stageOn('2026-09-08'), 'upcoming_3d');        // day -2
    assert.equal(stageOn('2026-09-17'), 'overdue_mild');       // day 7, last of Phase 0's 1–7
    assert.equal(stageOn('2026-09-25'), 'overdue_moderate');   // day 15, last of its 8–15
  });

  it('reports the days overdue that the draft quotes back to the client', () => {
    assert.deepEqual(decideInvoiceReminder(unpaid, '2026-09-26', none),
      { action: 'send', stage: 'overdue_severe', daysOverdue: 16 });
    assert.deepEqual(decideInvoiceReminder(unpaid, '2026-09-07', none),
      { action: 'send', stage: 'upcoming_3d', daysOverdue: 0 });
  });

  it('stops after five emails, however long the invoice goes unpaid', () => {
    const sent = new Set<string>();
    const stages: string[] = [];
    for (let day = -10; day <= 400; day++) {
      const today = new Date(Date.UTC(2026, 8, 10) + day * 86_400_000).toISOString().slice(0, 10);
      const decision = decideInvoiceReminder(unpaid, today, sent);
      if (decision.action === 'send') {
        stages.push(decision.stage);
        sent.add(decision.stage);
      }
    }
    assert.deepEqual(stages, INVOICE_LADDER.map((r) => r.stage));
  });
});

describe('termination', () => {
  it('stops the moment the invoice is paid', () => {
    assert.deepEqual(
      decideInvoiceReminder({ status: 'paid', dueDate: DUE }, '2027-01-01', none),
      { action: 'none', reason: 'paid' },
    );
  });

  it('stops for a written-off invoice too', () => {
    assert.deepEqual(
      decideInvoiceReminder({ status: 'written_off', dueDate: DUE }, '2027-01-01', none),
      { action: 'none', reason: 'written off' },
    );
  });

  it('refuses to email on Phase 0\'s derived status, which is not a status here', () => {
    // The sheet wrote status = 'Overdue'. If one ever arrives through an import, nothing is sent.
    assert.deepEqual(decideInvoiceReminder({ status: 'Overdue', dueDate: DUE }, DUE, none),
      { action: 'none', reason: 'unknown status "Overdue"' });
  });
});

describe('telling the partner and flagging the invoice', () => {
  it('waits for more than fifteen days overdue, strictly, as Phase 0 did', () => {
    assert.equal(INVOICE_ESCALATE_AFTER_DAYS_OVERDUE, 15);
    assert.equal(decideInvoiceEscalation(unpaid, '2026-09-25', none).escalate, false);
    assert.deepEqual(decideInvoiceEscalation(unpaid, '2026-09-26', none),
      { escalate: true, daysOverdue: 16 });
  });

  it('escalates once, not every morning after that', () => {
    const sent = new Set([INVOICE_ESCALATION_STAGE]);
    for (const today of ['2026-09-26', '2026-11-01', '2027-06-01']) {
      assert.deepEqual(decideInvoiceEscalation(unpaid, today, sent),
        { escalate: false, reason: 'partner already told' });
    }
  });

  it('escalates even when the client reminder has already gone out today', () => {
    // The severe rung and the escalation threshold coincide on day 16 by construction. They are
    // still separate claims, so the partner is told even if the client's mail was rate-limited.
    const sent = new Set(['overdue_severe']);
    assert.equal(stageOn('2026-09-26', sent), null);
    assert.equal(decideInvoiceEscalation(unpaid, '2026-09-26', sent).escalate, true);
  });

  it('never escalates a paid invoice', () => {
    assert.deepEqual(
      decideInvoiceEscalation({ status: 'paid', dueDate: DUE }, '2027-01-01', none),
      { escalate: false, reason: 'status paid' },
    );
  });
});
