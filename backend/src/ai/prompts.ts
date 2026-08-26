/**
 * The prompts, ported from the prototype.
 *
 * Every one of these is Phase 0's own instruction — the line counts, the tone ladders, the
 * "ONE clarifying question", the "do not quote pricing", the "sign off simply as Team" — because
 * the plan is explicit that the port keeps the model configuration and the wording as they are
 * and re-tunes only after parity. Those instructions were also written by someone watching a
 * real CA firm's mail go out, which makes them evidence rather than a first draft.
 *
 * Four deliberate changes, all of them consequences of the port rather than attempts to improve
 * on the prototype:
 *
 *  1. **Body only.** Phase 0 asked for a whole message and mailed it. Here the subject, the
 *     greeting and the sign-off are ours (see templates.ts): the subject because threading
 *     depends on it and a model that varies it turns four follow-ups into four unrelated emails,
 *     the sign-off because it is the firm's name on correspondence.
 *  2. **The facts are labelled and closed.** Phase 0 interpolated values into English prose.
 *     Here they are a list, and the instruction is that nothing outside it may be stated.
 *  3. **"Write dates exactly as given."** Not style — it is what keeps the date guard from
 *     rejecting a correct message for reformatting a due date it was told.
 *  4. **No channel talk.** The WhatsApp variants are gone with the channel.
 *
 * Every builder returns the fact block *alongside* the messages, and that is the load-bearing
 * detail of this file. guards.ts checks the completion against those facts — a date in the body
 * that is not in them is a fabrication, mechanically — and the only way that check is sound is if
 * the text it reads is the same text the model read. Not a reconstruction of it, not a second
 * list assembled from the same row: the same string. Two lists would eventually disagree, and the
 * failure would be a guard that permits an invented due date because its own copy of the facts
 * happens to contain one.
 *
 * Nothing here reads the clock or the database. The prompt for a given input is the same string
 * every time, which is what lets a firm review the wording and what makes `--compare` honest.
 */
import type { ChatMessage } from './provider.ts';
import type {
  ComplianceDraftInput, DocumentDraftInput, DocumentRequestInput, InvoiceDraftInput,
  LeadDraftInput, LeadEnquiryInput, PaymentThankYouInput,
} from '../schedule/templates.ts';

export type PromptBuild = {
  messages: ChatMessage[];
  /** Exactly what the model was told. The guards' allowed dates and amounts come from here. */
  facts: string;
};

/**
 * The rules that apply to every message, stated once.
 *
 * The last two are the ones that earn their place. "Use only the facts below" is the whole of
 * Phase 0's "never invent a due date or status", generalised — and stated as a prohibition
 * rather than a hope, because the guards enforce it afterwards and a model that has been told
 * the rule fails it far less often. "Return the body and nothing else" is aimed at the specific
 * habit of opening with "Here's a draft email:", which is the single most common way a
 * completion arrives unusable.
 */
const houseRules = (firmName: string): string => [
  `You write client email for ${firmName}, a Chartered Accountancy firm in India.`,
  '',
  'Rules, all of them absolute:',
  '- Write ONLY the body paragraphs. No subject line.',
  '- No greeting and no sign-off: "Dear <name>," and the firm\'s sign-off are added around'
  + ' whatever you write.',
  '- Plain text. No markdown, no headings, no bold, no emoji.',
  '- Use only the facts listed below. Never state a date, an amount, a percentage, a document'
  + ' name, a status, a fee or a web address that is not among them.',
  '- Write dates and amounts exactly as they are given to you, in the same format.',
  '- Professional written email English, as an Indian CA firm writes it. Never chat-casual.',
  '- Return the body text and nothing else: no preamble, no explanation, no quotation marks.',
].join('\n');

/**
 * A fact the model is allowed to state, or nothing.
 *
 * Empty and null values are dropped rather than sent as "Due date: null", which a model will
 * cheerfully render into a sentence. A dropped fact is a fact the model does not have — and
 * because the guards read this same list, it is also a fact the model may not state.
 */
const factList = (facts: [string, string | number | null][]): string => facts
  .filter(([, value]) => value !== null && value !== '')
  .map(([label, value]) => `- ${label}: ${value}`)
  .join('\n');

const build = (system: string, facts: string, instruction: string): PromptBuild => ({
  messages: [
    { role: 'system', content: system },
    { role: 'user', content: `Facts:\n${facts}\n\n${instruction}` },
  ],
  facts,
});

// ------------------------------------------------------------------ compliance

/**
 * Phase 0's stage glossary, verbatim in meaning.
 *
 * The prototype had one `overdue` stage and passed `days_overdue` alongside it. Phase 3 split
 * overdue into three rungs so that a client three days late and a client fifteen days late are
 * not sent the same words, so the three map onto Phase 0's overdue description with the day
 * count doing the escalating — which is exactly what the prototype's prompt asked the model to
 * do with that number.
 */
