/**
 * What stands between a language model and a client's inbox.
 *
 * The premise of this file is that a prompt is not a control. "Never invent a due date" is in
 * every prompt in prompts.ts and it is worth having there — it lowers the rate — but a rate is
 * not a guarantee, and the thing being guaranteed is that a Chartered Accountant's clients are
 * never told a date, an amount or a rate that their own file does not contain. So every claim the
 * model could make that a client might act on is checked here, in code, against the exact facts
 * the model was shown, and a body that fails any check is discarded in favour of the deterministic
 * template that is already sitting in the row.
 *
 * Which is what makes the checks affordable. There is no cost to being strict: a false rejection
 * sends the Phase 3 template, on time, and the only loss is nicer wording. A false acceptance is
 * a firm telling a client their GST is due on the wrong date. The asymmetry is enormous, so every
 * judgement call in this file goes the same way — reject, and record why.
 *
 * Three families of check, in the order they run:
 *
 *   cleanModelBody   what to forgive. Fences, "Here's the email:", a greeting and a sign-off the
 *                    model added anyway. All cosmetic, all deterministic to remove, and all of
 *                    them would otherwise reject bodies that are perfectly good underneath.
 *   shape            length, placeholders, leaked instructions, model self-talk, quoted threads.
 *   claims           dates, money, percentages, URLs and email addresses — every one of them
 *                    must already appear in the facts.
 *
 * The claim checks are subset tests, and they are deliberately blunt: the body may contain fewer
 * facts than it was given, never more. That rejects "your filing is due on 30 September" when the
 * date is the 25th, and it also rejects "we have not received your Form 16" when the document is
 * a sales register — the second only if the invented noun carries a date or a figure, which is
 * the honest limit of a mechanical check and the reason a support reply still waits for a human.
 */

/** Below this, the model has not written an email. A 2-line thank-you clears it comfortably. */
export const MIN_BODY_CHARS = 60;
/** Above this it is not the 3-to-6-line message that was asked for. */
export const MAX_BODY_CHARS = 1_600;
export const MAX_BODY_LINES = 16;

// ------------------------------------------------------------------ cleaning

