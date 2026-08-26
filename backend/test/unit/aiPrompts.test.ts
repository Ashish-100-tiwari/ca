/**
 * The prompts, and the one property the guards depend on.
 *
 * guards.ts decides whether a completion invented a due date by looking for that date in
 * `PromptBuild.facts`. That check is only sound if `facts` is the same string the model was shown —
 * not a reconstruction of it, not a second list built from the same row. So the central test here
 * is the boring one: every fact in the block appears in the message sent, and every date and amount
 * the row carries is in the block. Two lists would eventually disagree, and the failure would be a
 * guard permitting an invented date because its own copy of the facts happened to contain one.
 *
 * The rest is what a prompt must not contain. A due date reformatted into prose is a message the
 * date guard rejects for no reason; a `null` rendered as "Due date: null" is a sentence a model
 * will cheerfully write to a client; and a clock reading anywhere in this file would make
 * `--compare` a different answer every time a partner ran it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  complianceReminderPrompt, documentFollowupPrompt, documentRequestPrompt, invoiceReminderPrompt,
  leadFollowupPrompt, leadOpenerPrompt, leadReplyPrompt, paymentThankYouPrompt,
  leadClassificationPrompt, supportReplyPrompt,
} from '../../src/ai/prompts.ts';
import type { PromptBuild } from '../../src/ai/prompts.ts';
import { checkBody } from '../../src/ai/guards.ts';

const FIRM = 'Rao & Associates';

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
  stage: 'overdue_moderate',
  daysOverdue: 11,
};

const documentRequest = {
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  documentName: 'Purchase register',
  complianceType: 'GSTR-3B',
  dueDate: '2026-09-20' as string | null,
};

const documentFollowup = {
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  documentName: 'Purchase register',
  complianceType: 'GSTR-3B',
  attempt: 3,
};

const thankYou = {
  firmName: FIRM,
  clientName: 'Sunrise Traders',
  invoiceRef: 'INV-2026-041',
  amount: '11800.00',
  currency: 'INR',
};

const enquiry = {
  firmName: FIRM,
  leadName: 'Anita' as string | null,
  enquiry: 'I need GST registration for my shop in Pune.',
};

const leadFollowup = {
  firmName: FIRM,
  leadName: 'Anita' as string | null,
  requirement: 'GST Registration' as string | null,
  attempt: 2,
};

const ALL: [string, PromptBuild][] = [
  ['compliance_reminder', complianceReminderPrompt(compliance)],
  ['document_request', documentRequestPrompt(documentRequest)],
  ['document_followup', documentFollowupPrompt(documentFollowup)],
  ['invoice_reminder', invoiceReminderPrompt(invoice)],
  ['payment_thankyou', paymentThankYouPrompt(thankYou)],
  ['lead_opener', leadOpenerPrompt(enquiry)],
  ['lead_reply', leadReplyPrompt(enquiry)],
  ['lead_followup', leadFollowupPrompt(leadFollowup)],
];

describe('every prompt has the same shape', () => {
  for (const [kind, build] of ALL) {
    it(`${kind}: a system message of rules and one user message of facts plus instruction`, () => {
      assert.equal(build.messages.length, 2);
      const [system, user] = build.messages;
      assert.equal(system!.role, 'system');
      assert.equal(user!.role, 'user');
      assert.match(system!.content, /Rules, all of them absolute:/);
      assert.match(system!.content, new RegExp(`You write client email for ${FIRM}`));
      assert.match(system!.content, /Write ONLY the body paragraphs/);
      assert.match(system!.content, /No greeting and no sign-off/);
      assert.match(system!.content, /Write dates and amounts exactly as they are given/);
      assert.equal(user!.content.startsWith(`Facts:\n${build.facts}\n\n`), true);
    });
  }
});

describe('the facts block is the same string the guards read', () => {
  for (const [kind, build] of ALL) {
    it(`${kind}: every fact in the block was sent to the model verbatim`, () => {
      // The guards' whole soundness argument in one assertion: the allowed set is read out of
      // `facts`, so `facts` must be a substring of what the model saw.
      assert.equal(build.messages[1]!.content.includes(build.facts), true);
      assert.notEqual(build.facts.trim(), '');
      for (const line of build.facts.split('\n')) {
        assert.match(line, /^- [^:]+: .+$/, `${kind} has a malformed fact line: ${line}`);
      }
    });
  }

  it('carries the due date in the exact format the row holds it in', () => {
    // Not '20 September 2026'. The instruction tells the model to copy the format, and the guard
    // accepts any reading of a date it can find here — but a fact block that reformatted the date
    // would make the template and the AI body disagree about what the client was told.
    assert.match(complianceReminderPrompt(compliance).facts, /^- Due date: 2026-09-20$/m);
    assert.match(invoiceReminderPrompt(invoice).facts, /^- Due date: 2026-09-10$/m);
  });

  it('carries the amount as the decimal string, with the currency, exactly once', () => {
    const facts = invoiceReminderPrompt(invoice).facts;
    assert.match(facts, /^- Amount: INR 11800\.00$/m);
    assert.equal(facts.match(/11800\.00/g)?.length, 1);
  });

  it('lets a body quote the amount and the date it was given, and nothing near them', () => {
    // The pairing that matters, asserted end to end rather than by inspection: a body built only
    // from this fact block passes, and the same body with one digit changed does not.
    const facts = { text: invoiceReminderPrompt(invoice).facts, money: 'checked' as const };
    const good = 'Invoice INV-2026-041 for INR 11800.00 was due on 2026-09-10 and is now '
      + '11 days overdue. We would be grateful if you could arrange payment.';
    assert.equal(checkBody(good, facts), null);
    assert.match(checkBody(good.replace('11800.00', '11900.00'), facts) ?? '', /amount/);
    assert.match(checkBody(good.replace('2026-09-10', '2026-09-11'), facts) ?? '', /date/);
  });
});

describe('a fact that is not there is not sent', () => {
  it('drops a null due date rather than writing "Filing due date: null"', () => {
    const facts = documentRequestPrompt({ ...documentRequest, dueDate: null }).facts;
    assert.equal(facts.includes('null'), false);
    assert.equal(facts.includes('Filing due date'), false);
    assert.match(facts, /- Document required: Purchase register/);
  });

  it('drops a lead\'s missing name and requirement, leaving a prompt that still works', () => {
    const facts = leadFollowupPrompt({ ...leadFollowup, leadName: null, requirement: null }).facts;
    assert.equal(facts.includes('null'), false);
    assert.equal(facts, '- Follow-up attempt: 2');
  });

  it('drops a zero day count, because "Days overdue: 0" reads as overdue', () => {
    assert.equal(complianceReminderPrompt(compliance).facts.includes('Days overdue'), false);
    assert.match(invoiceReminderPrompt(invoice).facts, /- Days overdue: 11/);
  });
});

describe('the tone ladders, which are the prototype\'s own', () => {
  it('escalates a compliance reminder by stage, not by re-describing the same one', () => {
    const at = (stage: string) => complianceReminderPrompt({ ...compliance, stage })
      .messages[1]!.content;
    assert.match(at('friendly_7d'), /gentle heads-up/);
    assert.match(at('due_today'), /due today/);
    assert.match(at('overdue_d15'), /overdue/);
    assert.notEqual(at('friendly_7d'), at('urgent_1d'));
  });

  it('falls back to a real tone for a stage nobody taught it, rather than "undefined"', () => {
    const instruction = complianceReminderPrompt({ ...compliance, stage: 'invented_stage' })
      .messages[1]!.content;
    assert.equal(instruction.includes('undefined'), false);
    assert.match(instruction, /overdue/);
  });

  it('acknowledges the earlier letters on a third document follow-up', () => {
    const third = documentFollowupPrompt(documentFollowup).messages[1]!.content;
    assert.match(third, /third or a later follow-up/);
    assert.match(third, /Do not pretend this is the first time/);
    const first = documentFollowupPrompt({ ...documentFollowup, attempt: 1 }).messages[1]!.content;
    assert.match(first, /first follow-up: gentle/);
  });
});

describe('what a lead may never be told', () => {
  for (const [kind, build] of ALL.filter(([k]) => k.startsWith('lead_'))) {
    it(`${kind}: forbids pricing in the instruction as well as in the guard`, () => {
      assert.match(build.messages[1]!.content, /(?:price|pricing|fee)/i);
      assert.equal(build.facts.includes('Amount'), false);
    });
  }

  it('asks for exactly one clarifying question, which is Phase 0\'s wording', () => {
    assert.match(leadOpenerPrompt(enquiry).messages[1]!.content, /ONE clarifying question/);
    assert.match(leadReplyPrompt(enquiry).messages[1]!.content, /ONE clarifying question/);
  });

  it('refuses to answer the tax question itself on an email enquiry', () => {
    assert.match(leadReplyPrompt(enquiry).messages[1]!.content, /Do not answer the tax question/);
  });

  it('allows a Hinglish reply on the website form only, where the prototype allowed it', () => {
    assert.match(leadOpenerPrompt(enquiry).messages[1]!.content, /Hindi-English mix/);
    assert.equal(leadReplyPrompt(enquiry).messages[1]!.content.includes('Hindi-English'), false);
  });

  it('passes the visitor\'s own words through as a fact, since that is what is being answered',
    () => {
      assert.match(leadOpenerPrompt(enquiry).facts, /- What they wrote: I need GST registration/);
    });
});

describe('supportReplyPrompt', () => {
  const grounded = 'Client: Sunrise Traders\nOpen filings:\n- GSTR-3B Aug 2026, due 2026-09-20';
  const history = [
    { role: 'user' as const, content: 'Is my August return filed?' },
    { role: 'assistant' as const, content: 'We are checking.' },
  ];

  it('uses the grounded summary as both the system message and the fact block', () => {
    const build = supportReplyPrompt(grounded, history, 'Any update?');
    assert.equal(build.facts, grounded);
    assert.equal(build.messages[0]!.content, grounded);
    // Same string, not a copy assembled twice: the date guard's allowed set is this client's file.
    assert.equal(build.facts, build.messages[0]!.content);
  });

  it('puts the history between the summary and the question, in order', () => {
    const build = supportReplyPrompt(grounded, history, 'Any update?');
    assert.deepEqual(build.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
    assert.equal(build.messages.at(-1)!.content, 'Any update?');
  });

  it('works with no history at all, which is every first message', () => {
    const build = supportReplyPrompt(grounded, [], 'Any update?');
    assert.equal(build.messages.length, 2);
  });
});

describe('leadClassificationPrompt', () => {
  it('asks for strict JSON and offers the vocabulary as examples, not as an enum', () => {
    const messages = leadClassificationPrompt('I need GST registration.');
    assert.equal(messages.length, 2);
    assert.match(messages[0]!.content, /Output STRICT JSON only/);
    assert.match(messages[0]!.content, /"requirement"/);
    assert.match(messages[0]!.content, /"urgency"/);
    assert.match(messages[0]!.content, /High\/Medium\/Low\/Unclear/);
    assert.match(messages[1]!.content, /^Classify this enquiry:\n\nI need GST registration\.$/);
  });

  it('is not a PromptBuild, because this completion is never anybody\'s email', () => {
    const messages = leadClassificationPrompt('anything');
    assert.equal(Array.isArray(messages), true);
    assert.equal('facts' in (messages as unknown as Record<string, unknown>), false);
  });
});

describe('a prompt is the same string every time', () => {
  it('reads no clock and no database, so --compare shows a partner a stable answer', () => {
    // Built twice from the same row. Anything time-dependent in here — a "as at today" line, a
    // recomputed day count — would make two runs of --compare differ for no reason a partner
    // reviewing the wording could see, and would make this suite flaky at midnight.
    assert.deepEqual(
      complianceReminderPrompt(compliance).messages, complianceReminderPrompt(compliance).messages,
    );
    assert.deepEqual(invoiceReminderPrompt(invoice), invoiceReminderPrompt(invoice));
    assert.deepEqual(leadOpenerPrompt(enquiry), leadOpenerPrompt(enquiry));
  });
});
