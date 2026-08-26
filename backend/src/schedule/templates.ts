/**
 * What the mail actually says.
 *
 * Phase 0 drafted every one of these with an LLM call at send time. Phase 3 shipped them as
 * deterministic templates instead, and Phase 4 has now added the model back — as a second pass
 * that *replaces the body* of a message this file has already built. The ordering is the whole
 * design and it is not a shortcut: a reminder that is late is a reminder that failed, so a
 * third party's rate limiter cannot sit on the critical path of a GST filing reminder, and "the
 * model was rate-limited at 9am on the 20th" is not an acceptable reason for a client not to
 * have been told. Every draft here is therefore the *fallback that is already in the row*, and
 * the model can only ever improve on it. See src/ai/draft.ts.
 *
 * That leaves a clean division of labour, and it decides what belongs in this file:
 *
 *   ours, always — the subject line (threading depends on it), the greeting, the sign-off, the
 *                  stage vocabulary, and every fact
 *   the model's  — the paragraphs in between, when it is available and its output passes the
 *                  guards in src/ai/guards.ts
 *
 * Everything is a pure function of the row. No `new Date()`, no locale lookups: the same input
 * gives the same text, which is what makes it reviewable by the firm before it is switched on,
 * and what makes `--compare` in src/ai/cli.ts able to show a CA the template and the model's
 * version of the same message side by side.
 *
 * The tone ladder per stage is carried over from the prototype's prompts, because it is the part
 * a CA firm's partner will read first and it is the part that has to be right for India: a
 * filing reminder mentions interest and penalty once it is overdue, a payment reminder never
 * becomes rude, and a lead follow-up never quotes a price.
 */

/**
 * The ten things this product says to a client or a lead.
 *
 * Nine message types plus `lead_classification`, which sends nothing — it is Phase 0's
 * "Classify Website Lead" chain, and it is in this list because it is the tenth thing the model
 * is asked to do and because it is versioned alongside the rest. See src/ai/classify.ts.
 *
 * The names are the durable ones: they are written to `messages.draft_kind`, so they appear in
 * a firm's data and cannot be renamed casually.
 */
export const MESSAGE_KINDS = [
  'compliance_reminder',
  'document_request',
  'document_followup',
  'invoice_reminder',
  'payment_thankyou',
  'lead_opener',
  'lead_reply',
  'lead_followup',
  'support_reply',
  'lead_classification',
] as const;

export type MessageKind = (typeof MESSAGE_KINDS)[number];

/**
 * The version of the wording, per kind, stamped on every message this file drafts.
 *
 * It identifies the *pair*: this template and the prompt in src/ai/prompts.ts that was written
 * to produce the same message in better words. They move together — a prompt change that makes
 * the model say something the fallback does not is a change to what the firm sends either way —
 * so one version covers both, and `messages.prompt_version` answers "why did this email read
 * like this" for a template body and a model body alike.
 *
 * v1 everywhere: this is the port, and the plan is explicit that re-tuning waits for parity.
 */
export const MESSAGE_VERSIONS: Record<MessageKind, string> = {
  compliance_reminder: 'compliance_reminder/v1',
  document_request: 'document_request/v1',
  document_followup: 'document_followup/v1',
  invoice_reminder: 'invoice_reminder/v1',
  payment_thankyou: 'payment_thankyou/v1',
  lead_opener: 'lead_opener/v1',
  lead_reply: 'lead_reply/v1',
  lead_followup: 'lead_followup/v1',
  support_reply: 'support_reply/v1',
  lead_classification: 'lead_classification/v1',
};

/**
 * What the drafting pass needs to know to improve this message, carried on the draft itself.
 *
 * `input` is the same object the template above it was rendered from, and that is the point of
 * putting it here rather than re-reading the row later: the prompt and the fallback are then
 * provably built from one set of facts. A prompt assembled from a second query could be built
 * from a due date that changed in between, and the fallback would then contradict the mail the
 * client actually got.
 *
 * Absent on partner mail. An escalation is internal, factual, read on a phone between meetings,
 * and has nothing a model could add.
 */
