/**
 * The drafting pass against a real database, and every way it is allowed to lose.
 *
 * One property holds this phase together: the model can only improve a message that was going out
 * anyway. Every row the pass touches already contains a complete, correct template, so the whole
 * design question is not "does the model write well" — that is what `--compare` and a partner's
 * judgement are for — but "when the model fails, does the client still get their reminder, once, on
 * time, with the words the firm wrote". So most of this file is failures: the cap reached, a guard
 * refusing the output, the provider down, the input unreadable, and the two races.
 *
 * The races are the reason this file needs Postgres rather than a fake. Both of them are decided by
 * a WHERE clause and nothing else:
 *
 *   the send won        the queue leased the row while the model was thinking. `deferred_until` is
 *                       that lease, so a pass that cleared it would let a second worker claim a
 *                       message already inside an SMTP dialogue — one reminder becoming two, which
 *                       is the failure this product least tolerates.
 *   the CA won          somebody pressed approve on a support reply while the model was thinking.
 *                       Overwriting a body a Chartered Accountant read and signed off is the one
 *                       thing this phase must never do.
 *
 * Both are provoked here for real, by doing the competing write from inside the fake model's
 * `complete()` — which is exactly when it happens in production, and is a window no test that
 * mocked the database could open.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { closePools, withAdmin, withTenant, type Tx } from '../../src/db/client.ts';
import { aiUsage, clients, leads, messages, tenants } from '../../src/db/schema.ts';
import { loadAiConfig } from '../../src/config.ts';
import {
  DRAFT_HOLD_MS, draftHoldForTenant, draftPass, draftReportLine, listPendingDrafts,
} from '../../src/ai/draft.ts';
import { aiUsageToday } from '../../src/ai/usage.ts';
import { AiError, type Completer, type CompletionRequest } from '../../src/ai/provider.ts';
import { enqueue, type TxRunner } from '../../src/email/send.ts';
import {
  complianceReminderDraft, supportAckDraft, wrapClientBody,
} from '../../src/schedule/templates.ts';
import { todayInTimezone } from '../../src/domain/jobRuns.ts';
import { putCredential } from '../../src/vault/vault.ts';
import { createTestTenant, dbSkip, dropTestTenant, testMasterKey } from './helpers.ts';

/** The facts every test in this file reminds a client about. */
const FACTS = {
  clientName: 'Sunrise Traders',
  filingType: 'GSTR-3B',
  period: 'Aug 2026',
  dueDate: '2026-09-20',
  stage: 'reminder_3d',
  daysOverdue: 0,
};

/**
 * A body the guards will accept: every date in it is the one the model was given.
 *
 * Deliberately not the template's wording, so an assertion that the row changed cannot pass by
 * accident, and deliberately without a greeting or a sign-off, because those are ours to add.
 */
const GOOD_BODY = 'This is a reminder that your GSTR-3B for Aug 2026 must be filed by '
  + '2026-09-20. Kindly send the purchase and sales registers so we can complete the filing '
  + 'well before the due date.';

/** The same message with a date the firm never gave it. One digit, and it must not be sent. */
const INVENTED_DATE_BODY = GOOD_BODY.replace('2026-09-20', '2026-09-30');

/**
 * A body that states nothing at all, so it passes the guards against any fact block.
 *
 * For the support-reply tests, whose facts are whatever this client's file happens to contain: a
 * body making a claim would be refused for the wrong reason and the race under test would never be
 * reached.
 */
const SAFE_BODY = 'Thank you for writing in. We have noted your query and a Chartered Accountant '
  + 'from the team will review your file and revert to you shortly.';

type FakeModel = Completer & {
  calls: CompletionRequest[];
  /** Runs inside `complete()`, before the answer comes back. This is how a race is provoked. */
  duringCall?: () => Promise<void>;
};

const modelReturning = (text: string): FakeModel => {
  const model: FakeModel = {
    model: 'fake-model-1',
    calls: [],
    async complete(req: CompletionRequest) {
      model.calls.push(req);
      if (model.duringCall) await model.duringCall();
      return { text, model: 'fake-model-1', promptTokens: 200, completionTokens: 60 };
    },
  };
  return model;
};

/**
 * A model that answers each row with a body that is true of *that* row's facts.
 *
 * GOOD_BODY names Aug 2026, so handing it back for a reminder about Jul 2026 is a body stating a
 * month the facts do not — which the guards refuse, correctly and per row. A queue of reminders
 * about three periods therefore needs three answers, and reading the period back out of the prompt
 * is what keeps this fake honest about which row it is answering.
 */
