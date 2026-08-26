/**
 * The inbound path, end to end: a raw message in a mailbox → a recorded row → a state change.
 *
 * The mailbox is a fake implementing `MailboxSource`, which is the seam imap.ts sits behind.
 * That is deliberate and it is the reason receive.ts has no ImapFlow in it: the interesting
 * behaviour — dedupe on redelivery, receipt detection, the loop block, the UIDVALIDITY reset —
 * is all reachable without a Gmail account, and none of it would be testable if the protocol
 * and the decisions lived in one file.
 *
 * What this suite does NOT prove is inbox placement, which needs real providers. That is
 * recorded as the open exit criterion in BACKEND_MIGRATION_PLAN.md.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { closePools, withAdmin, withTenant, type Tx } from '../../src/db/client.ts';
import { clients, documents, leads, mailboxState, messages } from '../../src/db/schema.ts';
import { LOOP_HEADER, LOOP_HEADER_VALUE } from '../../src/email/headers.ts';
import {
  ingest, pollMailbox, type FetchedMessage, type MailboxSource, type MailboxStatus,
} from '../../src/email/receive.ts';
import type { TxRunner } from '../../src/email/send.ts';
import { createTestTenant, dbSkip, dropTestTenant } from './helpers.ts';

const mime = (...lines: string[]): string => lines.join('\r\n');

/**
 * A mailbox that hands back whatever it was given.
 *
 * `fetchSince` filters on the UID the way a correct IMAP client must, which is not the way an
 * IMAP *server* behaves — an `N:*` range returns the last message when nothing is at or above
 * N. This fake models the contract receive.ts is written against, i.e. the post-guard one;
 * the guard that produces it lives in imap.ts and is covered by test/unit/imapGuard.test.ts.
 */
class FakeMailbox implements MailboxSource {
  opened = 0;
  closed = 0;
  // Declared, not parameter properties: tsconfig sets erasableSyntaxOnly, so the shorthand
  // would be a type annotation that emits code.
  messagesByUid: Array<{ uid: number; raw: string }>;
  status: MailboxStatus;

  constructor(messagesByUid: Array<{ uid: number; raw: string }>, status: MailboxStatus) {
    this.messagesByUid = messagesByUid;
    this.status = status;
  }

  async open(_mailbox: string): Promise<MailboxStatus> {
    this.opened++;
    return this.status;
  }

  async *fetchSince(afterUid: number): AsyncIterable<FetchedMessage> {
    for (const m of this.messagesByUid) {
      if (m.uid <= afterUid) continue;
      yield { uid: m.uid, source: Buffer.from(m.raw, 'utf8') };
    }
  }

  async close(): Promise<void> { this.closed++; }

  setStatus(status: MailboxStatus): void { this.status = status; }
  setMessages(list: Array<{ uid: number; raw: string }>): void { this.messagesByUid = list; }
}