export type DraftAi = {
  kind: MessageKind;
  input: Record<string, unknown>;
  version: string;
};

export type Draft = {
  subject: string;
  body: string;
  ai?: DraftAi;
};

/** `1 day` / `3 days`. Enough pluralisation for the four things here that need it. */
const days = (n: number): string => (n === 1 ? '1 day' : `${n} days`);

/**
 * Every client-facing message ends the same way. Signed for the firm rather than for a person,
 * which is honest — nobody at the firm typed it — and matches Phase 0's "Sign off simply as
 * Team".
 */
const signOff = (firmName: string): string => `\nThank you,\nTeam ${firmName}`;

const lines = (...parts: string[]): string => parts.filter((p) => p !== '').join('\n');

/**
 * The greeting a client-facing message opens with. `Sir/Madam` because half of the leads arrive
 * with no name at all and "Dear ," is worse than formal.
 */
export const greetingFor = (name: string | null): string => `Dear ${name ?? 'Sir/Madam'},`;

/**
 * Wraps a body the model wrote in the envelope this file owns.
 *
 * Byte-identical in shape to what every template below produces — greeting, blank line, body,
 * blank line, sign-off — which is what makes the AI path and the fallback path indistinguishable
 * to a client, and what lets one test assert the property for both. The model is never asked for
 * the greeting or the sign-off: the first is a fact it could get wrong, and the second is the
 * firm's name on a piece of correspondence.
 */
export const wrapClientBody = (
  greeting: string, body: string, firmName: string,
): string => lines(greeting, '', body.trim(), signOff(firmName));

// ------------------------------------------------------------------ to the client

export type ComplianceDraftInput = {
  firmName: string;
  clientName: string;
  filingType: string;
  period: string;
  dueDate: string;
  stage: string;
  daysOverdue: number;
};

export function complianceReminderDraft(input: ComplianceDraftInput): Draft {
  const what = `${input.filingType} for ${input.period}`;

  const opening = ((): string => {
    switch (input.stage) {
      case 'friendly_7d':
        return `A gentle heads-up that your ${what} is due on ${input.dueDate}.`;
      case 'reminder_3d':
        return `A reminder that your ${what} is due on ${input.dueDate}, three days from now.`;
      case 'urgent_1d':
        return `Your ${what} is due tomorrow, ${input.dueDate}.`;
      case 'due_today':
        return `Your ${what} is due today.`;
      default:
        // The three overdue rungs share this, and the day count does the escalating for us.
        return `Your ${what} was due on ${input.dueDate} and is now ${days(input.daysOverdue)} `
          + 'overdue. Late filing can attract interest and a late fee.';
    }
  })();

  const ask = input.daysOverdue > 0
    ? 'Please send across anything still pending so we can file this without further delay.'
    : 'If anything is still pending at your end, please share it so we can file on time.';

  return {
    // The period is in the subject as well as the body: a client on monthly GST gets one of
    // these every month, and "GSTR-3B due 2026-09-20" alone reads as a duplicate of last
    // month's in a crowded inbox.
    subject: `${input.filingType} ${input.period} due ${input.dueDate} — reminder`,
    body: lines(greetingFor(input.clientName), '', opening, '', ask, signOff(input.firmName)),
    ai: {
      kind: 'compliance_reminder',
      input: { ...input },
      version: MESSAGE_VERSIONS.compliance_reminder,
    },
  };
}

export type DocumentRequestInput = {
  firmName: string;
  clientName: string;
  documentName: string;
  complianceType: string;
  /** The filing's due date, when the request is tied to one. Gives the ask a reason. */
  dueDate: string | null;
};

/**
 * The first message about a document, sent when the firm asks for it — `POST
 * /v1/documents/:id/request`.
 *
 * Its subject line is load-bearing beyond this message: the follow-ups carry the same
 * `entity_ref`, so `enqueue` threads them under this one and they inherit this subject with a
 * `Re:`. That is also why the request is per document rather than one mail listing five — a
 * thread per document is what makes "the client replied with an attachment" resolvable to *which*
 * document, which is the whole of Phase 2's receipt detection.
 */
