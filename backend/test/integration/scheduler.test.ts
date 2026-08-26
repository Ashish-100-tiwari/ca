/**
 * The scheduler against a real database: two tenants, four slots, and a pass that dies halfway.
 *
 * Those are the plan's exit criteria for Phase 3 — "two tenants in different timezones with
 * correct sends; kill the process mid-run and confirm no duplicate and no lost reminder" — and
 * they are the two things that cannot be tested with pure functions, because both are properties
 * of transactions and of a UNIQUE constraint rather than of arithmetic.
 *
 * The two firms are on Kiritimati (UTC+14) and Midway (UTC−11). That pair is chosen for one
 * reason: they are 25 hours apart, so their local calendar dates are *never* the same, at any
 * instant. A scheduler that leaked the server's idea of "today" into either firm's decisions
 * fails here every time it is run rather than only between 18:30 and midnight UTC.
 *
 * Nothing here sends mail. The scheduler's job is to put rows on the outbound queue; `npm run
 * email` drains them, and that path has its own tests.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { closePools, withAdmin, withTenant, type Tx } from '../../src/db/client.ts';
import {
  clients, complianceItems, documents, invoices, jobRuns, leads, messages, tenants,
} from '../../src/db/schema.ts';
import { addDaysToDate } from '../../src/domain/dates.ts';
import { nowInTimezone } from '../../src/domain/jobRuns.ts';
import type { TxRunner } from '../../src/email/send.ts';
import { runSlot, type SlotReport, type TenantContext } from '../../src/schedule/runner.ts';
import { slotByName, type SlotName } from '../../src/schedule/slots.ts';
import { createTestTenant, dbSkip, dropTestTenant } from './helpers.ts';

type FirmKey = 'ahead' | 'behind';

describe('the scheduler', { skip: dbSkip }, () => {
  const firms: Record<FirmKey, {
    id: string;
    firmName: string;
    partnerEmail: string;
    timezone: string;
    runTx: TxRunner;
  }> = Object.create(null);

  const TIMEZONES: Record<FirmKey, string> = {
    ahead: 'Pacific/Kiritimati',   // UTC+14
    behind: 'Pacific/Midway',      // UTC−11
  };

  const setUp = async (key: FirmKey): Promise<void> => {
    const id = await createTestTenant(`sched-${key}`);
    const [row] = await withAdmin(`set timezone ${key}`, (tx) => tx.update(tenants)
      .set({ timezone: TIMEZONES[key] })
      .where(eq(tenants.id, id))
      .returning({ firmName: tenants.firmName, partnerEmail: tenants.partnerEmail }));
    firms[key] = {
      id,
      firmName: row!.firmName,
      partnerEmail: row!.partnerEmail,
      timezone: TIMEZONES[key],
      runTx: (fn) => withTenant(id, fn),
    };
  };

  before(async () => {
    await setUp('ahead');
    await setUp('behind');
  });

  after(async () => {
    for (const firm of Object.values(firms)) await dropTestTenant(firm.id);
    await closePools();
  });

  // ---------------------------------------------------------------- fixtures

  /** The firm's own local date, read the way the CLI reads it. */
  const todayFor = (key: FirmKey): Promise<string> =>
    firms[key].runTx((tx) => nowInTimezone(tx, firms[key].timezone).then((n) => n.date));

  const contextFor = async (key: FirmKey): Promise<TenantContext> => ({
    id: firms[key].id,
    firmName: firms[key].firmName,
    partnerEmail: firms[key].partnerEmail,
    today: await todayFor(key),
  });

  /**
   * A client with an address nobody else in this file shares.
   *
   * Deliberate: `enqueue` allows three messages per contact per hour, so two tests that shared a
   * client would interfere in a way that looks like a scheduler bug.
   */
  const newClient = async (key: FirmKey, label: string): Promise<{ id: string; email: string }> => {
    const suffix = randomUUID().slice(0, 8);
    const email = `${label}-${suffix}@client.invalid`;
    const id = await firms[key].runTx(async (tx: Tx) => {
      const [row] = await tx.insert(clients).values({
        tenantId: firms[key].id,
        clientRef: `${label}-${suffix}`,
        name: `${label} Traders`,
        email,
      }).returning({ id: clients.id });
      return row!.id;
    });
    return { id, email };
  };

  const newCompliance = async (
    key: FirmKey, clientId: string, dueDate: string, status = 'open',
  ): Promise<string> => firms[key].runTx(async (tx: Tx) => {
    const [row] = await tx.insert(complianceItems).values({
      tenantId: firms[key].id,
      clientId,
      filingType: 'GSTR-3B',
      period: `p-${randomUUID().slice(0, 6)}`,
      dueDate,
      status,
      ...(status === 'filed' ? { filedAt: new Date() } : {}),
    }).returning({ id: complianceItems.id });
    return row!.id;
  });

  const daysAgo = (n: number): Date => new Date(Date.now() - n * 86_400_000);

  const newDocument = async (
    key: FirmKey, clientId: string, attempts: number, lastFollowupDaysAgo: number | null,
  ): Promise<string> => firms[key].runTx(async (tx: Tx) => {
    const [row] = await tx.insert(documents).values({
      tenantId: firms[key].id,
      clientId,
      complianceType: 'GSTR-3B for Aug 2026',
      name: 'Purchase register',
      attempts,
      requestedAt: daysAgo(30),
      ...(lastFollowupDaysAgo === null ? {} : { lastFollowupAt: daysAgo(lastFollowupDaysAgo) }),
    }).returning({ id: documents.id });
    return row!.id;
  });

  const newLead = async (
    key: FirmKey, attempts: number, followupDate: string | null, status = 'new',
  ): Promise<string> => firms[key].runTx(async (tx: Tx) => {
    const [row] = await tx.insert(leads).values({
      tenantId: firms[key].id,
      name: 'Anita',
      email: `lead-${randomUUID().slice(0, 8)}@enquiry.invalid`,
      requirement: 'GST registration',
      status,
      attempts,
      ...(followupDate === null ? {} : { followupDate }),
    }).returning({ id: leads.id });
    return row!.id;
  });

  const newInvoice = async (
    key: FirmKey, clientId: string, dueDate: string, status = 'unpaid',
  ): Promise<string> => firms[key].runTx(async (tx: Tx) => {
    const [row] = await tx.insert(invoices).values({
      tenantId: firms[key].id,
      clientId,
      invoiceRef: `INV-${randomUUID().slice(0, 8)}`,
      amount: '11800.00',
      dueDate,
      status,
      ...(status === 'paid' ? { paidAt: new Date() } : {}),
    }).returning({ id: invoices.id });
    return row!.id;
  });

  // ---------------------------------------------------------------- running and reading

  const run = async (
    key: FirmKey, slot: SlotName, runner?: TxRunner,
  ): Promise<SlotReport> => runSlot(
    runner ?? firms[key].runTx, await contextFor(key), slotByName(slot), { now: new Date() },
  );

  /** Every queued message for one contact, oldest first. */
  const mailTo = (key: FirmKey, contact: string) => firms[key].runTx((tx: Tx) => tx
    .select({
      subject: messages.subject,
      body: messages.body,
      entityRef: messages.entityRef,
      status: messages.status,
      direction: messages.direction,
      messageId: messages.messageId,
    })
    .from(messages)
    .where(and(eq(messages.tenantId, firms[key].id), eq(messages.contact, contact)))
    .orderBy(messages.createdAt));

  /** Every job_runs row for one entity, so the claim ledger can be asserted directly. */
  const runsFor = (key: FirmKey, entityRef: string) => firms[key].runTx((tx: Tx) => tx
    .select({
      kind: jobRuns.kind, stage: jobRuns.stage, status: jobRuns.status, runDate: jobRuns.runDate,
    })
    .from(jobRuns)
    .where(and(eq(jobRuns.tenantId, firms[key].id), eq(jobRuns.entityRef, entityRef)))
    .orderBy(jobRuns.stage));

  /** The slot's own bookkeeping row, most recent date last. */
  const slotRun = async (key: FirmKey, slot: SlotName) => {
    const rows = await firms[key].runTx((tx: Tx) => tx
      .select({ status: jobRuns.status, runDate: jobRuns.runDate, detail: jobRuns.detail })
      .from(jobRuns)
      .where(and(
        eq(jobRuns.tenantId, firms[key].id),
        eq(jobRuns.kind, 'schedule'),
        eq(jobRuns.stage, slot),
      ))
      .orderBy(jobRuns.runDate));
    return rows[rows.length - 1];
  };

  /**
   * Files every compliance item this firm has, so a test that counts sends counts only its own.
   *
   * Filing is what a client actually doing the work would cause, and it takes the row out of the
   * scan through the same predicate production uses rather than through a delete.
   */
  const fileEverythingFiled = (key: FirmKey) =>
    withAdmin(`quiet compliance for ${key}`, (tx) => tx.update(complianceItems)
      .set({ status: 'filed', filedAt: new Date() })
      .where(eq(complianceItems.tenantId, firms[key].id)));

  /** Forget that this slot ran today, without touching the per-entity claims. */
  const forgetSlot = (key: FirmKey, slot: SlotName) =>
    withAdmin(`reopen slot ${slot}`, (tx) => tx.delete(jobRuns).where(and(
      eq(jobRuns.tenantId, firms[key].id),
      eq(jobRuns.kind, 'schedule'),
      eq(jobRuns.stage, slot),
    )));

  // ---------------------------------------------------------------- the exit criteria

  describe('two firms, two timezones', () => {
    it('never agree on what day it is, which is the point of the pair', async () => {
      const [ahead, behind] = [await todayFor('ahead'), await todayFor('behind')];
      assert.notEqual(ahead, behind);
    });

    it('each remind on their own today, and claim their own date', async () => {
      const results = [] as { key: FirmKey; today: string; email: string; entityRef: string }[];

      for (const key of ['ahead', 'behind'] as const) {
        const today = await todayFor(key);
        const client = await newClient(key, 'own-today');
        const id = await newCompliance(key, client.id, today);
        const report = await run(key, 'compliance');
        assert.equal(report.status, 'ran');
        assert.equal(report.queued >= 1, true, JSON.stringify(report));
        results.push({ key, today, email: client.email, entityRef: `compliance:${id}` });
      }

      for (const { key, today, email, entityRef } of results) {
        const mail = await mailTo(key, email);
        assert.equal(mail.length, 1);
        // The due date in the subject is this firm's own today, not the other firm's and not the
        // server's.
        assert.match(mail[0]!.subject!, new RegExp(`due ${today} — reminder$`));
        assert.match(mail[0]!.body!, /due today/);
        assert.equal(mail[0]!.status, 'queued');
        assert.equal(mail[0]!.direction, 'outbound');
        assert.equal(mail[0]!.entityRef, entityRef);
        // A queued row with no Message-ID is one the sender refuses; this is the check that the
        // scheduler went through enqueue() and not around it.
        assert.ok(mail[0]!.messageId);

        assert.deepEqual(await runsFor(key, entityRef), [
          { kind: 'compliance_reminder', stage: 'due_today', status: 'sent', runDate: today },
        ]);
        const slot = await slotRun(key, 'compliance');
        assert.equal(slot?.runDate, today);
        assert.equal(slot?.status, 'sent');
      }
    });

    it('does not call a filing due on the other firm\'s date "due today"', async () => {
      // Midway is a day or two behind Kiritimati, so Kiritimati's date is still in the future
      // there. Phase 0 would have used the n8n host's date for both firms and told this client
      // their return was due today when it was not.
      const aheadToday = await todayFor('ahead');
      const client = await newClient('behind', 'other-date');
      const id = await newCompliance('behind', client.id, aheadToday);
      await forgetSlot('behind', 'compliance');

      await run('behind', 'compliance');
      const runs = await runsFor('behind', `compliance:${id}`);
      assert.equal(runs.length, 1);
      assert.notEqual(runs[0]!.stage, 'due_today');
      assert.ok(['urgent_1d', 'reminder_3d'].includes(runs[0]!.stage), runs[0]!.stage);
    });

    it('keeps one firm\'s slot claim from standing in for the other\'s', async () => {
      // Both firms have now run their compliance slot. Because run_date is each firm's own date
      // and tenant_id is in the unique key, neither blocks the other.
      const [a, b] = [await slotRun('ahead', 'compliance'), await slotRun('behind', 'compliance')];
      assert.ok(a && b);
      assert.notEqual(a.runDate, b.runDate);
    });
  });

  describe('killing the pass', () => {
    /**
     * A runner that works for `healthyCommits` transactions and then refuses every one after.
     *
     * This is the honest model of the failure the plan asks about. A `SIGKILL` does not raise an
     * exception, so what a resumed pass actually finds is some entities committed, some not, and
     * a slot row that was never settled — which is exactly what this produces.
     */
    const dyingRunner = (key: FirmKey, healthyCommits: number): TxRunner => {
      let commits = 0;
      return async (fn) => {
        if (commits >= healthyCommits) throw new Error('connection lost mid-pass');
        const result = await firms[key].runTx(fn);
        commits++;
        return result;
      };
    };

    it('loses nothing and duplicates nothing when it dies between entities', async () => {
      // Everything earlier in the file is filed, so the pass has exactly three entities and the
      // transaction count below is not a guess.
      await fileEverythingFiled('ahead');
      const today = await todayFor('ahead');
      const seeded: { email: string; entityRef: string }[] = [];
      for (const n of [1, 2, 3]) {
        const client = await newClient('ahead', `killed-${n}`);
        const id = await newCompliance('ahead', client.id, today);
        seeded.push({ email: client.email, entityRef: `compliance:${id}` });
      }
      // Everything seeded before this test is already claimed for today, so the three above are
      // the only entities this pass has work for.
      await forgetSlot('ahead', 'compliance');

      // Four healthy transactions: claim the slot, scan, read the sent stages, dispatch one
      // entity. Then the database goes away.
      await assert.rejects(() => run('ahead', 'compliance', dyingRunner('ahead', 4)),
        /connection lost mid-pass/);

      const dispatched = [];
      for (const s of seeded) dispatched.push((await mailTo('ahead', s.email)).length);
      assert.equal(dispatched.filter((n) => n === 1).length, 1, 'exactly one entity got through');
      assert.equal(dispatched.filter((n) => n === 0).length, 2);

      // The slot row was never settled, which is the signal that the pass did not finish.
      assert.equal((await slotRun('ahead', 'compliance'))?.status, 'claimed');

      const resumed = await run('ahead', 'compliance');
      assert.equal(resumed.status, 'resumed');
      assert.equal(resumed.queued, 2);
      // The entity that got through the first pass is passed over rather than sent again. It is
      // the ladder that notices, not the claim: `job_runs` is where "already sent due_today"
      // is recorded, so the rung is simply not reached again. The claim is the second line of
      // defence, and it is the one that matters when two passes overlap — see below.
      assert.equal(resumed.quiet + resumed.raced, 1);

      for (const s of seeded) {
        assert.equal((await mailTo('ahead', s.email)).length, 1, `one email for ${s.entityRef}`);
        assert.deepEqual(await runsFor('ahead', s.entityRef), [
          { kind: 'compliance_reminder', stage: 'due_today', status: 'sent', runDate: today },
        ]);
      }
      assert.equal((await slotRun('ahead', 'compliance'))?.status, 'sent');
    });

    it('leaves no trace of an entity whose transaction rolled back', async () => {
      // The other half of the argument: dying *inside* the transaction. The claim, the queued
      // message and the counter are one commit, so a rollback takes all three — there is no state
      // in which the reminder is recorded but not queued, or queued but not recorded.
      await fileEverythingFiled('behind');
      const today = await todayFor('behind');
      const client = await newClient('behind', 'rolled-back');
      const id = await newCompliance('behind', client.id, today);
      const entityRef = `compliance:${id}`;
      await forgetSlot('behind', 'compliance');

      let seen = 0;
      const rollbackDispatch: TxRunner = (fn) => withTenant(firms.behind.id, async (tx) => {
        const result = await fn(tx);
        seen++;
        // Transactions 1–3 are the slot claim, the scan and the stage read; 4 is this entity.
        if (seen === 4) throw new Error('killed before commit');
        return result;
      });

      const report = await runSlot(
        rollbackDispatch, await contextFor('behind'), slotByName('compliance'), { now: new Date() },
      );
      assert.equal(report.failed, 1);
      assert.equal(report.queued, 0);
      assert.deepEqual(await mailTo('behind', client.email), []);
      assert.deepEqual(await runsFor('behind', entityRef), []);
      const counted = await firms.behind.runTx((tx: Tx) => tx
        .select({ reminderCount: complianceItems.reminderCount })
        .from(complianceItems).where(eq(complianceItems.id, id)));
      assert.equal(counted[0]!.reminderCount, 0);

      // A slot that finished with failures is settled 'failed', and a 'failed' slot is resumable
      // — the next pass half an hour later retries it rather than waiting for tomorrow.
      assert.equal((await slotRun('behind', 'compliance'))?.status, 'failed');
      const retried = await run('behind', 'compliance');
      assert.equal(retried.status, 'resumed');
      assert.equal((await mailTo('behind', client.email)).length, 1);
    });

    it('will not run the same slot twice in one day', async () => {
      const today = await todayFor('ahead');
      const client = await newClient('ahead', 'idempotent');
      await newCompliance('ahead', client.id, today);

      const second = await run('ahead', 'compliance');
      assert.equal(second.status, 'already_done');
      assert.equal(second.queued, 0);
      // The item seeded above is genuinely due, and still gets nothing: the slot is done.
      assert.deepEqual(await mailTo('ahead', client.email), []);
    });

    it('does not resend when the slot claim is lost but the entity claim is not', async () => {
      // The paranoid case, and the reason the per-entity claim exists at all: if the slot
      // bookkeeping were wiped — a bad manual fix, a restore — the reminders must still not go
      // out twice.
      await fileEverythingFiled('ahead');   // so `quiet` below counts this item and nothing else
      const client = await newClient('ahead', 'reclaim');
      const today = await todayFor('ahead');
      const id = await newCompliance('ahead', client.id, today);
      await forgetSlot('ahead', 'compliance');
      await run('ahead', 'compliance');
      assert.equal((await mailTo('ahead', client.email)).length, 1);

      await forgetSlot('ahead', 'compliance');
      const again = await run('ahead', 'compliance');
      assert.equal(again.status, 'ran');
      assert.equal(again.queued, 0);
      assert.equal(again.quiet + again.raced, 1);
      assert.equal((await mailTo('ahead', client.email)).length, 1);
      assert.equal((await runsFor('ahead', `compliance:${id}`)).length, 1);
    });

    it('sends one email, not two, when two passes run at the same instant', async () => {
      // Two cron ticks overlapping — a slow pass and the next one starting on top of it — is the
      // case where nothing but the UNIQUE constraint can help. The document chase is used because
      // it consults no ledger before deciding: both passes read `attempts = 1, last chased five
      // days ago` and both conclude "send follow-up 2". Only the claim separates them.
      const client = await newClient('ahead', 'concurrent');
      const id = await newDocument('ahead', client.id, 1, 5);
      await forgetSlot('ahead', 'documents');

      const [first, second] = await Promise.all([
        run('ahead', 'documents'),
        run('ahead', 'documents'),
      ]);

      assert.equal(first.queued + second.queued, 1, 'one of the two passes queued the follow-up');
      assert.equal((await mailTo('ahead', client.email)).length, 1);
      assert.deepEqual((await runsFor('ahead', `document:${id}`)).map((r) => r.stage),
        ['followup_2']);
      const [row] = await firms.ahead.runTx((tx: Tx) => tx
        .select({ attempts: documents.attempts })
        .from(documents).where(eq(documents.id, id)));
      assert.equal(row!.attempts, 2, 'the counter moved once');
    });
  });

  // ---------------------------------------------------------------- the escalation rules

  describe('escalation to the partner', () => {
    it('tells the partner about a filing more than three days overdue, off the client thread',
      async () => {
        const today = await todayFor('ahead');
        const client = await newClient('ahead', 'overdue-filing');
        const id = await newCompliance('ahead', client.id, addDaysToDate(today, -4));
        await forgetSlot('ahead', 'compliance');

        const report = await run('ahead', 'compliance');
        assert.equal(report.escalated >= 1, true, JSON.stringify(report));

        const toClient = await mailTo('ahead', client.email);
        assert.equal(toClient.length, 1);
        assert.match(toClient[0]!.body!, /4 days overdue/);
        assert.match(toClient[0]!.body!, /interest and a late fee/);

        const toPartner = await mailTo('ahead', firms.ahead.partnerEmail);
        const escalation = toPartner.filter((m) => m.subject?.startsWith('Compliance overdue:'));
        assert.equal(escalation.length, 1);
        // No entity_ref on the partner's mail. Threading is resolved from entity_ref alone, so
        // sharing it would splice this into the client's conversation — and the client's next
        // reminder would then be sent as a reply carrying the partner's subject line.
        assert.equal(escalation[0]!.entityRef, null);
        assert.match(escalation[0]!.body!, /Days overdue: 4/);

        assert.deepEqual((await runsFor('ahead', `compliance:${id}`)).map((r) => r.stage),
          ['overdue_d3', 'partner_overdue']);
      });

    it('tells the partner on day four even though the ladder is silent that day', async () => {
      await fileEverythingFiled('ahead');
      const today = await todayFor('ahead');
      const client = await newClient('ahead', 'silent-ladder');
      const id = await newCompliance('ahead', client.id, addDaysToDate(today, -4));
      const entityRef = `compliance:${id}`;
      // Yesterday's pass sent the day-3 rung. The ladder has nothing new today.
      await firms.ahead.runTx((tx: Tx) => tx.insert(jobRuns).values({
        tenantId: firms.ahead.id,
        kind: 'compliance_reminder',
        entityRef,
        stage: 'overdue_d3',
        runDate: addDaysToDate(today, -1),
        status: 'sent',
      }));
      await forgetSlot('ahead', 'compliance');

      const report = await run('ahead', 'compliance');
      assert.equal(report.queued, 0, 'no client mail: the rung was already sent');
      assert.equal(report.escalated, 1);
      assert.deepEqual(await mailTo('ahead', client.email), []);
      assert.deepEqual((await runsFor('ahead', entityRef)).map((r) => r.stage),
        ['overdue_d3', 'partner_overdue']);
    });

    it('flags an invoice more than fifteen days overdue and tells the partner once', async () => {
      const today = await todayFor('ahead');
      const client = await newClient('ahead', 'severe-invoice');
      const id = await newInvoice('ahead', client.id, addDaysToDate(today, -16));

      const report = await run('ahead', 'invoices');
      assert.equal(report.queued, 1);
      assert.equal(report.escalated, 1);

      const toClient = await mailTo('ahead', client.email);
      assert.equal(toClient.length, 1);
      assert.match(toClient[0]!.subject!, /^Payment reminder — Invoice INV-/);
      assert.match(toClient[0]!.body!, /16 days overdue/);
      assert.match(toClient[0]!.body!, /INR 11800\.00/);

      const [row] = await firms.ahead.runTx((tx: Tx) => tx
        .select({ escalated: invoices.escalated, reminderCount: invoices.reminderCount })
        .from(invoices).where(eq(invoices.id, id)));
      assert.equal(row!.escalated, true);
      assert.equal(row!.reminderCount, 1);

      assert.deepEqual((await runsFor('ahead', `invoice:${id}`)).map((r) => r.stage),
        ['overdue_severe', 'partner_overdue']);

      // Tomorrow: the ladder has no rung after overdue_severe and the partner has been told.
      await forgetSlot('ahead', 'invoices');
      const tomorrow = await runSlot(firms.ahead.runTx, {
        ...await contextFor('ahead'), today: addDaysToDate(today, 1),
      }, slotByName('invoices'), { now: new Date() });
      assert.equal(tomorrow.queued, 0);
      assert.equal(tomorrow.escalated, 0);
      assert.equal((await mailTo('ahead', client.email)).length, 1);
    });

    it('copies the partner in on a third document follow-up', async () => {
      const client = await newClient('ahead', 'third-chase');
      const id = await newDocument('ahead', client.id, 2, 5);
      await forgetSlot('ahead', 'documents');

      const report = await run('ahead', 'documents');
      assert.equal(report.queued >= 1, true);
      assert.equal(report.escalated >= 1, true);

      const toClient = await mailTo('ahead', client.email);
      assert.equal(toClient.length, 1);
      assert.match(toClient[0]!.subject!, /^Reminder: Purchase register needed$/);
      assert.match(toClient[0]!.body!, /after 2 reminders/);

      const toPartner = await mailTo('ahead', firms.ahead.partnerEmail);
      const pending = toPartner.filter((m) => m.subject?.startsWith('Document still pending:'));
      assert.equal(pending.length, 1);
      assert.match(pending[0]!.body!, /Follow-ups sent: 3/);
      assert.equal(pending[0]!.entityRef, null);

      const [row] = await firms.ahead.runTx((tx: Tx) => tx
        .select({ attempts: documents.attempts, lastFollowupAt: documents.lastFollowupAt })
        .from(documents).where(eq(documents.id, id)));
      assert.equal(row!.attempts, 3);
      assert.ok(row!.lastFollowupAt);
      assert.deepEqual((await runsFor('ahead', `document:${id}`)).map((r) => r.stage),
        ['followup_3']);
    });
  });

  // ---------------------------------------------------------------- the termination rules

  describe('termination', () => {
    it('stalls a document at the cap: the partner is told and the client is not', async () => {
      const client = await newClient('ahead', 'stalled-doc');
      const id = await newDocument('ahead', client.id, 4, 5);
      await forgetSlot('ahead', 'documents');

      const report = await run('ahead', 'documents');
      assert.equal(report.closed >= 1, true, JSON.stringify(report));

      assert.deepEqual(await mailTo('ahead', client.email), []);
      const stopped = (await mailTo('ahead', firms.ahead.partnerEmail))
        .filter((m) => m.subject?.startsWith('Document chase stopped:'));
      assert.equal(stopped.length, 1);
      assert.match(stopped[0]!.body!, /Nothing further will be emailed about it/);

      const [row] = await firms.ahead.runTx((tx: Tx) => tx
        .select({ status: documents.status, attempts: documents.attempts })
        .from(documents).where(eq(documents.id, id)));
      assert.equal(row!.status, 'stalled');
      assert.equal(row!.attempts, 4, 'the counter is history and is not bumped by stalling');

      // And it is out of the scan for good: the partial index only covers status = 'pending'.
      await forgetSlot('ahead', 'documents');
      const again = await run('ahead', 'documents');
      assert.equal(again.closed, 0);
      assert.equal((await mailTo('ahead', firms.ahead.partnerEmail))
        .filter((m) => m.subject?.startsWith('Document chase stopped:')).length, 1);
    });

    it('leaves a document alone that was chased inside the interval', async () => {
      const client = await newClient('ahead', 'chased-today');
      await newDocument('ahead', client.id, 1, 0);
      await forgetSlot('ahead', 'documents');

      const report = await run('ahead', 'documents');
      assert.deepEqual(await mailTo('ahead', client.email), []);
      assert.ok(report.quiet >= 1);
    });

    it('sends a lead its fourth follow-up and closes it behind the email', async () => {
      const today = await todayFor('behind');
      const id = await newLead('behind', 3, today);

      const report = await run('behind', 'leads');
      assert.equal(report.queued >= 1, true, JSON.stringify(report));

      const [row] = await firms.behind.runTx((tx: Tx) => tx
        .select({
          status: leads.status, attempts: leads.attempts,
          followupDate: leads.followupDate, email: leads.email,
        })
        .from(leads).where(eq(leads.id, id)));
      assert.equal(row!.attempts, 4);
      assert.equal(row!.status, 'cold_closed');
      assert.equal(row!.followupDate, null);

      const mail = await mailTo('behind', row!.email);
      assert.equal(mail.length, 1);
      assert.match(mail[0]!.subject!, /^Following up — /);
      assert.deepEqual((await runsFor('behind', `lead:${id}`)).map((r) => r.stage), ['followup_4']);
    });

    it('closes a lead that is already at the cap without emailing anyone', async () => {
      const today = await todayFor('behind');
      const id = await newLead('behind', 4, today);
      await forgetSlot('behind', 'leads');

      const report = await run('behind', 'leads');
      assert.equal(report.closed >= 1, true, JSON.stringify(report));

      const [row] = await firms.behind.runTx((tx: Tx) => tx
        .select({ status: leads.status, followupDate: leads.followupDate, email: leads.email })
        .from(leads).where(eq(leads.id, id)));
      assert.equal(row!.status, 'cold_closed');
      assert.equal(row!.followupDate, null);
      assert.deepEqual(await mailTo('behind', row!.email), []);
      // Recorded as a job run all the same, so the ledger explains why the lead closed.
      assert.deepEqual((await runsFor('behind', `lead:${id}`)).map((r) => r.stage), ['closed']);
    });

    it('never scans a lead whose follow-up date is still ahead', async () => {
      const today = await todayFor('behind');
      const id = await newLead('behind', 1, addDaysToDate(today, 2));
      await forgetSlot('behind', 'leads');

      await run('behind', 'leads');
      const [row] = await firms.behind.runTx((tx: Tx) => tx
        .select({ attempts: leads.attempts, email: leads.email })
        .from(leads).where(eq(leads.id, id)));
      assert.equal(row!.attempts, 1);
      assert.deepEqual(await mailTo('behind', row!.email), []);
      assert.deepEqual(await runsFor('behind', `lead:${id}`), []);
    });

    it('says nothing about a paid invoice, however long it was overdue', async () => {
      const today = await todayFor('behind');
      const client = await newClient('behind', 'paid-invoice');
      const id = await newInvoice('behind', client.id, addDaysToDate(today, -60), 'paid');
      await forgetSlot('behind', 'invoices');

      await run('behind', 'invoices');
      assert.deepEqual(await mailTo('behind', client.email), []);
      assert.deepEqual(await runsFor('behind', `invoice:${id}`), []);
      const partner = (await mailTo('behind', firms.behind.partnerEmail))
        .filter((m) => m.subject?.startsWith('Invoice severely overdue:'));
      assert.equal(partner.length, 0);
    });

    it('says nothing about a filed return, however long it was overdue', async () => {
      const today = await todayFor('behind');
      const client = await newClient('behind', 'filed-return');
      const id = await newCompliance('behind', client.id, addDaysToDate(today, -40), 'filed');
      await forgetSlot('behind', 'compliance');

      await run('behind', 'compliance');
      assert.deepEqual(await mailTo('behind', client.email), []);
      assert.deepEqual(await runsFor('behind', `compliance:${id}`), []);
    });

    it('leaves an inactive client\'s rows alone entirely', async () => {
      // The firm has stopped acting for them. The filings stay on the books; the emails stop.
      const today = await todayFor('behind');
      const client = await newClient('behind', 'inactive');
      await firms.behind.runTx((tx: Tx) => tx.update(clients)
        .set({ status: 'inactive' }).where(eq(clients.id, client.id)));
      const id = await newCompliance('behind', client.id, today);
      await forgetSlot('behind', 'compliance');

      await run('behind', 'compliance');
      assert.deepEqual(await mailTo('behind', client.email), []);
      assert.deepEqual(await runsFor('behind', `compliance:${id}`), []);
    });
  });

  // ---------------------------------------------------------------- reporting

  describe('the report', () => {
    it('says when it has stopped short of the whole list rather than pretending it finished',
      async () => {
        const today = await todayFor('behind');
        for (const n of [1, 2, 3]) {
          const client = await newClient('behind', `bounded-${n}`);
          await newCompliance('behind', client.id, today);
        }
        await forgetSlot('behind', 'compliance');

        const report = await runSlot(
          firms.behind.runTx, await contextFor('behind'), slotByName('compliance'),
          { now: new Date(), limit: 2 },
        );
        assert.equal(report.truncated, true);
        assert.equal(report.considered, 2);
      });

    it('changes nothing on a dry run', async () => {
      const today = await todayFor('behind');
      const client = await newClient('behind', 'dry-run');
      const id = await newCompliance('behind', client.id, today);
      await forgetSlot('behind', 'compliance');

      const lines: string[] = [];
      const report = await runSlot(
        firms.behind.runTx, await contextFor('behind'), slotByName('compliance'),
        { now: new Date(), dryRun: true, log: (line) => lines.push(line) },
      );
      assert.equal(report.status, 'dry_run');
      assert.ok(report.queued >= 1);
      assert.ok(lines.some((l) => l.includes(`compliance:${id} due_today`)));

      assert.deepEqual(await mailTo('behind', client.email), []);
      assert.deepEqual(await runsFor('behind', `compliance:${id}`), []);
      assert.equal(await slotRun('behind', 'compliance'), undefined);
    });
  });
});