describe('the inbound email path', { skip: dbSkip }, () => {
  const firms: Record<'a' | 'b', { id: string; runTx: TxRunner }> = Object.create(null);

  before(async () => {
    for (const key of ['a', 'b'] as const) {
      const id = await createTestTenant(`receive-${key}`);
      firms[key] = { id, runTx: (fn) => withTenant(id, fn) };
    }
  });

  after(async () => {
    for (const f of Object.values(firms)) await dropTestTenant(f.id);
    await closePools();
  });

  /** A client, a document request for them, and the outbound message that asked for it. */
  const openRequest = async (
    key: 'a' | 'b',
    email: string,
  ): Promise<{ clientId: string; documentId: string; requestId: string }> => {
    const f = firms[key];
    return f.runTx(async (tx: Tx) => {
      const [client] = await tx.insert(clients).values({
        tenantId: f.id,
        clientRef: `CL-${randomUUID().slice(0, 6)}`,
        name: 'Sharma Traders',
        email,
      }).returning({ id: clients.id });

      const [doc] = await tx.insert(documents).values({
        tenantId: f.id,
        clientId: client!.id,
        complianceType: 'GSTR-3B',
        name: 'Sales register',
        status: 'pending',
      }).returning({ id: documents.id });

      const requestId = `req-${randomUUID()}@ca.test.invalid`;
      await tx.insert(messages).values({
        tenantId: f.id,
        direction: 'outbound',
        contact: email,
        subject: 'Sales register for August',
        body: 'Please send the sales register.',
        entityRef: `document:${doc!.id}`,
        messageId: requestId,
        threadId: requestId,
        status: 'sent',
        sentAt: new Date(),
      });

      return { clientId: client!.id, documentId: doc!.id, requestId };
    });
  };

  const docStatus = (key: 'a' | 'b', id: string) =>
    firms[key].runTx(async (tx: Tx) => {
      const [row] = await tx.select().from(documents).where(eq(documents.id, id));
      return row;
    });

  const messageByMessageId = (key: 'a' | 'b', messageId: string) =>
    firms[key].runTx(async (tx: Tx) => {
      const [row] = await tx.select().from(messages)
        .where(and(eq(messages.tenantId, firms[key].id), eq(messages.messageId, messageId)));
      return row;
    });

  // ------------------------------------------------------------------ receipt detection

  it('marks a document received when the client replies with an attachment', async () => {
    const { documentId, requestId } = await openRequest('a', 'ops@sharma-a.example');
    const replyId = `reply-${randomUUID()}@sharma-a.example`;

    const result = await ingest(firms.a.runTx, firms.a.id, mime(
      'From: Sharma Traders <ops@sharma-a.example>',
      'To: office@ca.test.invalid',
      'Subject: Re: Sales register for August',
      `Message-ID: <${replyId}>`,
      `In-Reply-To: <${requestId}>`,
      'Content-Type: multipart/mixed; boundary="B"',
      '',
      '--B', 'Content-Type: text/plain', '', 'Attached.', '',
      '--B',
      'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename="sales-register-aug.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0xLjQKJSVFT0Y=',
      '',
      '--B--', '',
    ));

    assert.equal(result.ingested, true);
    if (!result.ingested) return;
    assert.equal(result.decision.action.type, 'document_received');
    assert.match(result.applied, /received/);

    const doc = await docStatus('a', documentId);
    assert.equal(doc!.status, 'received');
    assert.ok(doc!.receivedAt, 'status and received_at move together, as the CHECK requires');

    // The message row itself: filed against the document, in the thread, with the attachment
    // recorded as metadata and no bytes.
    const row = await messageByMessageId('a', replyId);
    assert.equal(row!.direction, 'inbound');
    assert.equal(row!.status, 'received');
    assert.equal(row!.entityRef, `document:${documentId}`);
    assert.equal(row!.threadId, requestId);
    assert.deepEqual(row!.attachments, [{
      filename: 'sales-register-aug.pdf',
      contentType: 'application/pdf',
      size: 14,
      inline: false,
    }]);
    assert.doesNotMatch(JSON.stringify(row!.attachments), /JVBERi/,
      'metadata only: the bytes must not be in the database');
  });

  it('does not mark it received on a reply that only promises to send it', async () => {
    const { documentId, requestId } = await openRequest('a', 'ops@sharma-promise.example');
    const result = await ingest(firms.a.runTx, firms.a.id, mime(
      'From: ops@sharma-promise.example',
      `Message-ID: <p-${randomUUID()}@sharma-promise.example>`,
      `In-Reply-To: <${requestId}>`,
      'Content-Type: text/plain',
      '', 'Will send it tomorrow.', '',
    ));
    assert.equal(result.ingested, true);
    assert.equal((await docStatus('a', documentId))!.status, 'pending');
  });

  it('does not mark it received on a bounce carrying our own request back', async () => {
    // The false positive that would silently stop a chase that never reached anyone.
    const { documentId, requestId } = await openRequest('a', 'ops@sharma-bounce.example');
    const result = await ingest(firms.a.runTx, firms.a.id, mime(
      'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      'To: office@ca.test.invalid',
      'Subject: Delivery Status Notification (Failure)',
      `Message-ID: <dsn-${randomUUID()}@googlemail.com>`,
      `In-Reply-To: <${requestId}>`,
      'Auto-Submitted: auto-replied',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"',
      '',
      '--B', 'Content-Type: text/plain', '', 'Address not found', '',
      '--B',
      'Content-Type: message/rfc822',
      'Content-Disposition: attachment; filename="original.eml"',
      '',
      'From: office@ca.test.invalid',
      'Subject: Sales register for August',
      '',
      'Please send the sales register.',
      '',
      '--B--', '',
    ));

    assert.equal(result.ingested, true);
    assert.equal((await docStatus('a', documentId))!.status, 'pending',
      'a bounce is not a document arriving');
    if (!result.ingested) return;
    assert.equal(result.decision.autoReply, false);
  });

  it('is idempotent when the same receipt arrives twice', async () => {
    const { documentId, requestId } = await openRequest('a', 'ops@sharma-twice.example');
    const messageId = `twice-${randomUUID()}@sharma-twice.example`;
    const raw = mime(
      'From: ops@sharma-twice.example',
      `Message-ID: <${messageId}>`,
      `In-Reply-To: <${requestId}>`,
      'Content-Type: multipart/mixed; boundary="B"',
      '', '--B', 'Content-Type: text/plain', '', 'Attached.', '',
      '--B', 'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename="r.pdf"',
      'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQK', '',
      '--B--', '',
    );

    const first = await ingest(firms.a.runTx, firms.a.id, raw);
    const firstAt = (await docStatus('a', documentId))!.receivedAt;
    const second = await ingest(firms.a.runTx, firms.a.id, raw);

    assert.equal(first.ingested, true);
    assert.equal(second.ingested, false);
    assert.equal(second.ingested === false && second.reason, 'duplicate');
    assert.deepEqual((await docStatus('a', documentId))!.receivedAt, firstAt,
      'the receipt time is not rewritten by a redelivery');
  });

  // ------------------------------------------------------------------ loop safety

  it('blocks a deliberate mail loop', async () => {
    // The plan's exit criterion: "a deliberate mail loop attempt blocked". Every one of these
    // is a message a real automated system sends, and every one must be recorded and answered
    // with silence.
    const attempts: Array<{ name: string; headers: string[] }> = [
      { name: 'our own marker reflected back', headers: [`${LOOP_HEADER}: ${LOOP_HEADER_VALUE}`] },
      { name: 'RFC 3834 auto-generated', headers: ['Auto-Submitted: auto-generated'] },
      { name: 'an out-of-office', headers: ['Auto-Submitted: auto-replied'] },
      { name: 'bulk precedence', headers: ['Precedence: bulk'] },
      { name: 'a mailing list', headers: ['List-Id: <ca.list.example>'] },
      { name: 'a null return path', headers: ['Return-Path: <>'] },
      { name: 'Microsoft suppression', headers: ['X-Auto-Response-Suppress: All'] },
      { name: 'the classic X-Loop', headers: ['X-Loop: office@ca.test.invalid'] },
    ];

    for (const attempt of attempts) {
      const messageId = `loop-${randomUUID()}@robot.example`;
      const result = await ingest(firms.a.runTx, firms.a.id, mime(
        'From: robot@robot.example',
        'To: office@ca.test.invalid',
        'Subject: Re: Sales register for August',
        `Message-ID: <${messageId}>`,
        ...attempt.headers,
        'Content-Type: text/plain',
        '', 'This is a machine writing.', '',
      ));

      assert.equal(result.ingested, true, attempt.name);
      if (!result.ingested) continue;
      assert.equal(result.decision.autoReply, false, attempt.name);
      assert.ok(result.decision.autoReplyBlockedBy, `${attempt.name} must record a reason`);
      assert.equal(result.decision.action.type, 'ignore', attempt.name);

      // Recorded, with the reason, because "why did nothing happen" has to be answerable.
      const row = await messageByMessageId('a', messageId);
      assert.ok(row, attempt.name);
      assert.equal(row!.status, 'received', attempt.name);
      assert.ok(row!.error, `${attempt.name}: the reason is stored on the row`);
    }

    // And none of them became a lead, which is the other half of the damage.
    const robotLeads = await firms.a.runTx((tx: Tx) => tx.select().from(leads)
      .where(and(eq(leads.tenantId, firms.a.id), eq(leads.email, 'robot@robot.example'))));
    assert.equal(robotLeads.length, 0);
  });

  it('rate-limits a contact that floods us, even with innocent headers', async () => {
    // A loop that does not announce itself. The fourth message in the hour gets no reply,
    // and the rate limit is counted from what we decided to send, not from what has left.
    const contact = 'flood@stranger.example';
    await firms.a.runTx(async (tx: Tx) => {
      for (let i = 0; i < 3; i++) {
        await tx.insert(messages).values({
          tenantId: firms.a.id,
          direction: 'outbound',
          contact,
          subject: `Reply ${i}`,
          body: 'B',
          status: 'queued',
        });
      }
    });

    const result = await ingest(firms.a.runTx, firms.a.id, mime(
      `From: ${contact}`,
      `Message-ID: <flood-${randomUUID()}@stranger.example>`,
      'Content-Type: text/plain',
      '', 'Hello again.', '',
    ));
    assert.equal(result.ingested, true);
    if (!result.ingested) return;
    assert.equal(result.decision.autoReply, false);
    assert.match(result.decision.autoReplyBlockedBy ?? '', /rate limit/);
  });

  // ------------------------------------------------------------------ routing

  it('turns a stranger into a lead, once', async () => {
    const email = `newcomer-${randomUUID().slice(0, 8)}@stranger.example`;
    const first = await ingest(firms.a.runTx, firms.a.id, mime(
      `From: New Business <${email}>`,
      'Subject: Need help with GST registration',
      `Message-ID: <enq1-${randomUUID()}@stranger.example>`,
      'Content-Type: text/plain',
      '', 'We are a new firm and need GST registration.', '',
    ));
    assert.equal(first.ingested, true);
    if (!first.ingested) return;
    assert.equal(first.decision.action.type, 'new_lead');
    assert.match(first.applied, /lead .* created/);

    const [lead] = await firms.a.runTx((tx: Tx) => tx.select().from(leads)
      .where(and(eq(leads.tenantId, firms.a.id), eq(leads.email, email))));
    assert.ok(lead);
    assert.equal(lead!.name, 'New Business');
    assert.equal(lead!.source, 'email');
    assert.match(lead!.requirement ?? '', /GST registration/);

    // A second, different message from the same stranger must not create a second lead —
    // this is Phase 0's duplicate-lead problem.
    const second = await ingest(firms.a.runTx, firms.a.id, mime(
      `From: ${email}`,
      'Subject: Following up',
      `Message-ID: <enq2-${randomUUID()}@stranger.example>`,
      'Content-Type: text/plain',
      '', 'Any update?', '',
    ));
    assert.equal(second.ingested, true);
    if (!second.ingested) return;
    assert.equal(second.decision.action.type, 'lead_reply');
    assert.equal(second.decision.entityRef, `lead:${lead!.id}`);

    const all = await firms.a.runTx((tx: Tx) => tx.select().from(leads)
      .where(and(eq(leads.tenantId, firms.a.id), eq(leads.email, email))));
    assert.equal(all.length, 1, 'one enquirer, one lead');
  });

  it("files a known client's reply against the thread's entity", async () => {
    const email = 'ops@sharma-known.example';
    const { clientId, documentId, requestId } = await openRequest('a', email);
    const messageId = `known-${randomUUID()}@sharma-known.example`;

    const result = await ingest(firms.a.runTx, firms.a.id, mime(
      `From: ${email}`,
      `Message-ID: <${messageId}>`,
      `References: <${requestId}>`,
      'Content-Type: text/plain',
      '', 'Working on it.', '',
    ));
    assert.equal(result.ingested, true);
    if (!result.ingested) return;
    assert.equal(result.decision.action.type, 'client_reply');
    assert.equal(
      result.decision.action.type === 'client_reply' && result.decision.action.clientId,
      clientId,
    );
    const row = await messageByMessageId('a', messageId);
    assert.equal(row!.entityRef, `document:${documentId}`);
    // The References chain is stored, so attempt 3 of the chase can thread onto this reply.
    assert.equal(row!.referencesHeader, `<${requestId}>`);
  });

  it('matches a client whose mail client capitalised their own address', async () => {
    const email = 'ops@sharma-case.example';
    const { clientId } = await openRequest('a', email);
    const result = await ingest(firms.a.runTx, firms.a.id, mime(
      'From: OPS@Sharma-Case.Example',
      `Message-ID: <case-${randomUUID()}@sharma-case.example>`,
      'Content-Type: text/plain',
      '', 'Hello.', '',
    ));
    assert.equal(result.ingested, true);
    if (!result.ingested) return;
    assert.equal(
      result.decision.action.type === 'client_reply' && result.decision.action.clientId,
      clientId,
      'otherwise a client gets filed as a new lead for capitalising their own address',
    );
  });

  it('records a message with no Message-ID and dedupes it on a synthesised one', async () => {
    const raw = mime(
      'From: formbot@webform.example',
      'Subject: Enquiry from the website',
      'Date: Mon, 24 Aug 2026 10:00:00 +0530',
      'Content-Type: text/plain',
      '', 'Please call me about ITR filing.', '',
    );
    const first = await ingest(firms.a.runTx, firms.a.id, raw);
    const second = await ingest(firms.a.runTx, firms.a.id, raw);

    assert.equal(first.ingested, true);
    if (!first.ingested) return;
    assert.match(first.messageId, /^synthesised-[0-9a-f]{32}@no-message-id\.invalid$/,
      '.invalid is reserved, so a synthesised id can never collide with a real one');
    assert.equal(second.ingested, false, 'and it dedupes like any other');
  });

  // ------------------------------------------------------------------ tenancy

  it('keeps two tenants apart when the same client writes to both', async () => {
    const email = 'shared@bothfirms.example';
    const a = await openRequest('a', email);
    const b = await openRequest('b', email);

    // The same person replies to firm A's request only.
    await ingest(firms.a.runTx, firms.a.id, mime(
      `From: ${email}`,
      `Message-ID: <shared-${randomUUID()}@bothfirms.example>`,
      `In-Reply-To: <${a.requestId}>`,
      'Content-Type: multipart/mixed; boundary="B"',
      '', '--B', 'Content-Type: text/plain', '', 'Attached.', '',
      '--B', 'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename="a.pdf"',
      'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQK', '',
      '--B--', '',
    ));

    assert.equal((await docStatus('a', a.documentId))!.status, 'received');
    assert.equal((await docStatus('b', b.documentId))!.status, 'pending',
      "firm B's chase is untouched by a reply to firm A");
  });

  it('cannot resolve a thread belonging to another tenant', async () => {
    // The In-Reply-To names firm A's request; firm B must not find it.
    const a = await openRequest('a', 'ops@sharma-cross.example');
    const messageId = `cross-${randomUUID()}@attacker.example`;
    const result = await ingest(firms.b.runTx, firms.b.id, mime(
      'From: attacker@attacker.example',
      `Message-ID: <${messageId}>`,
      `In-Reply-To: <${a.requestId}>`,
      'Content-Type: multipart/mixed; boundary="B"',
      '', '--B', 'Content-Type: text/plain', '', 'Here you go.', '',
      '--B', 'Content-Type: application/pdf',
      'Content-Disposition: attachment; filename="not-theirs.pdf"',
      'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQK', '',
      '--B--', '',
    ));

    assert.equal(result.ingested, true);
    if (!result.ingested) return;
    assert.notEqual(result.decision.action.type, 'document_received',
      "quoting another tenant's Message-ID must not mark their document received");
    assert.equal((await docStatus('a', a.documentId))!.status, 'pending');
  });

  it('lets the same Message-ID exist for two tenants', async () => {
    // The dedupe index is (tenant_id, message_id): two firms may legitimately both receive a
    // copy of the same broadcast, and one must not swallow the other's.
    const messageId = `broadcast-${randomUUID()}@sender.example`;
    const raw = mime(
      'From: sender@sender.example',
      'Subject: Circular',
      `Message-ID: <${messageId}>`,
      'Content-Type: text/plain',
      '', 'Notice for all firms.', '',
    );
    const a = await ingest(firms.a.runTx, firms.a.id, raw);
    const b = await ingest(firms.b.runTx, firms.b.id, raw);
    assert.equal(a.ingested, true);
    assert.equal(b.ingested, true);
  });

  // ------------------------------------------------------------------ polling

  it('polls a mailbox, advances the cursor, and dedupes on the next poll', async () => {
    const email = 'ops@sharma-poll.example';
    const { documentId, requestId } = await openRequest('a', email);
    const mailbox = `POLL-${randomUUID().slice(0, 8)}`;

    const box = new FakeMailbox([
      {
        uid: 101,
        raw: mime(
          `From: ${email}`,
          `Message-ID: <poll1-${randomUUID()}@sharma-poll.example>`,
          `In-Reply-To: <${requestId}>`,
          'Content-Type: multipart/mixed; boundary="B"',
          '', '--B', 'Content-Type: text/plain', '', 'Attached.', '',
          '--B', 'Content-Type: application/pdf',
          'Content-Disposition: attachment; filename="p.pdf"',
          'Content-Transfer-Encoding: base64', '', 'JVBERi0xLjQK', '',
          '--B--', '',
        ),
      },
      {
        uid: 102,
        raw: mime(
          'From: robot@robot.example',
          `Message-ID: <poll2-${randomUUID()}@robot.example>`,
          'Auto-Submitted: auto-generated',
          'Content-Type: text/plain', '', 'machine', '',
        ),
      },
    ], { uidValidity: 900, uidNext: 103 });

    const first = await pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox });
    assert.equal(first.fetched, 2);
    assert.equal(first.ingested, 2);
    assert.equal(first.duplicates, 0);
    assert.equal(first.lastUid, 102);
    assert.equal(first.uidValidityChanged, false);
    assert.equal((await docStatus('a', documentId))!.status, 'received');
    assert.equal(box.closed, 1, 'the connection is always closed');

    // The cursor is recorded, so the second poll fetches nothing at all.
    const [state] = await firms.a.runTx((tx: Tx) => tx.select().from(mailboxState)
      .where(and(eq(mailboxState.tenantId, firms.a.id), eq(mailboxState.mailbox, mailbox))));
    assert.equal(state!.lastUid, 102);
    assert.equal(state!.uidValidity, 900);
    assert.ok(state!.lastPolledAt);
    assert.equal(state!.lastError, null);

    const second = await pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox });
    assert.equal(second.fetched, 0, 'the cursor spares us refetching the whole mailbox');
  });

  it('re-reads the mailbox when the server renumbers, and dedupes the lot', async () => {
    // UIDVALIDITY is the check that cannot be skipped: asking for "everything after UID 102"
    // in a new generation can silently skip every message that follows, forever.
    const mailbox = `UIDV-${randomUUID().slice(0, 8)}`;
    const raw = mime(
      'From: someone@stranger-uidv.example',
      'Subject: Enquiry',
      `Message-ID: <uidv-${randomUUID()}@stranger-uidv.example>`,
      'Content-Type: text/plain', '', 'Hello.', '',
    );
    const box = new FakeMailbox([{ uid: 500, raw }], { uidValidity: 111, uidNext: 501 });

    const first = await pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox });
    assert.equal(first.ingested, 1);
    assert.equal(first.lastUid, 500);

    // The server restores from a backup: same message, new low UID, new UIDVALIDITY.
    box.setStatus({ uidValidity: 222, uidNext: 2 });
    box.setMessages([{ uid: 1, raw }]);

    const second = await pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox });
    assert.equal(second.uidValidityChanged, true, 'the cursor is reset, not trusted');
    assert.equal(second.fetched, 1, 'so UID 1 is visible again rather than skipped forever');
    assert.equal(second.duplicates, 1, 'and the unique index is what stops it being acted on');
    assert.equal(second.ingested, 0);

    const [state] = await firms.a.runTx((tx: Tx) => tx.select().from(mailboxState)
      .where(and(eq(mailboxState.tenantId, firms.a.id), eq(mailboxState.mailbox, mailbox))));
    assert.equal(state!.uidValidity, 222);
    assert.equal(state!.lastUid, 1);
  });

  it('survives an unparseable message and keeps going', async () => {
    const mailbox = `JUNK-${randomUUID().slice(0, 8)}`;
    const good = mime(
      'From: fine@stranger-junk.example',
      'Subject: Enquiry',
      `Message-ID: <good-${randomUUID()}@stranger-junk.example>`,
      'Content-Type: text/plain', '', 'Hello.', '',
    );
    const box = new FakeMailbox([
      { uid: 1, raw: '  not a message at all' },
      { uid: 2, raw: good },
    ], { uidValidity: 1, uidNext: 3 });

    const report = await pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox });
    assert.equal(report.fetched, 2);
    // Whether the junk parses to an empty message or fails outright, what matters is that the
    // real one after it was processed — one hostile message must not stop the mailbox.
    assert.equal(report.lastUid, 2);
    assert.ok(report.ingested >= 1, 'the message after the junk was still ingested');
  });

  it('records a poll failure on the mailbox row rather than losing it', async () => {
    const mailbox = `FAIL-${randomUUID().slice(0, 8)}`;
    const box = new FakeMailbox([], { uidValidity: 7, uidNext: 1 });
    box.fetchSince = async function* fetchSince(): AsyncIterable<FetchedMessage> {
      throw new Error('connection reset by peer');
    };

    await assert.rejects(
      () => pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox }),
      /connection reset by peer/,
    );
    assert.equal(box.closed, 1, 'the connection is closed even on the failure path');

    const [state] = await firms.a.runTx((tx: Tx) => tx.select().from(mailboxState)
      .where(and(eq(mailboxState.tenantId, firms.a.id), eq(mailboxState.mailbox, mailbox))));
    assert.match(state!.lastError ?? '', /connection reset by peer/,
      'a tenant whose polling is broken has to be visible without reading logs');
  });

  it("cannot see another tenant's mailbox cursor", async () => {
    const mailbox = `RLS-${randomUUID().slice(0, 8)}`;
    const box = new FakeMailbox([], { uidValidity: 5, uidNext: 1 });
    await pollMailbox(firms.a.runTx, firms.a.id, box, { mailbox });

    const seenByB = await firms.b.runTx((tx: Tx) => tx.select().from(mailboxState)
      .where(eq(mailboxState.mailbox, mailbox)));
    assert.equal(seenByB.length, 0, "or one tenant's poller moves another's cursor");
  });
});
