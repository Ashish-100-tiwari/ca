/**
 * The bridge between a queued row and a model call, and the two things it must never get wrong.
 *
 * `draft_input` is jsonb, which means by the time the drafting pass reads it back it is untrusted:
 * written by an older build of the scheduler, or by a migration, or by somebody's hand during an
 * incident. So the first half of this file is about rows that should not be drafted at all — a
 * missing field, a number where a decimal string belongs, a kind nobody has heard of. Every one of
 * them has to come back as a `reason`, because the alternative is a throw inside a per-message loop
 * and a pass that stops halfway through a tenant's queue.
 *
 * The second half is the money policy, which is the only real judgement in kinds.ts. A fee quoted
 * by a model to a prospect is a number the firm then has to honour or retract, so the three lead
 * kinds forbid money outright — and this file is where that would quietly stop being true, because
 * `money: 'checked'` on a lead kind is a one-word edit that no other test would notice.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { prepare, isMessageKind } from '../../src/ai/kinds.ts';
import type { Prepared } from '../../src/ai/kinds.ts';
import { MESSAGE_KINDS } from '../../src/schedule/templates.ts';

const FIRM = 'Rao & Associates';
const CLIENT_ID = '3f2a6c1e-8b4d-4f7a-9c2e-1d5b7a9e4c30';

const compliance = {
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  filingType: 'GSTR-3B',
  period: 'Aug 2026',
  dueDate: '2026-09-20',
  stage: 'reminder_3d',
  daysOverdue: 0,
};

const invoice = {
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  invoiceRef: 'INV-2026-041',
  amount: '11800.00',
  currency: 'INR',
  dueDate: '2026-09-10',
  stage: 'overdue_mild',
  daysOverdue: 4,
};

const enquiry = { firmName: FIRM, leadName: 'Anita', enquiry: 'I need GST registration.' };

const support = {
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  clientId: CLIENT_ID,
  subject: 'Query on last quarter',
  question: 'Has my GSTR-3B for August been filed?',
};

/** The prepared job, or a failed assertion naming the reason it was refused. */
const ok = (kind: string, input: unknown): Prepared => {
  const result = prepare(kind, input);
  if (!result.ok) assert.fail(`${kind} was refused: ${result.reason}`);
  return result.prepared;
};

const refused = (kind: string, input: unknown): string => {
  const result = prepare(kind, input);
  if (result.ok) assert.fail(`${kind} was accepted when it should not have been`);
  return result.reason;
};

describe('prepare knows every kind, and only the kinds', () => {
  it('accepts nothing outside MESSAGE_KINDS', () => {
    assert.equal(isMessageKind('compliance_reminder'), true);
    assert.equal(isMessageKind('invoice_reminder_v2'), false);
    assert.equal(isMessageKind(''), false);
    assert.match(refused('sales_pitch', {}), /unknown draft_kind: sales_pitch/);
  });

  it('has an answer for all nine message kinds, so none silently stops being drafted', () => {
    // MESSAGE_KINDS holds ten entries; lead_classification is the one that is not a message.
    const inputs: Record<string, unknown> = {
      compliance_reminder: compliance,
      document_request: {
        firmName: FIRM, clientName: 'Sunrise Traders', documentName: 'Purchase register',
        complianceType: 'GSTR-3B', dueDate: '2026-09-20',
      },
      document_followup: {
        firmName: FIRM, clientName: 'Sunrise Traders', documentName: 'Purchase register',
        complianceType: 'GSTR-3B', attempt: 2,
      },
      invoice_reminder: invoice,
      payment_thankyou: {
        firmName: FIRM, clientName: 'Sunrise Traders', invoiceRef: 'INV-2026-041',
        amount: '11800.00', currency: 'INR',
      },
      lead_opener: enquiry,
      lead_reply: enquiry,
      lead_followup: {
        firmName: FIRM, leadName: 'Anita', requirement: 'GST Registration', attempt: 1,
      },
      support_reply: support,
    };

    for (const kind of MESSAGE_KINDS) {
      if (kind === 'lead_classification') continue;
      const input = inputs[kind];
      assert.notEqual(input, undefined, `${kind} has no test input — a new kind was added`);
      const p = ok(kind, input);
      assert.equal(p.kind, kind);
      assert.equal(p.firmName, FIRM);
      assert.match(p.greeting, /^Dear .+,$/);
      assert.notEqual(p.template.body, '');
      assert.notEqual(p.template.subject, '');
    }
  });

  it('refuses lead_classification, which is real, versioned, and not a message', () => {
    assert.match(refused('lead_classification', { enquiry: 'anything' }),
      /lead_classification is not a message/);
  });
});

