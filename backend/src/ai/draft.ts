/**
 * The drafting pass: `npm run draft`.
 *
 * This is the second of the three passes 0005_ai_drafting.sql describes, and the only one that
 * talks to a model:
 *
 *   npm run schedule   decides, and queues the template body with draft_status = 'pending' and a
 *                      short hold (deferred_until) so the send queue leaves it alone
 *   npm run draft      replaces the body with the model's, clears the hold          <- this file
 *   npm run email      sends whatever is there
 *
 * Everything about this file follows from one property, and it is worth stating before any of the
 * code: **the model can only improve a message that was going out anyway.** Every row this pass
 * touches already contains a complete, correct, deterministic message. So every failure here —
 * no key, cap reached, provider down, timeout, rubbish output, invalid input, the send winning the
 * race — has the same consequence, which is that the client gets the Phase 3 template on time. Not
 * one of them is an incident. That is what makes it safe to be strict about the guards, to refuse
 * to retry for long, and to bound the spend hard.
 *
 * Three consequences worth naming, because they look like carelessness and are not:
 *
 *  * **The hold is the retry budget.** A retryable failure leaves the row 'pending' with its hold
 *    untouched, so the next pass (five minutes later) tries again — until the hold expires, at
 *    which point the message is the queue's and this pass gives up rather than delaying it further.
 *    No attempt counter, no backoff table: the deadline the row already carries is the bound. The
 *    other half of that sentence is "the *next* pass": a pass attempts any given row at most once,
 *    or a rate-limited message would be retried in a tight loop until the pass limit ran out.
 *  * **Nothing here ever unlocks a send in flight.** Every terminal write requires the row to
 *    still be unsent *and* unclaimed (`send_attempts = 0`) before it clears `deferred_until`,
 *    because that column is also the send queue's lease. Clearing another worker's lease is how
 *    one reminder becomes two, which is the failure this product least tolerates.
 *  * **A model call is reserved before the request goes out and refunded only when the provider
 *    provably did no work.** Same rule, same reason, and nearly the same statement as the send
 *    quota. See usage.ts.
 *
 * The pass also runs the tenth chain — lead classification — for the reason that it is the other
 * thing the model is asked to do and this is the only process that is allowed to ask it. Keeping
 * every model call in one pass is what makes one rate limit, one timeout policy and one place to
 * look when a firm asks what the AI has been doing.
 */
import {
  and, asc, desc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql,
} from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { leads, messages, tenantCredentials, tenants } from '../db/schema.ts';
import type { AiConfig } from '../config.ts';
import { todayInTimezone } from '../domain/jobRuns.ts';
import type { TxRunner } from '../email/send.ts';
import { wrapClientBody } from '../schedule/templates.ts';
import { classifyLead, isRetryableAiError } from './classify.ts';
import { clientContextSummary, conversationWindow } from './context.ts';
import { vetModelBody } from './guards.ts';
import { prepare } from './kinds.ts';
import type { Prepared } from './kinds.ts';
import { supportReplyPrompt } from './prompts.ts';
import type { PromptBuild } from './prompts.ts';
import { AiError, isLoopback } from './provider.ts';
import type { Completer } from './provider.ts';
import { aiUsageToday, refundAiCall, reserveAiCall } from './usage.ts';

/**
 * How long a queued message is held back for this pass.
 *
 * Ten minutes, and the two bounds it sits between are both real. It has to be comfortably longer
 * than one drafting run plus the interval between runs, or the pass would routinely lose the race
 * to the queue and every message would go out as its template — the AI would appear to be off. And
 * it has to be short enough that nobody notices: a client who would have had a reminder at 9:00 has
 * it by 9:10, which no firm and no client can distinguish from on time, while an hour would be a
 * reminder arriving in the middle of a meeting instead of before it.
 */
export const DRAFT_HOLD_MS = 10 * 60_000;

/** Model calls to spend on classification in one pass, per tenant. */
const CLASSIFY_LIMIT = 20;