export function documentRequestDraft(input: DocumentRequestInput): Draft {
  const why = input.dueDate === null
    ? `for your ${input.complianceType}`
    : `for your ${input.complianceType}, which is due on ${input.dueDate}`;

  return {
    subject: `Documents needed: ${input.documentName}`,
    body: lines(
      greetingFor(input.clientName),
      '',
      `We need the following from you ${why}:`,
      '',
      `- ${input.documentName}`,
      '',
      'Please share it at your earliest convenience so that the filing is not delayed.',
      signOff(input.firmName),
    ),
    ai: {
      kind: 'document_request',
      input: { ...input },
      version: MESSAGE_VERSIONS.document_request,
    },
  };
}

export type DocumentDraftInput = {
  firmName: string;
  clientName: string;
  documentName: string;
  complianceType: string;
  /** Which follow-up this is: 1, 2, 3 or 4. */
  attempt: number;
};

export function documentFollowupDraft(input: DocumentDraftInput): Draft {
  const opening = ((): string => {
    if (input.attempt <= 1) {
      return `We are still waiting for ${input.documentName}, which we need for your `
        + `${input.complianceType}.`;
    }
    if (input.attempt === 2) {
      return `We wrote to you earlier about ${input.documentName} for your `
        + `${input.complianceType} and have not received it yet.`;
    }
    return `${input.documentName} for your ${input.complianceType} is still outstanding after `
      + `${input.attempt - 1} reminders, and it is now holding up the filing.`;
  })();

  const ask = input.attempt >= 3
    ? 'Please send it at the earliest, or let us know if there is a difficulty we can help with.'
    : 'Please share it at your earliest convenience.';

  return {
    subject: `Reminder: ${input.documentName} needed`,
    body: lines(greetingFor(input.clientName), '', opening, '', ask, signOff(input.firmName)),
    ai: {
      kind: 'document_followup',
      input: { ...input },
      version: MESSAGE_VERSIONS.document_followup,
    },
  };
}

export type LeadDraftInput = {
  firmName: string;
  /** Leads often arrive without one — the greeting has to work either way. */
  leadName: string | null;
  requirement: string | null;
  attempt: number;
};

export function leadFollowupDraft(input: LeadDraftInput): Draft {
  const about = input.requirement ?? 'the services you asked about';
  const opening = input.attempt <= 1
    ? `You had enquired with us about ${about}, and we wanted to check whether you would like `
      + 'to take it forward.'
    : `Following up on your enquiry about ${about} — we are still happy to help if it is `
      + 'useful.';

  // No price, ever, and a question rather than a push. Phase 0's prompt said both, and both are
  // judgement calls a firm would rather make once here than trust to a model every time.
  const ask = 'Would a short call this week suit you?';

  return {
    subject: `Following up — ${input.firmName}`,
    body: lines(greetingFor(input.leadName), '', opening, '', ask, signOff(input.firmName)),
    ai: {
      kind: 'lead_followup',
      input: { ...input },
      version: MESSAGE_VERSIONS.lead_followup,
    },
  };
}

export type LeadEnquiryInput = {
  firmName: string;
  leadName: string | null;
  /** What they wrote. The one thing the model has that the template does not. */
  enquiry: string;
};

/**
 * The opener for a lead who came in through the firm's website form rather than by email.
 *
 * Phase 0 sent this on WhatsApp; here it goes out when the dashboard or the website's webhook
 * calls `POST /v1/leads/:id/opener`, which is also what makes it the one message in the set with
 * no inbound email to reply to — so it starts its own thread, and every later follow-up threads
 * under it.
 */
export function leadOpenerDraft(input: LeadEnquiryInput): Draft {
  return {
    subject: `Thank you for your enquiry — ${input.firmName}`,
    body: lines(
      greetingFor(input.leadName),
      '',
      `Thank you for getting in touch with ${input.firmName}. We have received your enquiry `
      + 'and would be glad to help.',
      '',
      'To point you to the right person, could you tell us a little more about your business?',
      signOff(input.firmName),
    ),
    ai: { kind: 'lead_opener', input: { ...input }, version: MESSAGE_VERSIONS.lead_opener },
  };
}