const COMPLIANCE_STAGES: Record<string, string> = {
  friendly_7d: 'a gentle heads-up, about a week ahead',
  reminder_3d: 'a clearer reminder, three days ahead',
  urgent_1d: 'urgent in tone — it is due tomorrow',
  due_today: 'it is due today; say so and ask them to act now',
  overdue_d3: 'firm but polite: it is overdue, and mention the risk of interest and a late fee',
  overdue_d7: 'firm but polite: it is overdue, and mention the risk of interest and a late fee',
  overdue_d15: 'firm but polite: it is overdue, and mention the risk of interest and a late fee',
};

export function complianceReminderPrompt(input: ComplianceDraftInput): PromptBuild {
  const tone = COMPLIANCE_STAGES[input.stage] ?? COMPLIANCE_STAGES.overdue_d3!;
  return build(
    houseRules(input.firmName),
    factList([
      ['Client', input.clientName],
      ['Filing', input.filingType],
      ['Period', input.period],
      ['Due date', input.dueDate],
      ['Days overdue', input.daysOverdue > 0 ? input.daysOverdue : null],
    ]),
    'Write a compliance filing reminder of 3 to 5 lines. The tone must match this stage '
    + `exactly: ${tone}. Ask them to send anything still pending so the filing is not delayed. `
    + 'Do not state an interest rate or a penalty amount.',
  );
}

// ------------------------------------------------------------------ documents

export function documentRequestPrompt(input: DocumentRequestInput): PromptBuild {
  return build(
    houseRules(input.firmName),
    factList([
      ['Client', input.clientName],
      ['Document required', input.documentName],
      ['Needed for', input.complianceType],
      ['Filing due date', input.dueDate],
    ]),
    'Write a short, polite, clear request of 4 to 6 lines asking the client to send the '
    + 'document listed above. Name the document exactly as given, on its own line prefixed '
    + 'with "- ". Ask them to share it at the earliest so the filing is not delayed.',
  );
}

export function documentFollowupPrompt(input: DocumentDraftInput): PromptBuild {
  // Phase 0 passed `followup_count + 1` and glossed it inline. Kept, including the "3rd+ =
  // firmer, mention it may delay filing" rung, because that escalation is the reason document
  // chasing works at all on email.
  const rung = input.attempt <= 1
    ? 'this is the first follow-up: gentle'
    : input.attempt === 2
      ? 'this is the second follow-up: clearer, and acknowledge that you wrote earlier'
      : 'this is the third or a later follow-up: firmer, acknowledge the earlier reminders, say '
        + 'it is holding up the filing, and offer help if there is a difficulty';

  return build(
    houseRules(input.firmName),
    factList([
      ['Client', input.clientName],
      ['Document still awaited', input.documentName],
      ['Needed for', input.complianceType],
      ['Follow-up number', input.attempt],
    ]),
    `Write a document follow-up of 3 to 4 lines. Tone: ${rung}. Do not pretend this is the `
    + 'first time you have asked if it is not.',
  );
}

// ------------------------------------------------------------------ invoices

/** Phase 0's invoice glossary, unchanged — these five stage names are the prototype's own. */
const INVOICE_STAGES: Record<string, string> = {
  upcoming_3d: 'a friendly heads-up before the due date',
  due_today: 'it is due today; ask for payment',
  overdue_mild: 'a polite overdue reminder, up to a week late',
  overdue_moderate: 'firmer — 8 to 15 days late; mention that it is affecting the account',
  overdue_severe: 'firm and professional; mention that the team may follow up by phone',
};

export function invoiceReminderPrompt(input: InvoiceDraftInput): PromptBuild {
  const tone = INVOICE_STAGES[input.stage] ?? INVOICE_STAGES.overdue_mild!;
  return build(
    houseRules(input.firmName),
    factList([
      ['Client', input.clientName],
      ['Invoice', input.invoiceRef],
      ['Amount', `${input.currency} ${input.amount}`],
      ['Due date', input.dueDate],
      ['Days overdue', input.daysOverdue > 0 ? input.daysOverdue : null],
    ]),
    `Write a payment reminder of 3 to 5 lines. Tone: ${tone}. Do not be rude even at the `
    + 'firmest stage — this is a client the firm intends to keep. Do not threaten legal '
    + 'action and do not mention interest on late payment. Quote the amount exactly as given '
    + 'and quote no other figure.',
  );
}

export function paymentThankYouPrompt(input: PaymentThankYouInput): PromptBuild {
  return build(
    houseRules(input.firmName),
    factList([
      ['Client', input.clientName],
      ['Invoice', input.invoiceRef],
      ['Amount received', `${input.currency} ${input.amount}`],
    ]),
    'Write a short, warm thank-you of 2 to 4 lines confirming that this payment has been '
    + 'received. Add nothing else: no reminder about other invoices, no next steps, no offer.',
  );
}