/**
 * Does this firm have a model at all — and therefore, may `enqueue` hold its mail back?
 *
 * Read at enqueue time rather than assumed, because getting it wrong is invisible in both
 * directions: assume yes and a firm with no key has every reminder held for ten minutes and then
 * left 'pending' in the drafting index for ever; assume no and a firm that is paying for a key
 * never gets a drafted message. So it is three cheap facts, and no decryption —
 *
 *   * `daily_ai_cap > 0`, which is the per-firm off switch (0005: "the 'no AI for this tenant'
 *     switch and it must write nothing");
 *   * an `ai_key` credential row, or a fallback key in the environment;
 *   * or a loopback base URL, which needs no key — the Ollama-on-the-same-VPS case.
 *
 * Existence of the credential row, not a successful decrypt. A key that turns out to be wrong is a
 * provider 401 on one message, recorded as 'failed', and the template goes out; a *missing* master
 * key here would instead throw before the scheduler had queued anything at all.
 */
export async function draftHoldForTenant(
  tx: Tx, tenantId: string, cfg: AiConfig,
): Promise<number | null> {
  const [tenant] = await tx.select({ cap: tenants.dailyAiCap }).from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant || tenant.cap === 0) return null;

  if (cfg.AI_API_KEY !== undefined || isLoopback(cfg.AI_BASE_URL)) return DRAFT_HOLD_MS;

  const [credential] = await tx.select({ kind: tenantCredentials.kind }).from(tenantCredentials)
    .where(and(
      eq(tenantCredentials.tenantId, tenantId),
      eq(tenantCredentials.kind, 'ai_key'),
    ));
  return credential ? DRAFT_HOLD_MS : null;
}

// ------------------------------------------------------------------ the report

/**
 * What happened to one row. Each one is a different thing to fix, which is the whole reason they
 * are not collapsed into success and failure:
 *
 *   drafted   the model's words are in the row
 *   skipped   the cap was reached, or a guard refused the output, or the input did not validate.
 *             The template goes out. Nothing is wrong with the system.
 *   retry     a transient provider failure inside the hold window; the next pass will try again
 *   failed    the provider refused, or refused twice past the hold. The template goes out.
 *   expired   the message was already sent, or is mid-send. The hold expired under load: the
 *             model was too slow, which is fixed by a faster model or a longer hold, and is a
 *             different problem from the model being wrong.
 */
export type DraftOutcome = 'drafted' | 'skipped' | 'capped' | 'retry' | 'failed' | 'expired';

export type DraftReport = {
  /** Rows claimed. */
  considered: number;
  drafted: number;
  skipped: number;
  retried: number;
  failed: number;
  expired: number;
  /** Leads given a requirement and an urgency. */
  classified: number;
  /** True when the daily AI cap stopped the pass. Not an error — see 0005. */
  capped: boolean;
  calls: number;
  cap: number;
};

const emptyReport = (cap: number): DraftReport => ({
  considered: 0, drafted: 0, skipped: 0, retried: 0, failed: 0, expired: 0,
  classified: 0, capped: false, calls: 0, cap,
});

export const draftReportLine = (r: DraftReport): string =>
  `considered ${r.considered}, drafted ${r.drafted}, skipped ${r.skipped}, retry ${r.retried}, `
  + `failed ${r.failed}, expired ${r.expired}, classified ${r.classified}, `
  + `calls ${r.calls}/${r.cap}${r.capped ? ' (CAP REACHED: templates went out)' : ''}`;

// ------------------------------------------------------------------ claiming a row

type ClaimedDraft = {
  id: string;
  contact: string;
  status: string;
  draftKind: string | null;
  draftInput: unknown;
  sendAttempts: number;
  deferredUntil: Date | null;
};

/**
 * Takes the oldest row that is mid-pipeline and marks it 'drafting'.
 *
 * The predicate is `pending`, or `drafting` whose hold has already passed — exactly the predicate
 * of `messages_draft_pending_idx`, so this is an index lookup over the handful of rows currently
 * in flight rather than a scan of every message the firm has ever sent. The second half is how a
 * row abandoned by a killed pass is recovered, and the hold is what makes it safe to recover
 * without a lease of its own: once the hold has passed the message is the queue's anyway, so a
 * second attempt cannot delay anything. Two passes overlapping there can both call the model for
 * one message, which costs one wasted call and can never produce a second email — the body update
 * at the end is conditional and the queue sends the row once.
 *
 * Rows whose message has already gone out are claimed too, deliberately. They are how the index
 * stays small: the pass marks them 'expired' rather than leaving them 'pending' for ever.
 *
 * `alreadyTried` is every row this pass has already had a go at, and excluding it is what makes
 * one attempt per row per pass true. Without it a retryable failure is an immediate loop: a
 * rate-limited row goes back to 'pending' with its hold intact, is the oldest pending row again,
 * and is claimed again — one message consuming the whole pass, and with it up to `limit` of the
 * firm's daily model calls, none of them refundable if the failure was a timeout. The retry belongs
 * to the *next* pass, five minutes later, which is what the hold is a budget for.
 */