const FENCE = /^\s*```[a-z]*\s*$/i;

/** "Here is the draft:", "Sure! Below is the email:" — a whole line of the model talking to us. */
const PREAMBLE = /^(sure|certainly|of course|here('s| is| are)|below is|draft|body|email|response)\b[^.!?]*:\s*$/i;

const SUBJECT_LINE = /^(subject|re|to|from|cc)\s*:/i;

const GREETING = /^(dear|dearest|hi|hello|hey|respected|greetings)\b[^.!?]{0,60}[,:]?\s*$/i;

/**
 * A sign-off line, stripped from the end only.
 *
 * Anchored end-to-end on purpose: "Thank you," is a sign-off, "Thank you for sending the sales
 * register." is a sentence in the body and must survive. The firm-name shapes are here because a
 * model that has been told the firm's name will sign with it, and the real sign-off is appended
 * afterwards — leaving it would put the firm's name in twice.
 */
const SIGN_OFF = new RegExp(
  '^(?:'
  + 'thanks|thank you|thanking you|many thanks|regards|warm regards|best regards|kind regards|'
  + 'best|sincerely|yours (?:faithfully|sincerely|truly)|cheers|'
  + 'team\\b.*|for\\s+[A-Z].*|'
  + '.*(?:LLP|& Co\\.?|and Co\\.?|Associates|Chartered Accountants)'
  + ')[,.!]?$',
  'i',
);

const stripMarkdown = (text: string): string => text
  .replace(/\*\*(.+?)\*\*/gs, '$1')
  .replace(/__(.+?)__/gs, '$1')
  .replace(/(^|\s)\*(\S(?:.*?\S)?)\*(?=\s|[.,;:!?]|$)/gs, '$1$2')
  .replace(/`{1,3}([^`]+)`{1,3}/gs, '$1')
  .replace(/^#{1,6}\s*/gm, '')
  .replace(/^\s*[*•‣▪]\s+/gm, '- ');

/**
 * The completion, reduced to the paragraphs we asked for.
 *
 * Pure and total: it never throws and it never inspects the facts. Everything removed here is
 * something we add back ourselves (the greeting, the sign-off) or something that was never
 * content (a fence, a preamble). Nothing that could carry a claim is touched — that is the next
 * function's job, and it must see every word the model wrote.
 */
export function cleanModelBody(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n').trim();

  // Whole-body quotes: models wrap emails in them when the prompt says "return the body".
  if (/^["'“”']/.test(text) && /["'“”']$/.test(text)) text = text.slice(1, -1).trim();

  let bodyLines = stripMarkdown(text)
    .split('\n')
    .filter((line) => !FENCE.test(line))
    .map((line) => line.replace(/[ \t]+$/, ''));

  // Leading noise, in whatever order it arrived: preamble, headers, greeting, blank lines.
  while (bodyLines.length > 0) {
    const first = bodyLines[0]!.trim();
    if (first === '' || PREAMBLE.test(first) || SUBJECT_LINE.test(first) || GREETING.test(first)) {
      bodyLines.shift();
      continue;
    }
    break;
  }

  // Trailing sign-off block. Removed line by line so "Regards,\nTeam Sharma & Co." both go.
  while (bodyLines.length > 0) {
    const last = bodyLines[bodyLines.length - 1]!.trim();
    if (last === '' || SIGN_OFF.test(last)) {
      bodyLines.pop();
      continue;
    }
    break;
  }

  bodyLines = bodyLines.map((line) => (line.trim() === '' ? '' : line));
  return bodyLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ------------------------------------------------------------------ dates

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_NAMES = Object.keys(MONTHS).join('|');

/**
 * A date as written, normalised. `null` means the writing did not say.
 *
 * A month is always present, which is what keeps "FY 2026-27", "Section 44AB" and a bare year out
 * of the date set. `y: null` is "25th September" — legitimate, and checkable, because it still
 * pins a day.
 */
export type DateToken = { y: number | null; m: number; d: number | null };

const fullYear = (n: number): number => (n < 100 ? 2000 + n : n);

const PATTERNS: { re: RegExp; read: (m: RegExpMatchArray) => DateToken[] }[] = [
  // 2026-09-20, 2026/09/20
  {
    re: /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/g,
    read: (m) => [{ y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }],
  },
  // 20/09/2026, 20-09-26, 09/20/2026. Both readings are kept: an unqualified numeric date is
  // genuinely ambiguous, and accepting either reading only ever matches a date we supplied.
  {
    re: /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/g,
    read: (m) => [
      { y: fullYear(Number(m[3])), m: Number(m[2]), d: Number(m[1]) },
      { y: fullYear(Number(m[3])), m: Number(m[1]), d: Number(m[2]) },
    ],
  },
  // 20 September 2026, 20th Sept, 20 Sep 26
  {
    re: new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES})\\b\\.?,?\\s*(\\d{2,4})?`, 'gi',
    ),
    read: (m) => [{
      y: m[3] === undefined ? null : fullYear(Number(m[3])),
      m: MONTHS[m[2]!.toLowerCase()]!,
      d: Number(m[1]),
    }],
  },
  // September 20, 2026 / September 20th / September 2026
  {
    re: new RegExp(
      `\\b(${MONTH_NAMES})\\b\\.?\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?,?\\s*)?(\\d{4})?`, 'gi',
    ),
    read: (m) => {
      const day = m[2] === undefined ? null : Number(m[2]);
      const year = m[3] === undefined ? null : Number(m[3]);
      // "September" on its own is not a date claim; it needs a day or a year to be one.
      if (day === null && year === null) return [];
      return [{ y: year, m: MONTHS[m[1]!.toLowerCase()]!, d: day }];
    },
  },
];

const plausible = (t: DateToken): boolean =>
  t.m >= 1 && t.m <= 12 && (t.d === null || (t.d >= 1 && t.d <= 31))
  && (t.y === null || (t.y >= 2000 && t.y <= 2100));

/** Every date the text states, in every reading. Order is not meaningful. */
export function extractDates(text: string): DateToken[] {
  const found: DateToken[] = [];
  for (const { re, read } of PATTERNS) {
    for (const match of text.matchAll(re)) {
      for (const token of read(match)) if (plausible(token)) found.push(token);
    }
  }
  return found;
}

/**
 * Is a date the body states supported by a date the facts state?
 *
 * The asymmetry is the point. A component the body leaves out is not a claim, so it is free:
 * "September 2026" is true of a filing due on 2026-09-25. A component the body *states* must
 * match, and a component the facts leave out cannot support one the body supplies — which is what
 * stops "20 September 2026" passing on the strength of a `Period: September 2026` fact.
 */
const supports = (fact: DateToken, claim: DateToken): boolean =>
  claim.m === fact.m
  && (claim.d === null || claim.d === fact.d)
  && (claim.y === null || claim.y === fact.y);

// ------------------------------------------------------------------ money and percentages

/**
 * A figure a client could act on.
 *
 * Three shapes, and each requires a positive signal that this is money: a currency marker, comma
 * grouping (lakh-style `1,50,000` included), or exactly two decimal places. A bare small integer
 * is not money, which is what lets "3 days overdue", "2 reminders" and "Form 16" through — they
 * are not figures anyone pays.
 */
const MONEY = new RegExp(
  '(?:(?:₹|rs\\.?|inr|usd|us\\$|\\$)\\s*(\\d[\\d,]*(?:\\.\\d+)?))'
  + '|(\\b\\d{1,3}(?:,\\d{2,3})+(?:\\.\\d+)?\\b)'
  + '|(\\b\\d+\\.\\d{2}\\b)',
  'gi',
);

const CURRENCY_WORD = /(?:₹|\brs\.?\b|\binr\b|\busd\b|\bus\$|\$)/i;

/** Amounts the text states, as numbers. `15,000.00`, `₹15000` and `INR 15000.00` all give 15000. */
export function extractAmounts(text: string): number[] {
  const found: number[] = [];
  for (const match of text.matchAll(MONEY)) {
    const digits = match[1] ?? match[2] ?? match[3];
    if (digits === undefined) continue;
    const value = Number(digits.replace(/,/g, ''));
    if (Number.isFinite(value)) found.push(value);
  }
  return found;
}

/** `18%`, `1.5 per cent`. Never in the facts, so in practice: any of these rejects the body. */
const PERCENT = /\b\d+(?:\.\d+)?\s*(?:%|per\s*cent|percent)/gi;

const extractPercents = (text: string): string[] =>
  [...text.matchAll(PERCENT)].map((m) => m[0].replace(/\s+/g, '').toLowerCase());

const URL = /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/gi;

// ------------------------------------------------------------------ shape

/**
 * Things a body must never contain, each with the reason that goes in `messages.error`.
 *
 * The self-talk patterns matter more than they look. A model that has decided it cannot help
 * writes a fluent, polite paragraph about being an AI assistant, and that paragraph passes every
 * length and claim check — it contains no dates and no money. It is also the single worst thing
 * this system could send from a firm's address.
 */
const FORBIDDEN: { re: RegExp; reason: string }[] = [
  { re: /\{\{|\}\}|<%|%>/, reason: 'unrendered template placeholder' },
  {
    re: /\[(?:insert|your|client|firm|name|amount|date|document|x+)\b[^\]]*\]/i,
    reason: 'placeholder in square brackets',
  },
  { re: /\b(?:PLACEHOLDER|TBD|TODO|XXXX|LOREM IPSUM)\b/i, reason: 'placeholder text' },
  {
    re: /\bas an? (?:ai|artificial intelligence|language model)\b|\bi am an? ai\b|\blanguage model\b/i,
    reason: 'model self-reference',
  },
  {
    re: /\bi (?:cannot|can't|am unable to|do not have access)\b|\bi'?m sorry,? but\b/i,
    reason: 'model refusal',
  },
  { re: /^\s*>/m, reason: 'quoted message text' },
  { re: /^On .{4,80}\bwrote:\s*$/mi, reason: 'quoted message header' },
  { re: /^(?:subject|re|from|to)\s*:/mi, reason: 'email header inside the body' },
  { re: /\b(?:dear|hi|hello)\b[^\n.!?]{0,40},\s*$/mi, reason: 'second greeting inside the body' },
  { re: /\bhere(?:'s| is) (?:the|a|your) (?:draft|email|message|response)\b/i, reason: 'preamble' },
  { re: /\b(?:note|disclaimer|instruction)s? (?:to|for) (?:the )?(?:user|editor|reviewer)\b/i,
    reason: 'model commentary' },
];

/** Money is either checked against the facts, or not permitted to appear at all. */
export type MoneyPolicy = 'checked' | 'forbidden';

export type GuardFacts = {
  /** Verbatim, from PromptBuild.facts. Every claim check reads its allowed set out of this. */
  text: string;
  money: MoneyPolicy;
};

/** Fee talk with a number in the same sentence. "Our fees depend on scope" stays legitimate. */
const FEE_SENTENCE = /[^.!?\n]*\b(?:fee|fees|charges?|charged|cost|costs|price|pricing|quotation|rate)\b[^.!?\n]*\d[^.!?\n]*/i;

/**
 * The verdict on a cleaned body: `null` to send it, or the reason it was refused.
 *
 * The reason is written to `messages.error` and read by a person deciding whether the AI is
 * earning its keep, so each one names the specific thing found rather than "guard failed" —
 * "states a date not in the facts: 30 September" is actionable, a boolean is not.
 */
export function checkBody(body: string, facts: GuardFacts): string | null {
  if (body === '') return 'empty after cleaning';
  if (body.length < MIN_BODY_CHARS) return `too short (${body.length} chars)`;
  if (body.length > MAX_BODY_CHARS) return `too long (${body.length} chars)`;

  const lineCount = body.split('\n').filter((l) => l.trim() !== '').length;
  if (lineCount > MAX_BODY_LINES) return `too many lines (${lineCount})`;

  for (const { re, reason } of FORBIDDEN) if (re.test(body)) return reason;

  const factDates = extractDates(facts.text);
  for (const claim of extractDates(body)) {
    if (!factDates.some((fact) => supports(fact, claim))) {
      const written = `${claim.d ?? '??'}/${claim.m}/${claim.y ?? '????'}`;
      return `states a date not in the facts: ${written}`;
    }
  }

  for (const percent of extractPercents(body)) {
    if (!extractPercents(facts.text).includes(percent)) {
      return `states a rate not in the facts: ${percent}`;
    }
  }

  if (facts.money === 'forbidden') {
    if (CURRENCY_WORD.test(body)) return 'mentions money in a message that must not';
    if (extractAmounts(body).length > 0) return 'quotes a figure in a message that must not';
    const fee = body.match(FEE_SENTENCE);
    if (fee !== null) return `quotes a fee: ${fee[0].trim().slice(0, 80)}`;
  } else {
    const factAmounts = extractAmounts(facts.text);
    for (const amount of extractAmounts(body)) {
      if (!factAmounts.some((known) => Math.abs(known - amount) < 0.005)) {
        return `states an amount not in the facts: ${amount}`;
      }
    }
  }

  // A web address or a mailbox the firm never gave out. Invented ones are indistinguishable from
  // phishing to the client who clicks, and they are sent from the firm's own domain.
  for (const url of body.match(URL) ?? []) {
    if (!facts.text.includes(url)) return `states a link not in the facts: ${url.slice(0, 60)}`;
  }
  for (const email of body.match(EMAIL) ?? []) {
    if (!facts.text.toLowerCase().includes(email.toLowerCase())) {
      return `states an email address not in the facts: ${email.slice(0, 60)}`;
    }
  }

  return null;
}

export type Vetted = { ok: true; body: string } | { ok: false; reason: string };

/**
 * Clean, then check. The only entry point drafting uses.
 *
 * Both halves in one call because they are one decision, and because the body that gets checked
 * must be byte-for-byte the body that gets sent — a clean-then-check that returned the raw string
 * would leave room for the sent text to differ from the vetted text, which is the whole bug class
 * this file exists to close.
 */
export function vetModelBody(raw: string, facts: GuardFacts): Vetted {
  const body = cleanModelBody(raw);
  const reason = checkBody(body, facts);
  return reason === null ? { ok: true, body } : { ok: false, reason };
}