// ------------------------------------------------------------------ leads

/**
 * The website-form opener.
 *
 * The Hinglish permission is Phase 0's, and it appears on this one prompt only because that is
 * where the prototype put it — the website form is where a visitor writes the way they speak.
 * It is a real courtesy in Indian practice, and it is also the kind of thing worth keeping
 * exactly as scoped rather than generalising to a firm's formal client correspondence.
 */
export function leadOpenerPrompt(input: LeadEnquiryInput): PromptBuild {
  return build(
    houseRules(input.firmName),
    factList([
      ['Name given', input.leadName],
      ['What they wrote', input.enquiry],
    ]),
    'Write a warm, short opening reply of 3 to 4 lines that thanks them, restates in one line '
    + 'what you understood they need, and asks ONE clarifying question. Quote no price or fee '
    + 'of any kind. If their message was written in a Hindi-English mix, you may reply in the '
    + 'same mix.',
  );
}

export function leadReplyPrompt(input: LeadEnquiryInput): PromptBuild {
  return build(
    houseRules(input.firmName),
    factList([
      ['Name given', input.leadName],
      ['What they wrote', input.enquiry],
    ]),
    'This is a new email enquiry from someone who is not yet a client. Write a short, '
    + 'professional reply of 4 to 6 lines that thanks them, restates their need in one line, '
    + 'asks ONE clarifying question, and says a Chartered Accountant from the team will follow '
    + 'up shortly. Quote no pricing. Do not answer the tax question itself.',
  );
}

export function leadFollowupPrompt(input: LeadDraftInput): PromptBuild {
  return build(
    houseRules(input.firmName),
    factList([
      ['Name given', input.leadName],
      ['What they enquired about', input.requirement],
      ['Follow-up attempt', input.attempt],
    ]),
    'Write a follow-up of 2 to 4 lines on an enquiry that has not been answered. Keep it '
    + 'light and not pushy, and end with a simple question or call to action. Quote no '
    + 'pricing. Do not imply this is the first time you have written if it is not.',
  );
}

// ------------------------------------------------------------------ support

/**
 * A client's question, answered against their own file.
 *
 * This is the prototype's Email Support Agent, and it is the only one of its three agents that
 * survives the port — the other two were WhatsApp support and WhatsApp lead qualification, and
 * they went with the channel. Its system message is not written here: it is *built* from
 * Postgres by context.ts, which is the grounding step the plan requires ("build the client
 * context summary from Postgres before every support reply"), and the history is the last twelve
 * messages of this conversation, keyed by tenant *and* contact.
 *
 * The prototype gave the agent tools and ten iterations. There are no tools here and there is
 * one call: every fact it could have fetched is in the system message already, and a reply that
 * needs more than that is one the guards cannot vet and a CA should be writing. Which is what
 * the approval queue is for — nothing this produces is sent without a human pressing approve.
 *
 * The grounded system message doubles as the fact block, because that is precisely what it is: a
 * list of this client's open filings, pending documents and unpaid invoices. So the date and
 * amount guards apply to a support reply exactly as they do to a reminder.
 */
export function supportReplyPrompt(
  groundedSystem: string, history: ChatMessage[], question: string,
): PromptBuild {
  return {
    messages: [
      { role: 'system', content: groundedSystem },
      ...history,
      { role: 'user', content: question },
    ],
    facts: groundedSystem,
  };
}

// ------------------------------------------------------------------ classification

/**
 * Phase 0's "Classify Website Lead", including the exact output shape.
 *
 * "STRICT JSON only, exactly this shape, no markdown" is the prototype's own wording and it is
 * kept because it demonstrably does not hold often enough — the model fences the JSON anyway,
 * which is precisely why the prototype grew the defensive parser that classify.ts preserves. The
 * instruction reduces the rate; the parser handles the rest.
 *
 * No PromptBuild: this completion is never anybody's email, so there is no body to guard. What
 * guards it is the parser and the two closed-ish vocabularies it checks against.
 */
export function leadClassificationPrompt(enquiry: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content: 'You classify enquiries sent to a Chartered Accountancy firm in India.\n'
        + 'Output STRICT JSON only, exactly this shape, no markdown:\n'
        + '{ "requirement": "<short string e.g. GST Registration / ITR Filing / Company '
        + 'Incorporation / Tax Audit / Bookkeeping / ROC Compliance / Other / Unclear>", '
        + '"urgency": "<High/Medium/Low/Unclear>" }',
    },
    { role: 'user', content: `Classify this enquiry:\n\n${enquiry}` },
  ];
}