async function claimNextDraft(
  tx: Tx, tenantId: string, now: Date, alreadyTried: string[],
): Promise<ClaimedDraft | null> {
  const mid = or(
    eq(messages.draftStatus, 'pending'),
    and(
      eq(messages.draftStatus, 'drafting'),
      or(isNull(messages.deferredUntil), lte(messages.deferredUntil, now)),
    ),
  );
  const fresh = alreadyTried.length === 0
    ? undefined
    : notInArray(messages.id, alreadyTried);

  const due = await tx.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.tenantId, tenantId), mid, fresh))
    .orderBy(asc(messages.createdAt))
    .limit(1);

  const id = due[0]?.id;
  if (!id) return null;

  const claimed = await tx.update(messages)
    .set({ draftStatus: 'drafting' })
    .where(and(eq(messages.tenantId, tenantId), eq(messages.id, id), mid))
    .returning({
      id: messages.id,
      contact: messages.contact,
      status: messages.status,
      draftKind: messages.draftKind,
      draftInput: messages.draftInput,
      sendAttempts: messages.sendAttempts,
      deferredUntil: messages.deferredUntil,
    });

  return claimed[0] ?? null;
}

type Terminal = {
  draftStatus: 'drafted' | 'skipped' | 'failed' | 'expired';
  error: string | null;
  /** Only for 'drafted': the wrapped body and the model that wrote it. */
  drafted?: { body: string; aiModel: string; at: Date };
};

/**
 * Writes the outcome, and only ever to a row this pass still owns.
 *
 * Three things are in that predicate and each one is a bug that would otherwise be invisible:
 *
 *   send_attempts = 0     clearing `deferred_until` is clearing the send queue's lease. Do it
 *                         while another worker is inside an SMTP dialogue and the row can be
 *                         claimed a second time, which either sends the reminder twice or —
 *                         because send.ts refuses a second claim — fails a message that was in
 *                         fact delivered.
 *   a sendable status     'sent' or 'failed' means the wording question is settled.
 *   draft_status =        the claim. A support reply the firm approved in the meantime has been
 *   'drafting'            taken out of the pipeline on purpose (see POST /v1/messages/:id/
 *                         approve), and overwriting the body a CA read and signed off is the one
 *                         thing this phase must never do.
 *
 * A row that failed the predicate gets 'expired' — and that write carries the claim in *its*
 * predicate too, so a row somebody else moved on is left exactly as they left it. Returns false
 * either way, which is the caller's signal to report 'expired' rather than what it was about to.
 */
async function finish(
  runTx: TxRunner, tenantId: string, id: string, outcome: Terminal,
): Promise<boolean> {
  const updated = await runTx((tx) => tx.update(messages)
    .set({
      draftStatus: outcome.draftStatus,
      error: outcome.error,
      // The hold is over either way: the row is the queue's now.
      deferredUntil: null,
      ...(outcome.drafted === undefined ? {} : {
        body: outcome.drafted.body,
        aiModel: outcome.drafted.aiModel,
        draftedAt: outcome.drafted.at,
      }),
    })
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.id, id),
      eq(messages.draftStatus, 'drafting'),
      inArray(messages.status, ['queued', 'draft']),
      eq(messages.sendAttempts, 0),
    ))
    .returning({ id: messages.id }));

  if (updated.length > 0) return true;

  await runTx((tx) => tx.update(messages)
    .set({
      draftStatus: 'expired',
      error: 'sent, being sent, or approved before the draft came back; the wording already in '
        + 'the row is what goes out',
    })
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.id, id),
      eq(messages.draftStatus, 'drafting'),
    )));
  return false;
}