const modelEchoingFacts = (): FakeModel => {
  const model: FakeModel = {
    model: 'fake-model-1',
    calls: [],
    async complete(req: CompletionRequest) {
      model.calls.push(req);
      const facts = req.messages[1]!.content;
      const period = /- Period: (.+)/.exec(facts)?.[1] ?? FACTS.period;
      const due = /- Due date: (.+)/.exec(facts)?.[1] ?? FACTS.dueDate;
      if (model.duringCall) await model.duringCall();
      return {
        text: `This is a reminder that your ${FACTS.filingType} for ${period} must be filed by `
          + `${due}. Kindly send the purchase and sales registers so we can complete the filing `
          + 'well before the due date.',
        model: 'fake-model-1',
        promptTokens: 200,
        completionTokens: 60,
      };
    },
  };
  return model;
};

const modelFailing = (err: unknown): FakeModel => {
  const model: FakeModel = {
    model: 'fake-model-1',
    calls: [],
    async complete(req: CompletionRequest) {
      model.calls.push(req);
      if (model.duringCall) await model.duringCall();
      throw err;
    },
  };
  return model;
};

describe('the drafting pass', { skip: dbSkip }, () => {
  const firms: Record<'a' | 'b', { id: string; firmName: string; runTx: TxRunner }> =
    Object.create(null);

  const setUp = async (key: 'a' | 'b'): Promise<void> => {
    const id = await createTestTenant(`draft-${key}`);
    const [row] = await withAdmin(`read tenant ${key}`, (tx) =>
      tx.select({ firmName: tenants.firmName }).from(tenants).where(eq(tenants.id, id)));
    firms[key] = { id, firmName: row!.firmName, runTx: (fn) => withTenant(id, fn) };
  };

  before(async () => {
    await setUp('a');
    await setUp('b');
  });

  after(async () => {
    for (const firm of Object.values(firms)) await dropTestTenant(firm.id);
    await closePools();
  });

  /** The tenant's own day, which is the day `ai_usage` is keyed by. */
  const usageDate = (key: 'a' | 'b'): Promise<string> =>
    firms[key].runTx((tx) => todayInTimezone(tx, 'Asia/Kolkata'));

  const setCap = (key: 'a' | 'b', cap: number) =>
    withAdmin(`set ai cap ${key}`, (tx) => tx.update(tenants)
      .set({ dailyAiCap: cap }).where(eq(tenants.id, firms[key].id)));

  const reset = async (key: 'a' | 'b', cap = 200): Promise<void> => {
    await withAdmin(`clear draft state ${key}`, async (tx) => {
      await tx.delete(messages).where(eq(messages.tenantId, firms[key].id));
      await tx.delete(leads).where(eq(leads.tenantId, firms[key].id));
      await tx.delete(clients).where(eq(clients.tenantId, firms[key].id));
      await tx.delete(aiUsage).where(eq(aiUsage.tenantId, firms[key].id));
    });
    await setCap(key, cap);
  };

  /**
   * A queued compliance reminder, enrolled in the drafting pipeline exactly as the scheduler
   * enrols one: the template body in the row, the facts in `draft_input`, and a ten-minute hold.
   */
  const queueReminder = async (key: 'a' | 'b', overrides: Partial<typeof FACTS> = {}) => {
    const firm = firms[key];
    const draft = complianceReminderDraft({ firmName: firm.firmName, ...FACTS, ...overrides });
    assert.notEqual(draft.ai, undefined, 'the template no longer carries its own facts');
    const result = await firm.runTx((tx) => enqueue(tx, firm.id, {
      contact: 'accounts@sunrise.test.invalid',
      subject: draft.subject,
      body: draft.body,
      entityRef: 'compliance:test',
      ai: draft.ai!,
      draftHoldMs: DRAFT_HOLD_MS,
    }));
    if (!result.queued) assert.fail(`could not queue: ${result.reason}`);
    return { id: result.id, template: draft.body, greeting: `Dear ${FACTS.clientName},` };
  };

  /** A client on file, for the one message kind whose prompt is read out of Postgres. */
  const addClient = async (key: 'a' | 'b'): Promise<string> => {
    const suffix = randomUUID().slice(0, 8);
    const [row] = await firms[key].runTx((tx) => tx.insert(clients).values({
      tenantId: firms[key].id,
      clientRef: `C-${suffix}`,
      name: FACTS.clientName,
      email: `accounts-${suffix}@sunrise.test.invalid`,
    }).returning({ id: clients.id }));
    return row!.id;
  };

  const rowOf = async (key: 'a' | 'b', id: string) => {
    const [row] = await firms[key].runTx((tx: Tx) => tx.select().from(messages)
      .where(and(eq(messages.tenantId, firms[key].id), eq(messages.id, id))));
    assert.notEqual(row, undefined, 'the message row disappeared');
    return row!;
  };

  const callsToday = async (key: 'a' | 'b'): Promise<number> => {
    const date = await usageDate(key);
    const usage = await firms[key].runTx((tx) => aiUsageToday(tx, firms[key].id, date));
    return usage.calls;
  };

  describe('when the model does its job', () => {
    it('puts the model\'s words in the row, wrapped exactly as a template would be', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      const model = modelReturning(GOOD_BODY);

      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.considered, 1);
      assert.equal(report.drafted, 1);
      assert.equal(report.capped, false);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'drafted');
      assert.equal(row.error, null);
      assert.equal(row.aiModel, 'fake-model-1');
      assert.notEqual(row.draftedAt, null);
      assert.equal(
        row.body, wrapClientBody(queued.greeting, GOOD_BODY, firms.a.firmName),
        'the AI path must produce the same envelope as the template path',
      );
      assert.equal(row.body!.startsWith(queued.greeting), true);
      assert.match(row.body!, new RegExp(`Team ${firms.a.firmName}$`));
      // The hold is over: the queue may have the row now.
      assert.equal(row.deferredUntil, null);
      assert.equal(row.status, 'queued');
      assert.equal(await callsToday('a'), 1);
    });

    it('shows the model the facts from the row, not the row as it stands now', async () => {
      await reset('a');
      await queueReminder('a');
      const model = modelReturning(GOOD_BODY);
      await draftPass(firms.a.runTx, firms.a.id, model);

      assert.equal(model.calls.length, 1);
      const user = model.calls[0]!.messages[1]!.content;
      assert.match(user, /- Due date: 2026-09-20/);
      assert.match(user, /- Filing: GSTR-3B/);
    });

    it('leaves nothing in the pending index for the next pass to find', async () => {
      await reset('a');
      await queueReminder('a');
      await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY));

      const pending = await firms.a.runTx((tx) => listPendingDrafts(tx, firms.a.id, 10));
      assert.deepEqual(pending, []);
    });

    it('drafts a whole queue in one pass, and reports what it spent', async () => {
      await reset('a');
      const queued = [
        await queueReminder('a'),
        await queueReminder('a', { period: 'Jul 2026' }),
        await queueReminder('a', { period: 'Jun 2026' }),
      ];

      const model = modelEchoingFacts();
      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.considered, 3);
      assert.equal(report.drafted, 3);
      assert.equal(report.calls, 3);
      assert.equal(report.cap, 200);
      assert.equal(model.calls.length, 3, 'one call per row, and no row attempted twice');

      // Each row was drafted from its own facts, which is the property that makes a queue safe to
      // work in one pass: a body true of the row before it is not true of this one.
      for (const [n, period] of ['Aug 2026', 'Jul 2026', 'Jun 2026'].entries()) {
        const row = await rowOf('a', queued[n]!.id);
        assert.equal(row.draftStatus, 'drafted', period);
        assert.match(row.body!, new RegExp(`for ${period} must be filed`), period);
      }
    });
  });

  describe('when the guards refuse the output', () => {
    it('keeps the template, records the reason, and lets the message go out on time', async () => {
      await reset('a');
      const queued = await queueReminder('a');

      const report = await draftPass(firms.a.runTx, firms.a.id,
        modelReturning(INVENTED_DATE_BODY));
      assert.equal(report.skipped, 1);
      assert.equal(report.drafted, 0);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'skipped');
      assert.equal(row.body, queued.template, 'the client must get the wording the firm wrote');
      assert.match(row.error!, /^guard: states a date not in the facts/);
      assert.equal(row.deferredUntil, null);
      assert.equal(row.aiModel, null);
      assert.equal(row.draftedAt, null);
    });

    it('charges the call anyway, because the tokens were real', async () => {
      await reset('a');
      await queueReminder('a');
      await draftPass(firms.a.runTx, firms.a.id, modelReturning(INVENTED_DATE_BODY));
      assert.equal(await callsToday('a'), 1);
    });

    it('skips a row whose draft_input an older build wrote, without calling the model', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      await withAdmin('corrupt draft_input', (tx) => tx.update(messages)
        .set({ draftInput: { firmName: 'Rao & Associates' } })
        .where(eq(messages.id, queued.id)));

      const model = modelReturning(GOOD_BODY);
      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.skipped, 1);
      assert.equal(model.calls.length, 0, 'a row that cannot be prepared must cost nothing');
      assert.equal(await callsToday('a'), 0);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'skipped');
      assert.match(row.error!, /invalid draft_input for compliance_reminder/);
      assert.equal(row.body, queued.template);
    });
  });

  describe('when the firm has spent its budget', () => {
    it('sends templates and says so, rather than failing the pass', async () => {
      await reset('a', 1);
      const first = await queueReminder('a');
      const second = await queueReminder('a', { period: 'Jul 2026' });

      const report = await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY));
      assert.equal(report.drafted, 1);
      assert.equal(report.skipped, 1);
      assert.equal(report.capped, true);
      assert.match(draftReportLine(report), /CAP REACHED: templates went out/);

      assert.equal((await rowOf('a', first.id)).draftStatus, 'drafted');
      const held = await rowOf('a', second.id);
      assert.equal(held.draftStatus, 'skipped');
      assert.match(held.error!, /daily AI cap reached \(1\/1\)/);
      assert.equal(held.body, second.template);
      assert.equal(held.deferredUntil, null, 'a capped row must not stay held back');
    });

    it('stops claiming rows once the cap is reached, rather than marking the queue skipped',
      async () => {
        await reset('a', 1);
        await queueReminder('a');
        await queueReminder('a', { period: 'Jul 2026' });
        const third = await queueReminder('a', { period: 'Jun 2026' });

        const report = await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY));
        assert.equal(report.considered, 2, 'the pass should stop at the cap, not drain the queue');

        // The third row keeps its chance at better wording on tomorrow's budget — and, more to
        // the point, keeps its hold rather than being written off by a report line.
        const row = await rowOf('a', third.id);
        assert.equal(row.draftStatus, 'pending');
        assert.notEqual(row.deferredUntil, null);
      });

    it('writes nothing at all when the cap is zero, which is the per-firm off switch', async () => {
      await reset('a', 0);
      const queued = await queueReminder('a');
      const model = modelReturning(GOOD_BODY);

      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.capped, true);
      assert.equal(model.calls.length, 0);
      assert.equal(await callsToday('a'), 0);

      const usage = await firms.a.runTx((tx) => tx.select().from(aiUsage)
        .where(eq(aiUsage.tenantId, firms.a.id)));
      assert.deepEqual(usage, [], 'a cap of zero must not even create a usage row');
      assert.equal((await rowOf('a', queued.id)).body, queued.template);
    });
  });

  describe('when the provider fails', () => {
    const rateLimited = () =>
      new AiError('429 rate limited by the provider', {
        status: 429, retryable: true, refundable: true,
      });

    it('leaves the row pending with its hold intact, and refunds the call', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      const before = await rowOf('a', queued.id);

      const model = modelFailing(rateLimited());
      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.retried, 1);
      assert.equal(report.failed, 0);
      // Once, not once per remaining slot in the pass. A row put back to 'pending' is the oldest
      // pending row again, so a pass that could re-claim it would spend its whole limit — up to a
      // hundred calls — on one message, and charge the firm for every one the provider timed out
      // on rather than refused. The retry belongs to the next pass.
      assert.equal(model.calls.length, 1, 'a rate-limited row must be tried once per pass');
      assert.equal(report.considered, 1);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'pending');
      assert.match(row.error!, /^transient: 429 rate limited/);
      assert.deepEqual(row.deferredUntil, before.deferredUntil, 'the retry budget is the hold');
      assert.equal(row.body, queued.template);
      assert.equal(await callsToday('a'), 0, 'a provider that did no work is not charged for');
    });

    it('tries again on the next pass, and succeeds', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      await draftPass(firms.a.runTx, firms.a.id, modelFailing(rateLimited()));
      await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY));

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'drafted');
      assert.equal(row.body, wrapClientBody(queued.greeting, GOOD_BODY, firms.a.firmName));
      assert.equal(await callsToday('a'), 1, 'the refunded call must not be charged twice');
    });

    it('gives up once the hold has passed, because the message is now overdue', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      const later = new Date(Date.now() + DRAFT_HOLD_MS + 60_000);

      const report = await draftPass(firms.a.runTx, firms.a.id, modelFailing(rateLimited()),
        { now: later });
      assert.equal(report.failed, 1);
      assert.equal(report.retried, 0);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'failed');
      assert.equal(row.body, queued.template);
      assert.equal(row.deferredUntil, null, 'the queue must be able to send it now');
    });

    it('does not retry a failure that would fail again, however much hold is left', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      const badKey = new AiError('401 invalid api key', {
        status: 401, retryable: false, refundable: true,
      });

      const report = await draftPass(firms.a.runTx, firms.a.id, modelFailing(badKey));
      assert.equal(report.failed, 1);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'failed');
      assert.match(row.error!, /401 invalid api key/);
      assert.equal(row.body, queued.template);
      assert.equal(await callsToday('a'), 0);
    });

    it('keeps the charge when the provider may have generated tokens', async () => {
      await reset('a');
      await queueReminder('a');
      const timeout = new AiError('timed out after 20000ms', {
        retryable: true, refundable: false,
      });
      await draftPass(firms.a.runTx, firms.a.id, modelFailing(timeout));
      assert.equal(await callsToday('a'), 1);
    });
  });

  describe('when something else got there first', () => {
    it('marks a message that has already been sent expired, and changes nothing else', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      await withAdmin('pretend it was sent', (tx) => tx.update(messages)
        .set({ status: 'sent', sentAt: new Date(), sendAttempts: 1, deferredUntil: null })
        .where(eq(messages.id, queued.id)));

      const model = modelReturning(GOOD_BODY);
      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.expired, 1);
      assert.equal(model.calls.length, 0, 'a sent message is not worth a model call');

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'expired');
      assert.equal(row.status, 'sent');
      assert.equal(row.body, queued.template);
    });

    it('does not clear the send queue\'s lease when a worker claims the row mid-call', async () => {
      // The whole reason `finish()` carries `send_attempts = 0`. `deferred_until` is the lease, so
      // clearing it here would let a second worker claim a message already inside an SMTP
      // dialogue — and that is how one reminder becomes two.
      await reset('a');
      const queued = await queueReminder('a');
      const lease = new Date(Date.now() + 5 * 60_000);

      const model = modelReturning(GOOD_BODY);
      model.duringCall = async () => {
        await withAdmin('the send queue claims the row', (tx) => tx.update(messages)
          .set({ sendAttempts: 1, deferredUntil: lease })
          .where(eq(messages.id, queued.id)));
      };

      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.expired, 1);
      assert.equal(report.drafted, 0);

      const row = await rowOf('a', queued.id);
      assert.equal(row.draftStatus, 'expired');
      assert.equal(row.body, queued.template, 'a row being sent must not have its body rewritten');
      assert.equal(row.sendAttempts, 1);
      assert.equal(row.deferredUntil?.getTime(), lease.getTime(),
        'the drafting pass must never release another worker\'s lease');
    });

    it('never overwrites a support reply a CA approved while the model was thinking', async () => {
      // The other half of the invariant in POST /v1/messages/:id/approve: approve moves the row
      // out of the pipeline by setting a terminal draft_status, and every write in draft.ts
      // requires the claim. Between them, a body a Chartered Accountant read and signed off
      // cannot be replaced by a model's.
      await reset('a');
      const firm = firms.a;
      // A real client row, because a support reply's prompt is built from the client's own file —
      // the grounding query runs before the model call, and a missing client would skip the row
      // long before there was a race to lose.
      const clientId = await addClient('a');
      const ack = supportAckDraft({
        firmName: firm.firmName,
        clientName: FACTS.clientName,
        clientId,
        subject: 'Query on August return',
        question: 'Has my GSTR-3B for August been filed?',
      });
      const enqueued = await firm.runTx((tx) => enqueue(tx, firm.id, {
        contact: 'accounts@sunrise.test.invalid',
        subject: ack.subject,
        body: ack.body,
        entityRef: 'client:approve-race',
        ai: ack.ai!,
        draftHoldMs: DRAFT_HOLD_MS,
        needsApproval: true,
      }));
      if (!enqueued.queued) assert.fail(`could not queue: ${enqueued.reason}`);
      const approvedBody = `${ack.body}\n\nChecked and approved by the partner.`;

      const model = modelReturning(SAFE_BODY);
      model.duringCall = async () => {
        // Exactly what the approve route writes, including the terminal draft_status.
        await withAdmin('a CA approves it', (tx) => tx.update(messages)
          .set({
            status: 'queued',
            body: approvedBody,
            deferredUntil: null,
            draftStatus: 'skipped',
            error: 'approved before the drafting pass reached it; the wording a CA read is what '
              + 'goes out',
          })
          .where(eq(messages.id, enqueued.id)));
      };

      const report = await draftPass(firm.runTx, firm.id, model);
      assert.equal(report.expired, 1);
      assert.equal(report.drafted, 0);

      const row = await rowOf('a', enqueued.id);
      assert.equal(row.body, approvedBody, 'the CA\'s wording must survive the model');
      assert.equal(row.status, 'queued');
      assert.equal(row.draftStatus, 'skipped', 'an approved row must stay out of the pipeline');
      assert.equal(row.aiModel, null);
      assert.match(row.error!, /approved before the drafting pass/);
    });

    it('recovers a row abandoned by a killed pass, once its hold has passed', async () => {
      await reset('a');
      const queued = await queueReminder('a');
      await withAdmin('a pass died mid-flight', (tx) => tx.update(messages)
        .set({ draftStatus: 'drafting' }).where(eq(messages.id, queued.id)));

      // Inside the hold, the row is somebody else's to finish.
      const early = await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY));
      assert.equal(early.considered, 0);

      const later = new Date(Date.now() + DRAFT_HOLD_MS + 60_000);
      const recovered = await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY),
        { now: later });
      assert.equal(recovered.considered, 1);
      assert.equal((await rowOf('a', queued.id)).draftStatus, 'drafted');
    });
  });

  describe('the tenth chain', () => {
    const insertLead = (key: 'a' | 'b', values: Record<string, unknown>) =>
      firms[key].runTx((tx) => tx.insert(leads).values({
        tenantId: firms[key].id,
        name: 'Anita',
        email: `anita-${randomUUID().slice(0, 8)}@lead.test.invalid`,
        source: 'website',
        ...values,
      }).returning({ id: leads.id }));

    it('gives an unread lead a requirement and an urgency', async () => {
      await reset('a');
      const [lead] = await insertLead('a', {
        requirement: 'I need GST registration for my new shop, urgently please',
        notes: 'Subject: GST registration',
      });

      const model = modelReturning('{"requirement": "GST Registration", "urgency": "High"}');
      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.classified, 1);

      const [row] = await firms.a.runTx((tx) => tx.select().from(leads)
        .where(eq(leads.id, lead!.id)));
      assert.equal(row!.requirement, 'GST Registration');
      // The model was asked for "High" and the column takes 'high'. That gap is the whole reason
      // this assertion is against a real database: the type-level enum agreed with itself.
      assert.equal(row!.urgency, 'high');
      assert.equal(await callsToday('a'), 1);
    });

    it('reads an unreadable enquiry once, and does not pay to read it again', async () => {
      // The other half of 0006. An answer the parser cannot use is 'unclear', which is a word the
      // column holds — write NULL instead and the lead stays in the scan for ever, re-read once a
      // pass, at the firm's expense, for the same answer every time.
      await reset('a');
      const [lead] = await insertLead('a', { requirement: 'hi, please call me' });
      const model = modelReturning('I think this is probably about GST.');

      assert.equal((await draftPass(firms.a.runTx, firms.a.id, model)).classified, 1);
      const [row] = await firms.a.runTx((tx) => tx.select().from(leads)
        .where(eq(leads.id, lead!.id)));
      assert.equal(row!.urgency, 'unclear');
      assert.equal(row!.requirement, 'Unclear');

      assert.equal((await draftPass(firms.a.runTx, firms.a.id, model)).classified, 0);
      assert.equal(model.calls.length, 1);
      assert.equal(await callsToday('a'), 1);
    });

    it('does not reconsider a lead it has already read', async () => {
      await reset('a');
      await insertLead('a', { requirement: 'GST Registration', urgency: 'high' });
      const model = modelReturning('{"requirement": "Other", "urgency": "Low"}');
      const report = await draftPass(firms.a.runTx, firms.a.id, model);
      assert.equal(report.classified, 0);
      assert.equal(model.calls.length, 0);
    });

    it('does not spend a firm\'s budget tidying up closed leads', async () => {
      await reset('a');
      await insertLead('a', { requirement: 'GST Registration', status: 'lost' });
      const model = modelReturning('{"requirement": "Other", "urgency": "Low"}');
      assert.equal((await draftPass(firms.a.runTx, firms.a.id, model)).classified, 0);
    });

    it('leaves the lead alone when the model is unreachable, for the next pass', async () => {
      await reset('a');
      const [lead] = await insertLead('a', { requirement: 'I need help with ITR filing' });
      const err = new AiError('503 service unavailable', {
        status: 503, retryable: true, refundable: true,
      });
      const report = await draftPass(firms.a.runTx, firms.a.id, modelFailing(err));
      assert.equal(report.classified, 0);

      const [row] = await firms.a.runTx((tx) => tx.select().from(leads)
        .where(eq(leads.id, lead!.id)));
      assert.equal(row!.urgency, null, 'an unclassified lead is still a lead worth talking to');
      assert.equal(await callsToday('a'), 0);
    });

    it('can be turned off for a pass that must only work the queue', async () => {
      await reset('a');
      await insertLead('a', { requirement: 'I need help with ITR filing' });
      await queueReminder('a');

      const model = modelReturning(GOOD_BODY);
      const report = await draftPass(firms.a.runTx, firms.a.id, model, { classify: false });
      assert.equal(report.drafted, 1);
      assert.equal(report.classified, 0);
      assert.equal(model.calls.length, 1);
    });
  });

  describe('two firms', () => {
    it('never drafts, charges or classifies across a tenant boundary', async () => {
      await reset('a');
      await reset('b');
      const mine = await queueReminder('a');
      const theirs = await queueReminder('b');

      const report = await draftPass(firms.a.runTx, firms.a.id, modelReturning(GOOD_BODY));
      assert.equal(report.considered, 1);

      assert.equal((await rowOf('a', mine.id)).draftStatus, 'drafted');
      const untouched = await rowOf('b', theirs.id);
      assert.equal(untouched.draftStatus, 'pending');
      assert.equal(untouched.body, theirs.template);
      assert.notEqual(untouched.deferredUntil, null);

      assert.equal(await callsToday('a'), 1);
      assert.equal(await callsToday('b'), 0, 'one firm must not spend another firm\'s budget');
    });

    it('shows a firm only its own pending drafts', async () => {
      await reset('a');
      await reset('b');
      const mine = await queueReminder('a');
      await queueReminder('b');

      const pending = await firms.a.runTx((tx) => listPendingDrafts(tx, firms.a.id, 10));
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.id, mine.id);
    });
  });

  describe('draftHoldForTenant, which decides whether mail is held back at all', () => {
    const noKey = loadAiConfig({});
    const withKey = loadAiConfig({ AI_API_KEY: 'test-key' });
    const loopback = loadAiConfig({ AI_BASE_URL: 'http://localhost:11434/v1' });

    it('declines to hold anything for a firm with no model, which is Phase 3 exactly', async () => {
      await reset('b');
      const hold = await firms.b.runTx((tx) => draftHoldForTenant(tx, firms.b.id, noKey));
      assert.equal(hold, null);
    });

    it('holds when the deployment has a fallback key, or a model on this machine', async () => {
      await reset('b');
      assert.equal(
        await firms.b.runTx((tx) => draftHoldForTenant(tx, firms.b.id, withKey)), DRAFT_HOLD_MS,
      );
      assert.equal(
        await firms.b.runTx((tx) => draftHoldForTenant(tx, firms.b.id, loopback)), DRAFT_HOLD_MS,
      );
    });

    it('holds for a firm with its own key, without decrypting it', async () => {
      await reset('b');
      await withAdmin('store an ai key', (tx) =>
        putCredential(tx, firms.b.id, 'ai_key', 'gsk-not-a-real-key', {}, testMasterKey));
      const hold = await firms.b.runTx((tx) => draftHoldForTenant(tx, firms.b.id, noKey));
      assert.equal(hold, DRAFT_HOLD_MS);
    });

    it('never holds mail for a firm that has switched the AI off', async () => {
      await reset('b', 0);
      for (const cfg of [noKey, withKey, loopback]) {
        assert.equal(await firms.b.runTx((tx) => draftHoldForTenant(tx, firms.b.id, cfg)), null);
      }
    });
  });
});