/**
 * The reply to a stranger who emailed the firm — Phase 0's "Draft Email Lead Response".
 *
 * Sent automatically, and that is a considered position rather than an oversight: it says only
 * that the enquiry arrived and that a CA will follow up, which is true the moment the row is
 * written, and a firm that answers a prospect four hours later has usually lost them. Note what
 * it does *not* do — quote a fee, promise a timeline, or answer the question. The last of those
 * is a support reply, and support replies wait for a human (see supportAckDraft).
 */
export function leadReplyDraft(input: LeadEnquiryInput): Draft {
  return {
    subject: `Thank you for your enquiry — ${input.firmName}`,
    body: lines(
      greetingFor(input.leadName),
      '',
      `Thank you for writing to ${input.firmName}. We have received your enquiry and a `
      + 'Chartered Accountant from our team will follow up with you shortly.',
      '',
      'In the meantime, it would help if you could tell us a little more about your requirement.',
      signOff(input.firmName),
    ),
    ai: { kind: 'lead_reply', input: { ...input }, version: MESSAGE_VERSIONS.lead_reply },
  };
}

export type SupportInput = {
  firmName: string;
  clientName: string;
  /** Whose file the grounding facts are read from at drafting time. */
  clientId: string;
  subject: string | null;
  /** Their question, subject and body together, as Phase 0 fed the support agent. */
  question: string;
};

/**
 * The fallback for a client's question, and the one template here that deliberately answers
 * nothing.
 *
 * A support reply is the only message in the set that states something *new* about a client's
 * tax position, and a fluent wrong answer to "is my GSTR-3B filed?" is professional advice given
 * negligently in the firm's name. No output guard can catch that — an invented answer is
 * syntactically perfect — so the row is held as `status = 'draft'` for a CA to approve, and this
 * is the wording that sits there if the model was unavailable. A partner can send it as it
 * stands: it is true, it is polite, and it commits the firm to nothing.
 */
export function supportAckDraft(input: SupportInput): Draft {
  return {
    subject: input.subject ?? 'Your query',
    body: lines(
      greetingFor(input.clientName),
      '',
      'Thank you for writing in. Your message has reached the team and a Chartered Accountant '
      + 'will get back to you personally.',
      signOff(input.firmName),
    ),
    ai: { kind: 'support_reply', input: { ...input }, version: MESSAGE_VERSIONS.support_reply },
  };
}

export type InvoiceDraftInput = {
  firmName: string;
  clientName: string;
  invoiceRef: string;
  /** The decimal string from numeric(14,2). Never a float. */
  amount: string;
  currency: string;
  dueDate: string;
  stage: string;
  daysOverdue: number;
};

export function invoiceReminderDraft(input: InvoiceDraftInput): Draft {
  const money = `${input.currency} ${input.amount}`;
  const invoice = `invoice ${input.invoiceRef} for ${money}`;

  const opening = ((): string => {
    switch (input.stage) {
      case 'upcoming_3d':
        return `A friendly note that ${invoice} falls due on ${input.dueDate}.`;
      case 'due_today':
        return `${invoice.charAt(0).toUpperCase()}${invoice.slice(1)} is due today.`;
      case 'overdue_mild':
        return `${invoice.charAt(0).toUpperCase()}${invoice.slice(1)} was due on `
          + `${input.dueDate} and is now ${days(input.daysOverdue)} overdue.`;
      case 'overdue_moderate':
        return `${invoice.charAt(0).toUpperCase()}${invoice.slice(1)} is now `
          + `${days(input.daysOverdue)} overdue, and the account is showing as outstanding.`;
      default:
        // overdue_severe. Firm, and still professional — this goes to a client the firm intends
        // to keep working with, and the partner is being told separately in the same pass.
        return `${invoice.charAt(0).toUpperCase()}${invoice.slice(1)} is now `
          + `${days(input.daysOverdue)} overdue. Our team may follow up by phone.`;
    }
  })();

  const ask = input.daysOverdue > 0
    ? 'We would be grateful if you could arrange the payment, or tell us when to expect it.'
    : 'Kindly arrange the payment by the due date.';

  return {
    subject: `Payment reminder — Invoice ${input.invoiceRef}`,
    body: lines(greetingFor(input.clientName), '', opening, '', ask, signOff(input.firmName)),
    ai: {
      kind: 'invoice_reminder',
      input: { ...input },
      version: MESSAGE_VERSIONS.invoice_reminder,
    },
  };
}