/**
 * Leaves the row 'pending' with its hold intact, for the next pass.
 *
 * Carries the same claim predicate as finish(), and for the sharper version of the same reason:
 * without it, a provider timeout could put an approved support reply back into the drafting index
 * and hand a CA's signed-off wording to the model on the next pass.
 */
async function retryLater(
  runTx: TxRunner, tenantId: string, id: string, reason: string,
): Promise<void> {
  await runTx((tx) => tx.update(messages)
    .set({ draftStatus: 'pending', error: `transient: ${reason}` })
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.id, id),
      eq(messages.draftStatus, 'drafting'),
    )));
}

// ------------------------------------------------------------------ drafting one row

export type DraftContext = {
  tenantId: string;
  /** The tenant's own day, for the AI reservation. As send_quota does it. */
  usageDate: string;
  cap: number;
};

/**
 * The support reply's prompt, which is the one that cannot be built without the database.
 *
 * Two queries and both are required by the plan: the client's open items ("build the client
 * context summary from Postgres before every support reply") and the last twelve messages of this
 * conversation, keyed by tenant *and* contact.
 *
 * The last history turn is dropped when it is the client's, because it is the message being
 * answered: `question` is built from that same row, and supportReplyPrompt appends it as the final
 * user turn. Showing the model the same question twice is how a reply comes back answering the
 * copy with less context around it.
 */
async function supportPrompt(
  tx: Tx, tenantId: string, prepared: Prepared, contact: string,
  plan: { clientId: string; question: string },
): Promise<PromptBuild> {
  const context = await clientContextSummary(
    tx, tenantId, plan.clientId, prepared.firmName,
  );
  const window = await conversationWindow(tx, tenantId, contact);
  const history = window[window.length - 1]?.role === 'user' ? window.slice(0, -1) : window;
  return supportReplyPrompt(context.system, history, plan.question);
}

async function draftClaimed(
  runTx: TxRunner,
  completer: Completer,
  ctx: DraftContext,
  claimed: ClaimedDraft,
  now: Date,
  log?: (line: string) => void,
): Promise<DraftOutcome> {
  const label = `${claimed.id.slice(0, 8)} ${claimed.draftKind ?? '(no kind)'}`;

  // Already gone, or being sent right now. Recorded as expired and taken out of the index.
  if (!['queued', 'draft'].includes(claimed.status) || claimed.sendAttempts > 0) {
    await finish(runTx, ctx.tenantId, claimed.id, {
      draftStatus: 'expired',
      error: `already ${claimed.status}${claimed.sendAttempts > 0 ? ' and claimed for sending' : ''}`
        + ' when the drafting pass reached it',
    });
    return 'expired';
  }

  const result = prepare(claimed.draftKind ?? '', claimed.draftInput);
  if (!result.ok) {
    // The facts on the row cannot be read: written by an older build, or edited by hand during an
    // incident. Nothing is lost — the body rendered from those same facts is already in the row.
    log?.(`    skipped      ${label}: ${result.reason}`);
    await finish(runTx, ctx.tenantId, claimed.id, {
      draftStatus: 'skipped', error: result.reason,
    });
    return 'skipped';
  }
  const job = result.prepared;

  const reservation = await runTx((tx) =>
    reserveAiCall(tx, ctx.tenantId, ctx.usageDate, ctx.cap));
  if (!reservation.reserved) {
    const reason = `daily AI cap reached (${reservation.calls}/${reservation.cap}); `
      + 'the template wording went out';
    log?.(`    capped       ${label}`);
    await finish(runTx, ctx.tenantId, claimed.id, { draftStatus: 'skipped', error: reason });
    return 'capped';
  }

  let build: PromptBuild;
  try {
    const plan = job.prompt;
    build = plan.state === 'ready'
      ? plan.build
      : await runTx((tx) => supportPrompt(tx, ctx.tenantId, job, claimed.contact, plan));
  } catch (err) {
    // The grounding query failed — most often a client row that is gone. No tokens were spent.
    await runTx((tx) => refundAiCall(tx, ctx.tenantId, ctx.usageDate));
    const reason = `could not build the prompt: ${(err as Error).message}`;
    log?.(`    skipped      ${label}: ${reason}`);
    await finish(runTx, ctx.tenantId, claimed.id, { draftStatus: 'skipped', error: reason });
    return 'skipped';
  }

  let text: string;
  try {
    text = (await completer.complete({ messages: build.messages })).text;
  } catch (err) {
    if (err instanceof AiError && err.refundable) {
      await runTx((tx) => refundAiCall(tx, ctx.tenantId, ctx.usageDate));
    }
    const detail = (err as Error).message;

    // Within the hold, a transient failure is worth another pass; past it, the message is due and
    // waiting on us. This is the whole of the retry policy.
    const holdLeft = claimed.deferredUntil !== null && claimed.deferredUntil > now;
    if (isRetryableAiError(err) && holdLeft) {
      log?.(`    retry        ${label}: ${detail}`);
      await retryLater(runTx, ctx.tenantId, claimed.id, detail);
      return 'retry';
    }

    log?.(`    failed       ${label}: ${detail}`);
    await finish(runTx, ctx.tenantId, claimed.id, { draftStatus: 'failed', error: detail });
    return 'failed';
  }

  const vetted = vetModelBody(text, {
    // The same string the model was shown, not a reconstruction of it. prompts.ts explains why
    // that identity is what makes the claim checks sound.
    text: build.facts,
    money: job.money,
  });
  if (!vetted.ok) {
    log?.(`    rejected     ${label}: ${vetted.reason}`);
    await finish(runTx, ctx.tenantId, claimed.id, {
      draftStatus: 'skipped', error: `guard: ${vetted.reason}`,
    });
    return 'skipped';
  }

  const ok = await finish(runTx, ctx.tenantId, claimed.id, {
    draftStatus: 'drafted',
    error: null,
    drafted: {
      // The greeting and the sign-off are ours. Identical in shape to what the template produces,
      // so a client cannot tell the two paths apart.
      body: wrapClientBody(job.greeting, vetted.body, job.firmName),
      aiModel: completer.model,
      at: now,
    },
  });
  if (!ok) {
    log?.(`    expired      ${label}: sent before the draft came back`);
    return 'expired';
  }
  log?.(`    drafted      ${label}`);
  return 'drafted';
}

