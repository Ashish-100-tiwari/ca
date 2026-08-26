/**
 * One kind of message, everything the drafting pass needs to know about it.
 *
 * A queued row carries `draft_kind` and `draft_input`, and nothing else. That is deliberate — the
 * facts were captured when the message was built, so the model sees the same due date the client
 * was going to be told, not whatever the row says by the time the pass runs ten minutes later.
 * But it means `draft_input` arrives here as untrusted jsonb: written by an older build, possibly,
 * or by a migration, or by hand during an incident. So it is parsed, not cast. A row whose input
 * does not validate is not drafted, and the template that is already in the row goes out — which
 * is the same outcome as every other failure in this phase, and the reason none of them are
 * emergencies.
 *
 * `prepare` is deliberately the only export with logic in it. It answers, in one call and with no
 * database access: what does this message say if the model never runs, what greeting does an AI
 * body get wrapped in, what may it talk about money, and what exactly do we ask the model. The
 * switch is exhaustive over MESSAGE_KINDS by construction — adding a kind without teaching this
 * file about it is a type error, not a message that silently stops being drafted.
 */
import { z } from 'zod';
import type { MoneyPolicy } from './guards.ts';
import {
  complianceReminderPrompt, documentFollowupPrompt, documentRequestPrompt, invoiceReminderPrompt,
  leadFollowupPrompt, leadOpenerPrompt, leadReplyPrompt, paymentThankYouPrompt,
} from './prompts.ts';
import type { PromptBuild } from './prompts.ts';
import { MESSAGE_KINDS, greetingFor } from '../schedule/templates.ts';
import type { Draft, MessageKind } from '../schedule/templates.ts';
import {
  complianceReminderDraft, documentFollowupDraft, documentRequestDraft, invoiceReminderDraft,
  leadFollowupDraft, leadOpenerDraft, leadReplyDraft, paymentThankYouDraft, supportAckDraft,
} from '../schedule/templates.ts';

const kindSet = new Set<string>(MESSAGE_KINDS);
export const isMessageKind = (value: string): value is MessageKind => kindSet.has(value);

// ------------------------------------------------------------------ input schemas
//
// Mirrors of the *DraftInput types in templates.ts. Written out rather than derived because these
// validate data that has been through jsonb: `amount` is the decimal string from numeric(14,2)
// and must stay a string all the way to the client, `attempt` is an integer, and a null due date
// means something different from a missing one.

const firm = { firmName: z.string().min(1) };

const complianceInput = z.object({
  ...firm,
  clientName: z.string().min(1),
  filingType: z.string().min(1),
  period: z.string().min(1),
  dueDate: z.string().min(1),
  stage: z.string().min(1),
  daysOverdue: z.number().int(),
});

const documentRequestInput = z.object({
  ...firm,
  clientName: z.string().min(1),
  documentName: z.string().min(1),
  complianceType: z.string().min(1),
  dueDate: z.string().min(1).nullable(),
});

const documentFollowupInput = z.object({
  ...firm,
  clientName: z.string().min(1),
  documentName: z.string().min(1),
  complianceType: z.string().min(1),
  attempt: z.number().int().min(0),
});

const invoiceInput = z.object({
  ...firm,
  clientName: z.string().min(1),
  invoiceRef: z.string().min(1),
  amount: z.string().min(1),
  currency: z.string().min(1),
  dueDate: z.string().min(1),
  stage: z.string().min(1),
  daysOverdue: z.number().int(),
});

const thankYouInput = z.object({
  ...firm,
  clientName: z.string().min(1),
  invoiceRef: z.string().min(1),
  amount: z.string().min(1),
  currency: z.string().min(1),
});

const leadFollowupInput = z.object({
  ...firm,
  leadName: z.string().nullable(),
  requirement: z.string().nullable(),
  attempt: z.number().int().min(0),
});

const leadEnquiryInput = z.object({
  ...firm,
  leadName: z.string().nullable(),
  enquiry: z.string().min(1),
});

const supportInput = z.object({
  ...firm,
  clientName: z.string().min(1),
  clientId: z.uuid(),
  subject: z.string().nullable(),
  question: z.string().min(1),
});

// ------------------------------------------------------------------ prepared work

/**
 * What to ask the model.
 *
 * `needs_context` is the support reply and only the support reply: its prompt cannot be built from
 * the row because the plan requires the client's open items to be read from Postgres first, and
 * this file does no I/O. draft.ts does the query and finishes the build.
 */
export type PromptPlan =
  | { state: 'ready'; build: PromptBuild }
  | { state: 'needs_context'; clientId: string; question: string };

