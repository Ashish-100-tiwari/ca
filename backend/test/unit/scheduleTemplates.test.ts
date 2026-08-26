/**
 * What the scheduled mail says.
 *
 * These are the words a client reads, so the tests are about the things that would embarrass the
 * firm: a subject line that makes this month's GST reminder look like a duplicate of last
 * month's, a subject that changes between attempts and breaks the thread, an overdue notice that
 * forgets to mention the interest, a lead follow-up that quotes a price.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  complianceReminderDraft, documentFollowupDraft, invoiceReminderDraft, leadFollowupDraft,
  partnerComplianceOverdueDraft, partnerDocumentEscalationDraft, partnerDocumentStalledDraft,
  partnerInvoiceEscalationDraft,
} from '../../src/schedule/templates.ts';

const FIRM = 'Rao & Associates';

const compliance = (stage: string, daysOverdue = 0) => complianceReminderDraft({
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  filingType: 'GSTR-3B',
  period: 'Aug 2026',
  dueDate: '2026-09-20',
  stage,
  daysOverdue,
});

const document = (attempt: number) => documentFollowupDraft({
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  documentName: 'Purchase register',
  complianceType: 'GSTR-3B for Aug 2026',
  attempt,
});

const invoice = (stage: string, daysOverdue = 0) => invoiceReminderDraft({
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  invoiceRef: 'INV-2026-041',
  amount: '11800.00',
  currency: 'INR',
  dueDate: '2026-09-10',
  stage,
  daysOverdue,
});

describe('every client draft', () => {
  const all = [
    compliance('friendly_7d'), compliance('overdue_d7', 7),
    document(1), document(4),
    leadFollowupDraft({ firmName: FIRM, leadName: 'Anita', requirement: 'GST registration', attempt: 1 }),
    invoice('due_today'), invoice('overdue_severe', 20),
  ];

  it('greets the recipient and signs off for the firm', () => {
    for (const draft of all) {
      assert.match(draft.body, /^Dear /);
      assert.equal(draft.body.endsWith(`Thank you,\nTeam ${FIRM}`), true, draft.body);
    }
  });

  it('has a non-empty single-line subject', () => {
    for (const draft of all) {
      assert.ok(draft.subject.length > 0);
      assert.doesNotMatch(draft.subject, /[\r\n]/);
    }
  });

  it('is deterministic — the same row always produces the same email', () => {
    // Nothing here reads the clock or a locale, which is what lets a firm review the wording once
    // and trust it, and what lets Phase 4 substitute only the body.
    assert.deepEqual(compliance('overdue_d3', 3), compliance('overdue_d3', 3));
  });
});

describe('the compliance reminder', () => {
  it('names the period in the subject as well as the due date', () => {
    // A monthly filer gets one of these every month. "GSTR-3B due 2026-09-20" alone reads as a
    // duplicate of last month's in a crowded inbox.
    assert.equal(compliance('friendly_7d').subject, 'GSTR-3B Aug 2026 due 2026-09-20 — reminder');
  });

  it('escalates its wording through the pre-due stages without threatening anyone', () => {
    assert.match(compliance('friendly_7d').body, /gentle heads-up/);
    assert.match(compliance('reminder_3d').body, /three days from now/);
    assert.match(compliance('urgent_1d').body, /due tomorrow/);
    assert.match(compliance('due_today').body, /due today/);
    for (const stage of ['friendly_7d', 'reminder_3d', 'urgent_1d', 'due_today']) {
      assert.doesNotMatch(compliance(stage).body, /interest|late fee/);
    }
  });

  it('mentions interest and the late fee once the date has passed, and counts the days', () => {
    const body = compliance('overdue_d3', 3).body;
    assert.match(body, /3 days overdue/);
    assert.match(body, /interest and a late fee/);
    assert.match(compliance('overdue_d3', 1).body, /1 day overdue/);   // not "1 days"
  });
});

describe('the document follow-up', () => {
  it('keeps one subject across all four attempts, so they stay one thread', () => {
    // enqueue() turns the second and later ones into "Re: ..." against the first. A subject that
    // varied per attempt would give the client four unrelated emails instead of a conversation.
    const subjects = new Set([1, 2, 3, 4].map((n) => document(n).subject));
    assert.equal(subjects.size, 1);
    assert.equal(document(1).subject, 'Reminder: Purchase register needed');
  });

  it('acknowledges the earlier reminders instead of repeating itself', () => {
    assert.match(document(1).body, /still waiting for Purchase register/);
    assert.match(document(2).body, /wrote to you earlier/);
    assert.match(document(3).body, /after 2 reminders/);
    assert.match(document(3).body, /holding up the filing/);
  });

  it('offers help by the third attempt rather than only pressing harder', () => {
    assert.match(document(3).body, /difficulty we can help with/);
    assert.match(document(4).body, /difficulty we can help with/);
  });

  it('says what the document is for, which is what usually gets it sent', () => {
    assert.match(document(1).body, /GSTR-3B for Aug 2026/);
  });
});

describe('the lead follow-up', () => {
  it('works without a name, because half of them arrive without one', () => {
    const draft = leadFollowupDraft({
      firmName: FIRM, leadName: null, requirement: null, attempt: 1,
    });
    assert.match(draft.body, /^Dear Sir\/Madam,/);
    assert.match(draft.body, /the services you asked about/);
  });

  it('quotes no price and asks a question rather than pushing', () => {
    for (const attempt of [1, 2, 3, 4]) {
      const body = leadFollowupDraft({
        firmName: FIRM, leadName: 'Anita', requirement: 'GST registration', attempt,
      }).body;
      assert.doesNotMatch(body, /₹|INR|\$|\bfees?\b|\bquote\b|\bprice\b/i);
      assert.match(body, /Would a short call this week suit you\?/);
    }
  });

  it('does not pretend the second follow-up is the first', () => {
    const first = leadFollowupDraft({
      firmName: FIRM, leadName: 'Anita', requirement: 'GST registration', attempt: 1,
    });
    const later = leadFollowupDraft({
      firmName: FIRM, leadName: 'Anita', requirement: 'GST registration', attempt: 3,
    });
    assert.match(first.body, /You had enquired with us/);
    assert.match(later.body, /Following up on your enquiry/);
    assert.equal(first.subject, later.subject);
  });
});

describe('the invoice reminder', () => {
  it('quotes the amount exactly as the column holds it', () => {
    // numeric(14,2) arrives as a decimal string. Anything that turned it into a float here would
    // eventually email a client "INR 11799.999999999998".
    assert.match(invoice('due_today').body, /INR 11800\.00/);
    assert.equal(invoice('due_today').subject, 'Payment reminder — Invoice INV-2026-041');
  });

  it('keeps one subject for the whole ladder, so the reminders form one thread', () => {
    const subjects = new Set(
      ['upcoming_3d', 'due_today', 'overdue_mild', 'overdue_moderate', 'overdue_severe']
        .map((stage) => invoice(stage, 20).subject),
    );
    assert.equal(subjects.size, 1);
  });

  it('stays polite at every stage, including the last', () => {
    assert.match(invoice('upcoming_3d').body, /friendly note/);
    assert.match(invoice('overdue_severe', 20).body, /may follow up by phone/);
    for (const stage of ['upcoming_3d', 'due_today', 'overdue_mild', 'overdue_severe']) {
      assert.doesNotMatch(invoice(stage, 20).body, /legal|immediately|failure to pay/i);
    }
  });

  it('capitalises the sentence it starts with the invoice reference', () => {
    assert.match(invoice('due_today').body, /\nInvoice INV-2026-041 for INR 11800\.00 is due today\./);
  });
});

describe('the partner escalations', () => {
  it('name the client in the subject, because that is all a phone shows', () => {
    assert.match(partnerComplianceOverdueDraft({
      clientName: 'Sunrise Traders', filingType: 'GSTR-3B', period: 'Aug 2026',
      dueDate: '2026-09-20', daysOverdue: 4,
    }).subject, /^Compliance overdue: Sunrise Traders/);

    assert.match(partnerInvoiceEscalationDraft({
      clientName: 'Sunrise Traders', invoiceRef: 'INV-2026-041', amount: '11800.00',
      currency: 'INR', daysOverdue: 16,
    }).subject, /^Invoice severely overdue: Sunrise Traders/);
  });

  it('say what the automation has already done, so nobody re-sends a fourth reminder', () => {
    assert.match(partnerComplianceOverdueDraft({
      clientName: 'Sunrise Traders', filingType: 'GSTR-3B', period: 'Aug 2026',
      dueDate: '2026-09-20', daysOverdue: 4,
    }).body, /Reminders have been sent/);

    assert.match(partnerDocumentEscalationDraft({
      clientName: 'Sunrise Traders', documentName: 'Purchase register',
      complianceType: 'GSTR-3B', attempt: 3,
    }).body, /Follow-ups sent: 3/);
  });

  it('are explicit that a stalled chase has stopped for good', () => {
    const draft = partnerDocumentStalledDraft({
      clientName: 'Sunrise Traders', documentName: 'Purchase register',
      complianceType: 'GSTR-3B', attempts: 4,
    });
    assert.match(draft.subject, /^Document chase stopped/);
    assert.match(draft.body, /Nothing further will be emailed about it/);
    assert.match(draft.body, /needs a phone call/);
  });

  it('carry the day count the partner will act on', () => {
    assert.match(partnerInvoiceEscalationDraft({
      clientName: 'Sunrise Traders', invoiceRef: 'INV-2026-041', amount: '11800.00',
      currency: 'INR', daysOverdue: 16,
    }).body, /Days overdue: 16/);
  });

  it('are not signed off as the client-facing mail is — the partner is not a client', () => {
    const draft = partnerComplianceOverdueDraft({
      clientName: 'Sunrise Traders', filingType: 'GSTR-3B', period: 'Aug 2026',
      dueDate: '2026-09-20', daysOverdue: 4,
    });
    assert.doesNotMatch(draft.body, /Thank you,/);
    assert.doesNotMatch(draft.body, /^Dear /);
  });
});