// ------------------------------------------------------------------ looking, without touching

export type PendingRow = {
  id: string;
  kind: string | null;
  contact: string;
  subject: string | null;
  status: string;
  draftStatus: string | null;
  deferredUntil: Date | null;
};

/** What the next pass would work on. For `--dry-run`: claims nothing, spends nothing. */
export async function listPendingDrafts(
  tx: Tx, tenantId: string, limit: number,
): Promise<PendingRow[]> {
  return tx.select({
    id: messages.id,
    kind: messages.draftKind,
    contact: messages.contact,
    subject: messages.subject,
    status: messages.status,
    draftStatus: messages.draftStatus,
    deferredUntil: messages.deferredUntil,
  }).from(messages)
    .where(and(
      eq(messages.tenantId, tenantId),
      inArray(messages.draftStatus, ['pending', 'drafting']),
    ))
    .orderBy(asc(messages.createdAt))
    .limit(limit);
}

export type Comparison = {
  id: string;
  kind: string;
  contact: string;
  subject: string;
  /** The deterministic message, re-rendered from the row's own facts. */
  template: string;
  /** What the model produced, wrapped as it would be sent, or null if nothing usable came back. */
  model: string | null;
  /** Why not, when `model` is null: a guard's reason or the provider's. */
  rejected: string | null;
};

/**
 * Template and model side by side, for the same message. Writes nothing.
 *
 * This is the phase's exit criterion made runnable — "side-by-side comparison against the
 * prototype for each message type, judged acceptable by a real CA" — and it is also what a firm
 * is shown before the AI is switched on for them. It works from `draft_kind` and `draft_input`
 * alone, so it can be run over messages that were sent weeks ago: the template is re-rendered
 * from the same facts the original was, which is exactly the property templates.ts exists to have.
 *
 * The model call is a real one and is charged against the daily cap, because the tokens are real.
 * It is not refunded on a rejection for the same reason.
 */