export type Prepared = {
  kind: MessageKind;
  firmName: string;
  /** What an AI body gets wrapped in, identical to the template's own opening line. */
  greeting: string;
  /** The deterministic message. Already in the row; carried here for `--compare`. */
  template: Draft;
  money: MoneyPolicy;
  prompt: PromptPlan;
};

export type PrepareResult = { ok: true; prepared: Prepared } | { ok: false; reason: string };

const bad = (kind: string, err: z.ZodError): PrepareResult => ({
  ok: false,
  reason: `invalid draft_input for ${kind}: ${err.issues
    .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
    .slice(0, 3)
    .join('; ')}`,
});

/**
 * A queued row's drafting job, or the reason there isn't one.
 *
 * Money policy per kind is the one judgement encoded here, and it follows Phase 0: the three lead
 * messages may not mention a figure at all, because a fee quoted by a model to a prospect is a
 * number the firm has to either honour or retract. Everywhere else money is *checked* — the
 * amounts in the facts are quotable and no others are, which for a compliance reminder (no amounts
 * in its facts) amounts to the same prohibition arrived at from the other direction.
 */
export function prepare(kind: string, rawInput: unknown): PrepareResult {
  if (!isMessageKind(kind)) return { ok: false, reason: `unknown draft_kind: ${kind}` };

  switch (kind) {
    case 'compliance_reminder': {
      const parsed = complianceInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.clientName),
          template: complianceReminderDraft(parsed.data),
          money: 'checked',
          prompt: { state: 'ready', build: complianceReminderPrompt(parsed.data) },
        },
      };
    }

    case 'document_request': {
      const parsed = documentRequestInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.clientName),
          template: documentRequestDraft(parsed.data),
          money: 'checked',
          prompt: { state: 'ready', build: documentRequestPrompt(parsed.data) },
        },
      };
    }

    case 'document_followup': {
      const parsed = documentFollowupInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.clientName),
          template: documentFollowupDraft(parsed.data),
          money: 'checked',
          prompt: { state: 'ready', build: documentFollowupPrompt(parsed.data) },
        },
      };
    }

    case 'invoice_reminder': {
      const parsed = invoiceInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.clientName),
          template: invoiceReminderDraft(parsed.data),
          money: 'checked',
          prompt: { state: 'ready', build: invoiceReminderPrompt(parsed.data) },
        },
      };
    }

    case 'payment_thankyou': {
      const parsed = thankYouInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.clientName),
          template: paymentThankYouDraft(parsed.data),
          money: 'checked',
          prompt: { state: 'ready', build: paymentThankYouPrompt(parsed.data) },
        },
      };
    }

    case 'lead_opener': {
      const parsed = leadEnquiryInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.leadName),
          template: leadOpenerDraft(parsed.data),
          money: 'forbidden',
          prompt: { state: 'ready', build: leadOpenerPrompt(parsed.data) },
        },
      };
    }

    case 'lead_reply': {
      const parsed = leadEnquiryInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.leadName),
          template: leadReplyDraft(parsed.data),
          money: 'forbidden',
          prompt: { state: 'ready', build: leadReplyPrompt(parsed.data) },
        },
      };
    }

    case 'lead_followup': {
      const parsed = leadFollowupInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.leadName),
          template: leadFollowupDraft(parsed.data),
          money: 'forbidden',
          prompt: { state: 'ready', build: leadFollowupPrompt(parsed.data) },
        },
      };
    }

    case 'support_reply': {
      const parsed = supportInput.safeParse(rawInput);
      if (!parsed.success) return bad(kind, parsed.error);
      return {
        ok: true,
        prepared: {
          kind,
          firmName: parsed.data.firmName,
          greeting: greetingFor(parsed.data.clientName),
          template: supportAckDraft(parsed.data),
          // A client asking about an invoice gets figures back; they are their own figures, read
          // out of their own file by the grounding query, and the guard checks them against it.
          money: 'checked',
          prompt: {
            state: 'needs_context',
            clientId: parsed.data.clientId,
            question: parsed.data.question,
          },
        },
      };
    }

    case 'lead_classification':
      // Real, versioned, and not a message: it sets `leads.requirement` and `leads.urgency`. The
      // drafting pass reaches it through classify.ts, never through a queued row.
      return { ok: false, reason: 'lead_classification is not a message' };

    default: {
      const exhaustive: never = kind;
      return { ok: false, reason: `unhandled draft_kind: ${String(exhaustive)}` };
    }
  }
}
