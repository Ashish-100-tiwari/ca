/**
 * The outbound path, end to end: enqueue → drain → real SMTP dialogue → recorded row.
 *
 * Two tenants throughout, because the plan's exit criterion is "send and receive end to end
 * for two tenants" and because a per-tenant quota that is actually global is the kind of bug
 * that only shows up with two.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { closePools, withAdmin, withTenant, type Tx } from '../../src/db/client.ts';
import { messages, sendQuota, tenants } from '../../src/db/schema.ts';
import { LOOP_HEADER, LOOP_HEADER_VALUE } from '../../src/email/headers.ts';
import { drainQueue, enqueue, type TxRunner } from '../../src/email/send.ts';
import { createSmtpTransport, type Transport } from '../../src/email/transport.ts';
import { quotaUsage, reserveSendSlot } from '../../src/email/quota.ts';
import { todayInTimezone } from '../../src/domain/jobRuns.ts';
import { createTestTenant, dbSkip, dropTestTenant } from './helpers.ts';
import { capturedHeader, startFakeSmtp, type FakeSmtp } from './fakeSmtp.ts';

describe('the outbound email queue', { skip: dbSkip }, () => {
  let smtp: FakeSmtp;
  /** Two tenants, each with its own transport authenticating as its own user. */
  const firms: Record<'a' | 'b', {
    id: string; fromEmail: string; timezone: string; user: string;
    transport: Transport; runTx: TxRunner;
  }> = Object.create(null);

  /**
   * The day the queue will charge a send to. Read through todayInTimezone rather than from
   * the system clock, because a tenant defaults to Asia/Kolkata and between 18:30 and 24:00
   * UTC the tenant's date and the server's are different days — a test that assumed they
   * matched would pass all afternoon and fail in the evening.
   */
  const sendDateFor = (key: 'a' | 'b'): Promise<string> =>
    firms[key].runTx((tx) => todayInTimezone(tx, firms[key].timezone));

  const setUp = async (key: 'a' | 'b'): Promise<void> => {
    const id = await createTestTenant(`send-${key}`);
    const [row] = await withAdmin(`read tenant ${key}`, (tx) =>
      tx.select({ fromEmail: tenants.fromEmail, timezone: tenants.timezone })
        .from(tenants).where(eq(tenants.id, id)));
    const fromEmail = row!.fromEmail;
    firms[key] = {
      id,
      fromEmail,
      timezone: row!.timezone,
      user: fromEmail,
      // The tenant's own transport, exactly as smtpTransportForTenant would build it — the
      // meta shape is the same, only the secret comes from the fake rather than the vault.
      transport: createSmtpTransport({
        meta: { host: smtp.host, port: smtp.port, user: fromEmail, secure: false },
        password: smtp.password,
        allowPlaintext: true,
      }),
      runTx: (fn) => withTenant(id, fn),
    };
  };

  before(async () => {
    smtp = await startFakeSmtp();
    await setUp('a');
    await setUp('b');
  });

  after(async () => {
    await Promise.all(Object.values(firms).map((f) => f.transport.close()));
    await smtp.stop();
    for (const f of Object.values(firms)) await dropTestTenant(f.id);
    await closePools();
  });

  /** The rows this tenant has, newest last. */
  const rowsFor = (key: 'a' | 'b') =>
    firms[key].runTx((tx: Tx) => tx.select().from(messages)
      .where(eq(messages.tenantId, firms[key].id)).orderBy(messages.createdAt));

  const setCap = (key: 'a' | 'b', cap: number) =>
    withAdmin(`set cap ${key}`, (tx) => tx.update(tenants)
      .set({ dailySendCap: cap }).where(eq(tenants.id, firms[key].id)));

  const clearQueue = (key: 'a' | 'b') =>
    withAdmin(`clear queue ${key}`, (tx) =>
      tx.delete(messages).where(eq(messages.tenantId, firms[key].id)));

  const clearQuota = (key: 'a' | 'b') =>
    withAdmin(`clear quota ${key}`, (tx) =>
      tx.delete(sendQuota).where(eq(sendQuota.tenantId, firms[key].id)));

  const reset = async (key: 'a' | 'b', cap = 300): Promise<void> => {
    await clearQueue(key);
    await clearQuota(key);
    await setCap(key, cap);
    smtp.captured.length = 0;
    smtp.rejectAll(null);
  };

  it('sends a queued message and records what went out', async () => {
    await reset('a');
    const queued = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example',
      subject: 'Sales register for August',
      body: 'Please send the sales register.',
      entityRef: `document:${crypto.randomUUID()}`,
    }));
    assert.equal(queued.queued, true);

    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.deepEqual(report, {
      sent: 1, deferredCap: 0, deferredTransient: 0, failed: 0, skipped: 0,
    });

    // On the wire.
    assert.equal(smtp.captured.length, 1);
    const mail = smtp.captured[0]!;
    assert.deepEqual(mail.envelopeTo, ['ops@sharma.example']);
    assert.equal(mail.envelopeFrom, firms.a.fromEmail);
    assert.equal(capturedHeader(mail.raw, 'subject'), 'Sales register for August');
    assert.match(mail.raw, /Please send the sales register\./);

    // And in the database.
    const [row] = await rowsFor('a');
    assert.equal(row!.status, 'sent');
    assert.ok(row!.sentAt, 'a sent message knows when it was sent');
    assert.ok(row!.sendDate, 'and which day it was charged to');
    assert.equal(row!.deferredUntil, null);
    assert.equal(row!.error, null);
    assert.equal(row!.sendAttempts, 1);
  });

  it('stamps the loop markers on every outbound message', async () => {
    await reset('a');
    await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example', subject: 'Hello', body: 'Hi.',
    }));
    await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);

    const raw = smtp.captured[0]!.raw;
    // Ours: catches our own mail reflected back by a forwarder, which no standard header does.
    assert.equal(capturedHeader(raw, LOOP_HEADER), LOOP_HEADER_VALUE);
    // RFC 3834: asks other people's mail systems to extend us the courtesy we extend them.
    assert.equal(capturedHeader(raw, 'Auto-Submitted'), 'auto-generated');
    // The Message-ID we stored has to be the one that left, or every reply match fails.
    const [row] = await rowsFor('a');
    assert.equal(capturedHeader(raw, 'Message-ID'), `<${row!.messageId}>`);
  });

  it('threads a follow-up into the original request', async () => {
    await reset('a');
    const entityRef = `document:${crypto.randomUUID()}`;

    // Attempt 1.
    const first = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example',
      subject: 'Sales register for August',
      body: 'Please send it.',
      entityRef,
    }));
    assert.equal(first.queued, true);
    await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);

    // Attempt 2, same entity. bypassRateLimit because three follow-ups within the hour is
    // this test's compression of three days, not a loop.
    const second = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example',
      subject: 'ignored — the thread subject wins',
      body: 'Following up.',
      entityRef,
      bypassRateLimit: true,
    }));
    assert.equal(second.queued, true);
    await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);

    assert.equal(smtp.captured.length, 2);
    const followUp = smtp.captured[1]!.raw;
    const rootId = first.queued ? first.messageId : '';

    assert.equal(capturedHeader(followUp, 'In-Reply-To'), `<${rootId}>`);
    assert.equal(capturedHeader(followUp, 'References'), `<${rootId}>`,
      'References carries the root, which is what mail clients group on');
    // One Re:, and the original subject rather than whatever the caller passed — a client
    // scanning their inbox groups by subject line as well as by header.
    assert.equal(capturedHeader(followUp, 'Subject'), 'Re: Sales register for August');
    assert.equal(second.queued && second.threadId, first.queued && first.threadId,
      'both messages are in one thread');
  });

  it('grows the References chain on attempt three, keeping the root first', async () => {
    await reset('a');
    const entityRef = `document:${crypto.randomUUID()}`;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
        contact: 'ops@sharma.example',
        subject: 'Bank statement',
        body: `Attempt ${i + 1}.`,
        entityRef,
        bypassRateLimit: true,
      }));
      assert.equal(r.queued, true);
      if (r.queued) ids.push(r.messageId);
      await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    }

    const third = smtp.captured[2]!.raw;
    assert.equal(capturedHeader(third, 'References'), `<${ids[0]}> <${ids[1]}>`);
    assert.equal(capturedHeader(third, 'In-Reply-To'), `<${ids[1]}>`,
      'the parent is the most recent message in the thread');
  });

  it('defers rather than drops when the daily cap is reached', async () => {
    // The plan is explicit: "a queue that defers rather than drops when the cap is hit".
    await reset('a', 1);
    for (const n of [1, 2]) {
      const r = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
        contact: `client${n}@sharma.example`,
        subject: `Message ${n}`,
        body: 'Body.',
      }));
      assert.equal(r.queued, true);
    }

    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.equal(report.sent, 1);
    assert.equal(report.deferredCap, 1);
    assert.equal(report.failed, 0, 'nothing is dropped');
    assert.equal(smtp.captured.length, 1, 'and only one left the building');

    const rows = await rowsFor('a');
    const deferred = rows.find((r) => r.status === 'queued');
    assert.ok(deferred, 'the second message is still queued');
    assert.ok(deferred.deferredUntil, 'with a time to reconsider it');
    assert.match(deferred.error ?? '', /daily send cap reached \(1\/1\)/);
    assert.equal(deferred.sentAt, null);

    // It goes out once there is room — same row, same threading, nothing re-queued by hand.
    // This is the half of "defers rather than drops" that is easy to get wrong: the claim
    // increments send_attempts, so unless the deferral resets it the next claim looks like an
    // interrupted send and the message is failed instead of sent.
    await setCap('a', 2);
    const second = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport,
      { now: new Date(Date.now() + 2 * 60 * 60_000) });
    assert.equal(second.sent, 1, 'the deferred message eventually goes out');
    assert.equal(second.failed, 0, 'and is not mistaken for an interrupted attempt');
    assert.equal(smtp.captured.length, 2);

    const after = await rowsFor('a');
    assert.equal(after.filter((r) => r.status === 'sent').length, 2);
    assert.equal(after.filter((r) => r.status === 'queued').length, 0);
  });

  it('stops claiming the rest of the queue once the cap is hit', async () => {
    // Three messages, room for one. The drain must send one, defer one and then stop, rather
    // than claiming the third only to defer it too — nothing frees a slot before midnight.
    await reset('a', 1);
    for (const n of [1, 2, 3]) {
      await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
        contact: `client${n}@sharma.example`, subject: `M${n}`, body: 'B',
      }));
    }
    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.equal(report.sent, 1);
    assert.equal(report.deferredCap, 1, 'one deferral, not two');

    const rows = await rowsFor('a');
    const untouched = rows.filter((r) => r.status === 'queued' && r.deferredUntil === null);
    assert.equal(untouched.length, 1, 'the third was never claimed');
  });

  it("keeps each tenant's allowance separate", async () => {
    // A cap that is quietly global would let one firm's filing-season burst silence another's.
    await reset('a', 1);
    await reset('b', 1);

    for (const key of ['a', 'b'] as const) {
      for (const n of [1, 2]) {
        await firms[key].runTx((tx) => enqueue(tx, firms[key].id, {
          contact: `client${n}@${key}.example`, subject: `M${n}`, body: 'B',
        }));
      }
    }

    const dateA = await sendDateFor('a');
    const a = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    const b = await drainQueue(firms.b.runTx, firms.b.id, firms.b.transport);
    assert.deepEqual([a.sent, a.deferredCap], [1, 1]);
    assert.deepEqual([b.sent, b.deferredCap], [1, 1],
      "tenant b's allowance is untouched by tenant a spending all of its own");

    const usedA = await firms.a.runTx((tx) => quotaUsage(tx, firms.a.id, dateA));
    assert.equal(usedA.used, 1);
    assert.equal(usedA.cap, 1);
  });

  it("cannot see another tenant's quota row", async () => {
    await reset('a');
    await reset('b');
    const today = await sendDateFor('a');
    await firms.a.runTx((tx) => reserveSendSlot(tx, firms.a.id, today, 10));

    const seenByB = await firms.b.runTx((tx) => tx.select().from(sendQuota));
    assert.equal(seenByB.length, 0, 'RLS fences the quota table like every other one');
  });

  it('refunds the slot when the server proves nothing was delivered', async () => {
    await reset('a', 5);
    await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example', subject: 'Rejected', body: 'B',
    }));

    // A 4xx: the server told us it took nothing, and it may work later.
    smtp.rejectNext({ message: 'Temporary local problem', responseCode: 451 });
    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.equal(report.deferredTransient, 1, 'a 4xx clears, so it is worth another go');

    const date = await sendDateFor('a');
    const usage = await firms.a.runTx((tx) => quotaUsage(tx, firms.a.id, date));
    assert.equal(usage.used, 0, 'the slot went back: Gmail never counted this one');

    const [row] = await rowsFor('a');
    assert.equal(row!.status, 'queued');
    assert.ok(row!.deferredUntil);
    assert.match(row!.error ?? '', /transient/);
    assert.equal(row!.sendAttempts, 0,
      'reset, because this attempt provably delivered nothing — the next claim is a first one');
  });

  it('fails without retrying when the server settles it with a 5xx', async () => {
    await reset('a', 5);
    await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example', subject: 'Rejected', body: 'B',
    }));

    smtp.rejectNext({ message: 'Message rejected', responseCode: 550 });
    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.equal(report.failed, 1, 'retrying tonight meets the same rejection');

    const date = await sendDateFor('a');
    const usage = await firms.a.runTx((tx) => quotaUsage(tx, firms.a.id, date));
    assert.equal(usage.used, 0, 'still refunded: a 5xx is proof nothing was delivered');

    const [row] = await rowsFor('a');
    assert.equal(row!.status, 'failed');
    assert.equal(row!.deferredUntil, null);
    assert.doesNotMatch(row!.error ?? '', /outcome is unknown/,
      'the server told us, so the error must not claim otherwise');
  });

  it('never sends a message twice, even after an interrupted attempt', async () => {
    // The failure this product least tolerates. Simulated by leaving a row that was claimed
    // once already — which is what a worker dying between the claim and the record leaves.
    await reset('a', 5);
    const queued = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'ops@sharma.example', subject: 'Reminder', body: 'B',
    }));
    assert.equal(queued.queued, true);
    if (!queued.queued) return;

    await withAdmin('simulate an interrupted send', (tx) => tx.update(messages)
      .set({ sendAttempts: 1, deferredUntil: null })
      .where(and(eq(messages.tenantId, firms.a.id), eq(messages.id, queued.id))));

    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.equal(report.failed, 1);
    assert.equal(smtp.captured.length, 0, 'nothing went out a second time');

    const [row] = await rowsFor('a');
    assert.equal(row!.status, 'failed');
    assert.match(row!.error ?? '', /outcome is unknown/);
    assert.match(row!.error ?? '', /Check the mailbox before resending/,
      'this is a message for a human, so it has to say what to do');
  });

  it('records a refusal rather than sending, and says why', async () => {
    await reset('a');

    const role = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'noreply@bank.example', subject: 'x', body: 'y',
    }));
    assert.equal(role.queued, false);
    assert.match(role.reason, /unattended or role address/);

    const report = await drainQueue(firms.a.runTx, firms.a.id, firms.a.transport);
    assert.equal(report.sent, 0);
    assert.equal(smtp.captured.length, 0);

    const [row] = await rowsFor('a');
    assert.equal(row!.status, 'skipped', 'recorded, because the firm will ask about it');
    assert.match(row!.error ?? '', /unattended or role address/);
  });

  it('refuses a malformed address without leaving a row', async () => {
    await reset('a');
    const bad = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
      contact: 'not-an-address', subject: 'x', body: 'y',
    }));
    assert.equal(bad.queued, false);
    assert.equal(bad.id, null, 'nothing worth storing about an address that cannot exist');
    assert.deepEqual(await rowsFor('a'), []);
  });

  it('stops a burst to one contact at the hourly limit', async () => {
    // Loop safety, half two: the header checks catch a machine that announces itself, this
    // catches one that does not.
    await reset('a');
    const outcomes: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
        contact: 'ops@sharma.example', subject: `Reply ${i}`, body: 'B',
      }));
      outcomes.push(r.queued);
    }
    assert.deepEqual(outcomes, [true, true, true, false, false, false],
      'three answers to three questions, then silence');

    const rows = await rowsFor('a');
    assert.equal(rows.filter((r) => r.status === 'queued').length, 3);
    assert.equal(rows.filter((r) => r.status === 'skipped').length, 3);
    // Counted on created_at, not sent_at: nothing has been sent at this point, and a limit
    // measured on sent_at would have let all six through.
    for (const r of rows) assert.equal(r.sentAt, null);
  });

  it('lets the partner escalation past the per-contact limit', async () => {
    await reset('a');
    const partner = 'partner@firm.example';
    for (let i = 0; i < 4; i++) {
      await firms.a.runTx((tx) => enqueue(tx, firms.a.id, {
        contact: partner, subject: `Escalation ${i}`, body: 'B', bypassRateLimit: true,
      }));
    }
    const rows = await rowsFor('a');
    assert.equal(rows.filter((r) => r.status === 'queued').length, 4,
      'the partner legitimately hears about many clients in an hour');
  });

  it('will not send on behalf of a suspended tenant', async () => {
    await reset('b');
    await withAdmin('suspend b', (tx) => tx.update(tenants)
      .set({ status: 'suspended' }).where(eq(tenants.id, firms.b.id)));
    try {
      const r = await firms.b.runTx((tx) => enqueue(tx, firms.b.id, {
        contact: 'ops@patel.example', subject: 'x', body: 'y',
      }));
      assert.equal(r.queued, false);
      assert.match(r.reason, /suspended/);
      assert.equal(smtp.captured.length, 0);
    } finally {
      await withAdmin('unsuspend b', (tx) => tx.update(tenants)
        .set({ status: 'active' }).where(eq(tenants.id, firms.b.id)));
    }
  });

  it('does not hand out a slot beyond the cap under concurrency', async () => {
    // The reason the reservation is one statement. Count-then-send would let every one of
    // these see the same count and believe it had room.
    await reset('a', 3);
    const today = '2026-08-25';
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      firms.a.runTx((tx) => reserveSendSlot(tx, firms.a.id, today, 3))));
    assert.equal(results.filter((r) => r.reserved).length, 3,
      'exactly three of twelve simultaneous reservations may win');
    const usage = await firms.a.runTx((tx) => quotaUsage(tx, firms.a.id, today));
    assert.equal(usage.used, 3);
  });

  it('marks the whole day failed when the app password is wrong', async () => {
    // EAUTH: refundable, because the session never reached MAIL FROM, but not retryable —
    // retrying sends the same wrong credential at Google, which is a count they keep.
    await reset('b', 5);
    const wrong = createSmtpTransport({
      meta: { host: smtp.host, port: smtp.port, user: firms.b.user, secure: false },
      password: 'not-the-app-password',
      allowPlaintext: true,
    });
    try {
      await firms.b.runTx((tx) => enqueue(tx, firms.b.id, {
        contact: 'ops@patel.example', subject: 'x', body: 'y',
      }));
      const report = await drainQueue(firms.b.runTx, firms.b.id, wrong);
      assert.equal(report.failed, 1);
      const date = await sendDateFor('b');
      const usage = await firms.b.runTx((tx) => quotaUsage(tx, firms.b.id, date));
      assert.equal(usage.used, 0, 'the slot goes back; nothing was delivered');
    } finally {
      await wrong.close();
    }
  });
});