export async function compareDrafts(
  runTx: TxRunner,
  tenantId: string,
  completer: Completer,
  options: { limit?: number } = {},
): Promise<Comparison[]> {
  const limit = options.limit ?? 5;

  const rows = await runTx((tx) => tx.select({
    id: messages.id,
    kind: messages.draftKind,
    input: messages.draftInput,
    contact: messages.contact,
  }).from(messages)
    .where(and(
      eq(messages.tenantId, tenantId),
      eq(messages.direction, 'outbound'),
      isNotNull(messages.draftKind),
    ))
    // Newest first: the interesting comparison is against what the firm is sending now.
    .orderBy(desc(messages.createdAt))
    .limit(limit));

  const out: Comparison[] = [];
  for (const row of rows) {
    const result = prepare(row.kind ?? '', row.input);
    if (!result.ok) {
      out.push({
        id: row.id,
        kind: row.kind ?? '(none)',
        contact: row.contact,
        subject: '(unreadable input)',
        template: '',
        model: null,
        rejected: result.reason,
      });
      continue;
    }
    const job = result.prepared;
    const common = {
      id: row.id,
      kind: job.kind,
      contact: row.contact,
      subject: job.template.subject,
      template: job.template.body,
    };

    try {
      const plan = job.prompt;
      const build = plan.state === 'ready'
        ? plan.build
        : await runTx((tx) => supportPrompt(tx, tenantId, job, row.contact, plan));
      const text = (await completer.complete({ messages: build.messages })).text;
      const vetted = vetModelBody(text, { text: build.facts, money: job.money });
      out.push(vetted.ok
        ? {
          ...common,
          model: wrapClientBody(job.greeting, vetted.body, job.firmName),
          rejected: null,
        }
        : { ...common, model: null, rejected: `guard: ${vetted.reason}` });
    } catch (err) {
      out.push({ ...common, model: null, rejected: (err as Error).message });
    }
  }
  return out;
}

// ------------------------------------------------------------------ classification

type PendingLead = { id: string; enquiry: string };

/**
 * Leads nobody has read yet.
 *
 * `urgency IS NULL` is the marker, because it is the field only the classifier sets — a lead
 * arrives from receive.ts with the raw enquiry in `requirement` and nothing in `urgency`, and an
 * imported lead arrives with whatever the firm's own CSV said. Classification then rewrites
 * `requirement` as a short label and fills `urgency` in, so the row leaves this set once and is
 * never reconsidered.
 *
 * Restricted to the two open statuses: a lead that has been won or cold-closed is not one anybody
 * needs sorted by urgency any more, and spending a model call on it would be spending a firm's
 * budget on tidying history.
 */
async function pendingClassifications(
  tx: Tx, tenantId: string, limit: number,
): Promise<PendingLead[]> {
  const rows = await tx.select({
    id: leads.id,
    requirement: leads.requirement,
    notes: leads.notes,
  }).from(leads)
    .where(and(
      eq(leads.tenantId, tenantId),
      inArray(leads.status, ['new', 'qualifying']),
      isNull(leads.urgency),
      sql`coalesce(${leads.requirement}, '') <> ''`,
    ))
    .orderBy(asc(leads.createdAt))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    // The subject line lives in `notes` for a lead created from an email, and it is often the
    // clearest statement of what they want ("Subject: GST registration for new firm").
    enquiry: [row.notes, row.requirement].filter((part) => part).join('\n\n'),
  }));
}

/**
 * The tenth chain. Enrichment, and treated as such throughout.
 *
 * `classifyLead` cannot throw for a bad response — it returns 'Unclear'/'unclear', meaning the
 * enquiry was read and did not say — so the only failures here are provider failures, and those
 * leave the row exactly as it was for the next pass. No lead is ever gated on having been
 * classified and no email says anything different because of one.
 *
 * That 'unclear' has to be a word the column accepts, and 0006 is the migration that made it one.
 * The alternative — writing NULL when the answer is unreadable — would leave the lead in the scan
 * below for ever, re-read once a pass, at the firm's expense, for the same answer every time.
 */