export type PaymentThankYouInput = {
  firmName: string;
  clientName: string;
  invoiceRef: string;
  /** The decimal string from numeric(14,2), as the reminder quotes it. */
  amount: string;
  currency: string;
};

/**
 * The one message in the set that is unambiguously welcome, sent when `POST
 * /v1/invoices/:id/paid` records the money arriving.
 *
 * Two things it does not say. It does not thank them for paying "on time", because the same
 * message goes out for an invoice that was three weeks late and the firm has already sent five
 * reminders about it. And it says nothing about the account overall — this invoice is settled,
 * which is all the row proves; the client may have two more outstanding.
 */
export function paymentThankYouDraft(input: PaymentThankYouInput): Draft {
  return {
    subject: `Payment received — Invoice ${input.invoiceRef}`,
    body: lines(
      greetingFor(input.clientName),
      '',
      `This is to confirm that we have received your payment of ${input.currency} `
      + `${input.amount} against invoice ${input.invoiceRef}.`,
      '',
      'We appreciate you settling this.',
      signOff(input.firmName),
    ),
    ai: {
      kind: 'payment_thankyou',
      input: { ...input },
      version: MESSAGE_VERSIONS.payment_thankyou,
    },
  };
}

// ------------------------------------------------------------------ to the partner

/**
 * The escalations, and the handover.
 *
 * These are the product telling the firm "automation has done what it can here". They are
 * short on purpose — a partner reads them on a phone between meetings — and they say what the
 * automation has already done, so nobody re-sends a reminder the client has had three of.
 */

export function partnerComplianceOverdueDraft(input: {
  clientName: string; filingType: string; period: string; dueDate: string; daysOverdue: number;
}): Draft {
  return {
    subject: `Compliance overdue: ${input.clientName} — ${input.filingType}`,
    body: lines(
      'A filing is past its due date.',
      '',
      `Client: ${input.clientName}`,
      `Filing: ${input.filingType} (${input.period})`,
      `Due: ${input.dueDate}`,
      `Days overdue: ${input.daysOverdue}`,
      '',
      'Reminders have been sent. A direct call may be needed.',
    ),
  };
}

export function partnerDocumentEscalationDraft(input: {
  clientName: string; documentName: string; complianceType: string; attempt: number;
}): Draft {
  return {
    subject: `Document still pending: ${input.clientName}`,
    body: lines(
      'A client has not sent a requested document.',
      '',
      `Client: ${input.clientName}`,
      `Document: ${input.documentName}`,
      `Needed for: ${input.complianceType}`,
      `Follow-ups sent: ${input.attempt}`,
      '',
      'Consider a direct call.',
    ),
  };
}

export function partnerDocumentStalledDraft(input: {
  clientName: string; documentName: string; complianceType: string; attempts: number;
}): Draft {
  return {
    subject: `Document chase stopped: ${input.clientName}`,
    body: lines(
      `${input.attempts} follow-ups have been sent and the document has not arrived, so the `
      + 'automated chase has stopped. Nothing further will be emailed about it.',
      '',
      `Client: ${input.clientName}`,
      `Document: ${input.documentName}`,
      `Needed for: ${input.complianceType}`,
      '',
      'This one needs a phone call.',
    ),
  };
}

export function partnerInvoiceEscalationDraft(input: {
  clientName: string; invoiceRef: string; amount: string; currency: string; daysOverdue: number;
}): Draft {
  return {
    subject: `Invoice severely overdue: ${input.clientName}`,
    body: lines(
      'An invoice is more than 15 days overdue.',
      '',
      `Client: ${input.clientName}`,
      `Invoice: ${input.invoiceRef}`,
      `Amount: ${input.currency} ${input.amount}`,
      `Days overdue: ${input.daysOverdue}`,
      '',
      'The invoice has been flagged as escalated.',
    ),
  };
}