describe('prepare parses draft_input rather than trusting it', () => {
  it('names the missing field, because the reason is read by a person', () => {
    const withoutPeriod: Record<string, unknown> = { ...compliance };
    delete withoutPeriod.period;
    const reason = refused('compliance_reminder', withoutPeriod);
    assert.match(reason, /invalid draft_input for compliance_reminder/);
    assert.match(reason, /period/);
  });

  it('refuses an amount that arrived as a number, not the decimal string', () => {
    // numeric(14,2) comes back from pg as a string and must stay one all the way to the client:
    // 11800.00 as a JS number is 11800, and "INR 11800" is not what the invoice says.
    assert.match(refused('invoice_reminder', { ...invoice, amount: 11800 }), /amount/);
  });

  it('refuses a fractional or negative attempt count', () => {
    const base = {
      firmName: FIRM, clientName: 'Sunrise Traders', documentName: 'Purchase register',
      complianceType: 'GSTR-3B',
    };
    assert.match(refused('document_followup', { ...base, attempt: 1.5 }), /attempt/);
    assert.match(refused('document_followup', { ...base, attempt: -1 }), /attempt/);
  });

  it('refuses an empty string where a fact is required, since a fact that is "" is not one', () => {
    assert.match(refused('compliance_reminder', { ...compliance, clientName: '' }), /clientName/);
    assert.match(refused('lead_opener', { ...enquiry, enquiry: '' }), /enquiry/);
  });

  it('refuses a clientId that is not a uuid, which is what the grounding query is about to use',
    () => {
      assert.match(refused('support_reply', { ...support, clientId: 'client-41' }), /clientId/);
    });

  it('takes null where null means something and refuses it where it does not', () => {
    // A document with no filing due date is ordinary; the prompt drops the fact. A lead with no
    // name is ordinary too, and gets "Dear Sir/Madam". A compliance reminder with no due date is
    // not a reminder.
    const noDueDate = {
      firmName: FIRM, clientName: 'Sunrise Traders', documentName: 'Bank statements',
      complianceType: 'ITR', dueDate: null,
    };
    assert.equal(ok('document_request', noDueDate).greeting, 'Dear Sunrise Traders,');
    assert.equal(ok('lead_opener', { ...enquiry, leadName: null }).greeting, 'Dear Sir/Madam,');
    assert.match(refused('compliance_reminder', { ...compliance, dueDate: null }), /dueDate/);
  });

  it('refuses the shapes jsonb can actually hold besides an object', () => {
    for (const input of [null, 'compliance', 42, [compliance]]) {
      assert.match(refused('compliance_reminder', input), /invalid draft_input/);
    }
  });
});

describe('prepare and money', () => {
  it('forbids money on all three lead kinds — a model may not quote a fee to a prospect', () => {
    for (const kind of ['lead_opener', 'lead_reply']) {
      assert.equal(ok(kind, enquiry).money, 'forbidden', kind);
    }
    const followup = { firmName: FIRM, leadName: null, requirement: null, attempt: 0 };
    assert.equal(ok('lead_followup', followup).money, 'forbidden');
  });

  it('checks money on every kind written to an existing client', () => {
    assert.equal(ok('invoice_reminder', invoice).money, 'checked');
    assert.equal(ok('compliance_reminder', compliance).money, 'checked');
    assert.equal(ok('support_reply', support).money, 'checked');
  });
});

describe('prepare and the prompt plan', () => {
  it('hands back a built prompt whose facts are the string the guards will check', () => {
    const { prompt } = ok('invoice_reminder', invoice);
    if (prompt.state !== 'ready') assert.fail(`invoice_reminder is ${prompt.state}`);
    assert.match(prompt.build.facts, /- Invoice: INV-2026-041/);
    assert.match(prompt.build.facts, /- Amount: INR 11800\.00/);
    assert.equal(prompt.build.messages.length, 2);
  });

  it('leaves the support reply unbuilt, because its facts are still in Postgres', () => {
    const { prompt } = ok('support_reply', support);
    if (prompt.state !== 'needs_context') assert.fail('support_reply built a prompt with no file');
    assert.equal(prompt.clientId, CLIENT_ID);
    assert.equal(prompt.question, support.question);
  });

  it('carries the template through, which is what --compare puts side by side', () => {
    const p = ok('compliance_reminder', compliance);
    assert.match(p.template.body, /GSTR-3B/);
    assert.match(p.template.body, /2026-09-20/);
    assert.equal(p.template.body.startsWith(p.greeting), true);
  });
});