async function classifyPending(
  runTx: TxRunner,
  completer: Completer,
  ctx: DraftContext,
  report: DraftReport,
  limit: number,
  log?: (line: string) => void,
): Promise<void> {
  const pending = await runTx((tx) => pendingClassifications(tx, ctx.tenantId, limit));

  for (const lead of pending) {
    const reservation = await runTx((tx) =>
      reserveAiCall(tx, ctx.tenantId, ctx.usageDate, ctx.cap));
    if (!reservation.reserved) {
      report.capped = true;
      return;
    }

    try {
      const classification = await classifyLead(completer, lead.enquiry);
      await runTx((tx) => tx.update(leads)
        .set({ requirement: classification.requirement, urgency: classification.urgency })
        .where(and(eq(leads.tenantId, ctx.tenantId), eq(leads.id, lead.id))));
      report.classified++;
      log?.(`    classified   ${lead.id.slice(0, 8)}: ${classification.requirement} `
        + `/ ${classification.urgency}`);
    } catch (err) {
      if (err instanceof AiError && err.refundable) {
        await runTx((tx) => refundAiCall(tx, ctx.tenantId, ctx.usageDate));
      }
      // Left unclassified on purpose: the row is unchanged, so the next pass picks it up again.
      log?.(`    unclassified ${lead.id.slice(0, 8)}: ${(err as Error).message}`);
      if (!isRetryableAiError(err)) return;
    }
  }
}

// ------------------------------------------------------------------ the pass

export type DraftOptions = {
  /** Rows to draft in one pass. Classification is bounded separately and more tightly. */
  limit?: number;
  now?: Date;
  /** Skip the tenth chain. `--no-classify`, for a pass that must only work the queue. */
  classify?: boolean;
  log?: (line: string) => void;
};

/**
 * One drafting pass for one tenant.
 *
 * Each step is its own short transaction, as in drainQueue and for the same two reasons: holding
 * one open across a model request would park an idle-in-transaction connection for the whole
 * timeout, and it would hide the AI reservation from every other worker until the request
 * finished, which defeats the point of making the reservation atomic.
 */
export async function draftPass(
  runTx: TxRunner,
  tenantId: string,
  completer: Completer,
  options: DraftOptions = {},
): Promise<DraftReport> {
  const limit = options.limit ?? 100;

  const context = await runTx(async (tx) => {
    const [tenant] = await tx
      .select({ timezone: tenants.timezone, cap: tenants.dailyAiCap })
      .from(tenants).where(eq(tenants.id, tenantId));
    if (!tenant) {
      throw new Error(`no such tenant, or not visible in this transaction: ${tenantId}`);
    }
    return {
      tenantId,
      cap: tenant.cap,
      usageDate: await todayInTimezone(tx, tenant.timezone),
    } satisfies DraftContext;
  });

  const report = emptyReport(context.cap);

  // One attempt per row per pass. Every terminal outcome takes a row out of the pending set by
  // itself, so in practice this is about the one outcome that does not — 'retry', which puts the
  // row back exactly as it found it. Holding the list rather than special-casing that outcome is
  // the version that stays true if a later outcome does the same thing.
  const tried: string[] = [];

  for (let n = 0; n < limit; n++) {
    const now = options.now ?? new Date();
    const claimed = await runTx((tx) => claimNextDraft(tx, tenantId, now, tried));
    if (!claimed) break;
    tried.push(claimed.id);
    report.considered++;

    const outcome = await draftClaimed(runTx, completer, context, claimed, now, options.log);
    switch (outcome) {
      case 'drafted': report.drafted++; break;
      case 'skipped': report.skipped++; break;
      case 'retry': report.retried++; break;
      case 'failed': report.failed++; break;
      case 'expired': report.expired++; break;
      case 'capped': report.skipped++; report.capped = true; break;
    }

    // Nothing frees AI budget before midnight, so there is no point claiming the rest of the
    // queue only to mark every row 'skipped' — and a row marked 'skipped' has lost its chance at
    // better wording for the sake of a report line.
    if (outcome === 'capped') break;
  }

  if (options.classify !== false && !report.capped) {
    await classifyPending(runTx, completer, context, report, CLASSIFY_LIMIT, options.log);
  }

  // Read back rather than counted up as we went: `ai_usage` is what the tenant was actually
  // charged, refunds included, and it is also the number the cap is enforced against.
  const spent = await runTx((tx) => aiUsageToday(tx, tenantId, context.usageDate));
  report.calls = spent.calls;

  return report;
}
