/**
 * The tenth chain: what does this enquiry want, and how urgently.
 *
 * The plan is specific about this one — "preserve the defensive JSON parsing from `Parse Lead
 * Classification JSON` — fence stripping, regex object extraction, safe fallback classification" —
 * and it is specific because that parser is the prototype's scar tissue. A model told to emit
 * strict JSON emits ```json fences, or a sentence of preamble, or both, often enough that the
 * unguarded version failed in production. All three of its defences are kept, in the same order:
 *
 *   1. strip ``` fences and try JSON.parse
 *   2. failing that, pull the first {...} out with a regex and try again
 *   3. failing that, return `{ requirement: 'Unclear', urgency: 'unclear' }`
 *
 * One real fix, not a redesign: the prototype's second `JSON.parse` was itself unguarded, so a
 * response containing `{ not json }` threw out of the node that existed to stop exactly that. Here
 * every parse is inside a try and the fallback is genuinely unreachable-proof — this function
 * cannot throw, which is what lets its caller treat classification as best-effort enrichment
 * rather than a step that can fail a lead.
 *
 * And that is all this is: enrichment. 'Unclear'/'unclear' is a perfectly good state for a lead
 * row — it says the enquiry was read and did not say, which is a thing a partner may usefully
 * know — so nothing downstream is gated on a successful classification, and no email says
 * anything different because of one. It is deliberately not the same as the NULL urgency a lead
 * arrives with: that one means nobody has read it yet, and it is what the drafting pass scans
 * for. Answering an unreadable enquiry with NULL would leave it in that scan for ever. See 0006.
 */
import { AiError } from './provider.ts';
import type { Completer } from './provider.ts';
import { leadClassificationPrompt } from './prompts.ts';

export type LeadClassification = {
  requirement: string;
  urgency: 'high' | 'medium' | 'low' | 'unclear';
};

/**
 * Phase 0's own fallback, in this column's vocabulary.
 *
 * `requirement` is free text and Phase 0's word for it is kept exactly. `urgency` is an enum the
 * database defines, so the prototype's 'Unclear' is written as the word the column holds.
 */
export const FALLBACK_CLASSIFICATION: LeadClassification = {
  requirement: 'Unclear',
  urgency: 'unclear',
};

/**
 * `leads.urgency` may only ever hold one of four words.
 *
 * A closed vocabulary because this column is read by code and eventually sorted on in a dashboard,
 * and a model that answers "quite urgent" or "high - they mentioned a deadline" would otherwise
 * put free text in a field the rest of the system treats as an enum. Anything unrecognised becomes
 * 'unclear', which is the truth: we do not know.
 *
 * The four words are the ones `leads_urgency_check` permits (0001, widened by 0006) and not the
 * four the prompt asks the model for — the prompt keeps Phase 0's capitalised "High/Medium/Low/
 * Unclear", and this is the function that maps one onto the other. They were allowed to differ
 * once, and the result was a classifier that could not write to its own column.
 */
const normaliseUrgency = (value: unknown): LeadClassification['urgency'] => {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (text.startsWith('high') || text === 'urgent') return 'high';
  if (text.startsWith('med')) return 'medium';
  if (text.startsWith('low')) return 'low';
  return 'unclear';
};

/**
 * The requirement, kept short and free of newlines.
 *
 * Left as free text on purpose. Phase 0's prompt lists examples rather than an enum — "GST
 * Registration / ITR Filing / Company Incorporation / ..." — because Indian practice has a long
 * tail ("15CA/15CB certificate", "Section 8 company", "DIR-3 KYC") and a closed list would file
 * all of it under Other, throwing away the only useful thing in the row. 120 characters because
 * this is a label a partner reads in a list, not a description.
 */
const normaliseRequirement = (value: unknown): string => {
  if (typeof value !== 'string') return FALLBACK_CLASSIFICATION.requirement;
  const text = value.replace(/\s+/g, ' ').trim().slice(0, 120);
  return text === '' ? FALLBACK_CLASSIFICATION.requirement : text;
};

const readObject = (parsed: unknown): LeadClassification | null => {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  // Some responses nest the answer one level down: {"classification": {...}}, {"result": {...}}.
  const inner = record.classification ?? record.result ?? record.output;
  const source = (record.requirement === undefined && record.urgency === undefined
    && typeof inner === 'object' && inner !== null)
    ? inner as Record<string, unknown>
    : record;
  return {
    requirement: normaliseRequirement(source.requirement),
    urgency: normaliseUrgency(source.urgency),
  };
};

const tryParse = (text: string): LeadClassification | null => {
  try {
    return readObject(JSON.parse(text));
  } catch {
    return null;
  }
};

/**
 * The model's answer, whatever shape it arrived in. Never throws.
 *
 * Exported and tested directly against the ugly real-world cases — a fenced blob, a fenced blob
 * with prose around it, a bare sentence, an empty string, `null`, an array, trailing commentary
 * after the closing brace — because this function is the entire reason a bad classification
 * response is a shrug rather than an incident.
 */
export function parseClassification(raw: string): LeadClassification {
  const stripped = raw.replace(/```json/gi, '').replace(/```/g, '').trim();

  const direct = tryParse(stripped);
  if (direct !== null) return direct;

  // Greedy on purpose, as the prototype's regex was: it spans from the first brace to the last,
  // which is what recovers an object with prose on both sides of it.
  const match = stripped.match(/\{[\s\S]*\}/);
  if (match !== null) {
    const extracted = tryParse(match[0]);
    if (extracted !== null) return extracted;
  }

  return FALLBACK_CLASSIFICATION;
}

/**
 * Classify one enquiry.
 *
 * Temperature 0: this is the one call in the phase with a single correct answer, and the same
 * enquiry classified two ways on two runs is a bug rather than variety. Everything else keeps
 * Phase 0's 0.4, as the plan requires.
 *
 * A transient `AiError` is re-thrown so the caller can put the lead back for the next pass with
 * its call refunded; anything else resolves to the fallback, because a lead whose requirement we
 * could not read is still a lead the firm should be talking to.
 */
export async function classifyLead(
  completer: Completer, enquiry: string,
): Promise<LeadClassification> {
  const result = await completer.complete({
    messages: leadClassificationPrompt(enquiry),
    temperature: 0,
    // A two-field object. Anything longer than this is a model that has started explaining.
    maxTokens: 120,
  });
  return parseClassification(result.text);
}

/** True for the failures worth another pass rather than a fallback. */
export const isRetryableAiError = (err: unknown): boolean =>
  err instanceof AiError && err.retryable;
