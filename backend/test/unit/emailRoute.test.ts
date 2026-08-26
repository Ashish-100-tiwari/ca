/**
 * The routing table. Pure, so every case is a table row rather than a fixture database.
 *
 * The messages are built as real MIME and run through the parser rather than hand-assembled
 * as objects, because two of the rules here — receipt detection and the stranger gate — read
 * fields the parser derives (the loop verdict, the inline flag) and a hand-built object would
 * let a test pass while the pair disagreed in production.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseInbound, type InboundMessage } from '../../src/email/parse.ts';
import { parseEntityRef, route, type RouteContext } from '../../src/email/route.ts';

const DOC_ID = '11111111-1111-4111-8111-111111111111';
const LEAD_ID = '22222222-2222-4222-8222-222222222222';
const CLIENT_ID = '33333333-3333-4333-8333-333333333333';

const mime = (...lines: string[]): string => lines.join('\r\n');

const empty: RouteContext = { client: null, thread: null, lead: null, rateLimited: false };

const ctx = (over: Partial<RouteContext> = {}): RouteContext => ({ ...empty, ...over });

const docThread = (over: Partial<RouteContext> = {}): RouteContext =>
  ctx({ thread: { threadId: 'req-1@ca.example', entityRef: `document:${DOC_ID}` }, ...over });

/** A reply from a human, optionally carrying attachment parts. */
const reply = async (
  opts: { from?: string; headers?: string[]; parts?: string[] } = {},
): Promise<InboundMessage> => parseInbound(mime(
  `From: ${opts.from ?? 'Sharma Traders <ops@sharma.example>'}`,
  'To: office@ca.example',
  'Subject: Re: Sales register for August',
  'Message-ID: <reply-1@sharma.example>',
  'In-Reply-To: <req-1@ca.example>',
  ...(opts.headers ?? []),
  ...(opts.parts
    ? ['Content-Type: multipart/mixed; boundary="B"', '',
      '--B', 'Content-Type: text/plain', '', 'Attached.', '',
      ...opts.parts, '--B--', '']
    : ['Content-Type: text/plain', '', 'Attached.', '']),
));

const PDF_PART = [
  '--B',
  'Content-Type: application/pdf',
  'Content-Disposition: attachment; filename="sales-register.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  'JVBERi0xLjQKJSVFT0Y=',
  '',
];

describe('entity refs', () => {
  it('parses the kinds the API issues', () => {
    assert.deepEqual(parseEntityRef(`document:${DOC_ID}`), { kind: 'document', id: DOC_ID });
    assert.deepEqual(parseEntityRef(`lead:${LEAD_ID}`), { kind: 'lead', id: LEAD_ID });
  });

  it('rejects anything that is not one, rather than half-parsing it', () => {
    for (const bad of [null, undefined, '', 'document:', 'document:not-a-uuid', `${DOC_ID}`,
      `unknown:${DOC_ID}`, `document:${DOC_ID} extra`,
      // Postgres renders uuids lowercase, so an uppercase one did not come from our column.
      'document:AAAAAAAA-1111-4111-8111-111111111111']) {
      assert.equal(parseEntityRef(bad), null, JSON.stringify(bad));
    }
  });

  it('tolerates the surrounding whitespace a stored value may carry', () => {
    assert.deepEqual(parseEntityRef(`  document:${DOC_ID}  `), { kind: 'document', id: DOC_ID });
  });
});

describe('a message with no usable sender', () => {
  it('is recorded and ignored, never replied to', async () => {
    const msg = await parseInbound(mime('Subject: x', 'Message-ID: <a@b.example>', '', 'y', ''));
    const d = route(msg, empty);
    assert.equal(d.action.type, 'ignore');
    assert.equal(d.autoReply, false);
    assert.match(d.autoReplyBlockedBy ?? '', /From/);
  });
});

describe('document receipt detection', () => {
  it('marks the document received when a real attachment arrives in its thread', async () => {
    const d = route(await reply({ parts: PDF_PART }), docThread());
    assert.equal(d.action.type, 'document_received');
    assert.equal(d.action.type === 'document_received' && d.action.documentId, DOC_ID);
    assert.deepEqual(
      d.action.type === 'document_received' ? d.action.filenames : [],
      ['sales-register.pdf'],
    );
    assert.equal(d.entityRef, `document:${DOC_ID}`);
    assert.equal(d.threadId, 'req-1@ca.example');
  });

  it('does not fire on a reply with no attachment', async () => {
    const d = route(await reply(), docThread());
    assert.notEqual(d.action.type, 'document_received');
    assert.equal(d.action.type, 'none');
  });

  it('does not fire on a signature logo', async () => {
    // The single most likely false positive: every client whose signature has an image would
    // otherwise have their document marked received the moment they said "will send tomorrow".
    const d = route(await reply({
      parts: [
        '--B',
        'Content-Type: image/png',
        'Content-ID: <logo>',
        'Content-Disposition: inline; filename="logo.png"',
        'Content-Transfer-Encoding: base64',
        '',
        'iVBORw0KGgo=',
        '',
      ],
    }), docThread());
    assert.equal(d.action.type, 'none');
  });

  it('does not fire on a bounce that quotes our own request back at us', async () => {
    // The subtle one. A DSN is a multipart/report carrying the original message — our
    // attachments included — from a thread whose entity_ref is the document. Without the loop
    // verdict and the content-type filter this is indistinguishable from the client replying,
    // and the chase would stop having never reached anyone.
    const bounce = await parseInbound(mime(
      'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      'To: office@ca.example',
      'Subject: Delivery Status Notification (Failure)',
      'Message-ID: <dsn-1@googlemail.com>',
      'In-Reply-To: <req-1@ca.example>',
      'Auto-Submitted: auto-replied',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"',
      '',
      '--B', 'Content-Type: text/plain', '', 'Address not found', '',
      '--B', 'Content-Type: message/delivery-status', '', 'Status: 5.1.1', '',
      '--B',
      'Content-Type: message/rfc822',
      'Content-Disposition: attachment; filename="original.eml"',
      '',
      'From: office@ca.example',
      'Subject: Sales register for August',
      '',
      'Please send it.',
      '',
      '--B--',
      '',
    ));
    const d = route(bounce, docThread());
    assert.notEqual(d.action.type, 'document_received');
    assert.equal(d.autoReply, false);
  });

  it('does not fire on an out-of-office that attaches the original', async () => {
    // Some corporate gateways do this. Same shape as the bounce, different header.
    const d = route(await reply({
      headers: ['Auto-Submitted: auto-replied'],
      parts: PDF_PART,
    }), docThread());
    assert.notEqual(d.action.type, 'document_received');
    assert.equal(d.autoReply, false);
  });

  it('does not fire on a message/rfc822 part even from a human', async () => {
    const d = route(await reply({
      parts: [
        '--B',
        'Content-Type: message/rfc822',
        'Content-Disposition: attachment; filename="forwarded.eml"',
        '',
        'From: someone@else.example',
        '',
        'body',
        '',
      ],
    }), docThread());
    assert.equal(d.action.type, 'none');
  });

  it('still fires when the sender is rate limited, because no mail is sent by it', async () => {
    // The rate limit governs writing back, not whether a file arrived. Suppressing the
    // receipt here would leave the chase running against a document the firm already has.
    const d = route(await reply({ parts: PDF_PART }), docThread({ rateLimited: true }));
    assert.equal(d.action.type, 'document_received');
    assert.equal(d.autoReply, false, 'but nothing may be sent');
    assert.match(d.autoReplyBlockedBy ?? '', /rate limit/);
  });

  it('does not fire for a thread whose entity is not a document', async () => {
    const d = route(await reply({ parts: PDF_PART }), ctx({
      thread: { threadId: 't1', entityRef: `invoice:${DOC_ID}` },
    }));
    assert.equal(d.action.type, 'none');
    assert.equal(d.entityRef, `invoice:${DOC_ID}`);
  });
});

describe('a known client', () => {
  const client = { id: CLIENT_ID, clientRef: 'CL-001' };

  it("resolves against the open thread's entity_ref", async () => {
    const d = route(await reply(), ctx({ client, thread: {
      threadId: 'req-1@ca.example', entityRef: `invoice:${DOC_ID}`,
    } }));
    assert.equal(d.action.type, 'client_reply');
    assert.equal(d.entityRef, `invoice:${DOC_ID}`);
    assert.equal(d.threadId, 'req-1@ca.example');
    assert.equal(d.autoReply, true);
  });

  it('is filed against the client itself when writing out of the blue', async () => {
    const d = route(await reply(), ctx({ client }));
    assert.equal(d.action.type, 'client_reply');
    assert.equal(d.entityRef, `client:${CLIENT_ID}`);
    assert.equal(d.threadId, null);
  });

  it('never becomes a lead, even with an open lead on the same address', async () => {
    const d = route(await reply(), ctx({ client, lead: { id: LEAD_ID } }));
    assert.equal(d.action.type, 'client_reply');
  });

  it('is still filed when their reply is an auto-reply, but gets no answer', async () => {
    const d = route(await reply({ headers: ['Auto-Submitted: auto-replied'] }), ctx({ client }));
    assert.equal(d.action.type, 'client_reply');
    assert.equal(d.autoReply, false);
  });
});

describe('leads', () => {
  it('makes a stranger a new lead', async () => {
    const d = route(await reply({ from: 'newcomer@stranger.example' }), empty);
    assert.equal(d.action.type, 'new_lead');
    assert.equal(d.entityRef, null);
    assert.equal(d.threadId, null);
    assert.equal(d.autoReply, true);
  });

  it('files a reply inside a lead thread against that lead', async () => {
    const d = route(await reply({ from: 'newcomer@stranger.example' }), ctx({
      thread: { threadId: 'opener@ca.example', entityRef: `lead:${LEAD_ID}` },
    }));
    assert.equal(d.action.type, 'lead_reply');
    assert.equal(d.action.type === 'lead_reply' && d.action.leadId, LEAD_ID);
  });

  it('reuses an existing open lead rather than creating a second one', async () => {
    // Phase 0's duplicate-lead problem came from exactly this path.
    const d = route(await reply({ from: 'newcomer@stranger.example' }),
      ctx({ lead: { id: LEAD_ID } }));
    assert.equal(d.action.type, 'lead_reply');
    assert.equal(d.entityRef, `lead:${LEAD_ID}`);
  });

  it('does not create a lead from a mailing list', async () => {
    // Otherwise the one screen the firm uses to decide who to call fills up with digests.
    const d = route(await reply({
      from: 'digest@list.example',
      headers: ['List-Id: <ca.list.example>'],
    }), empty);
    assert.equal(d.action.type, 'ignore');
    assert.equal(d.autoReply, false);
  });

  it('does not create a lead from a bounce', async () => {
    const d = route(await reply({
      from: 'mailer-daemon@googlemail.com',
      headers: ['Return-Path: <>'],
    }), empty);
    assert.equal(d.action.type, 'ignore');
  });

  it('does not create a lead from our own mail reflected back', async () => {
    const d = route(await reply({
      from: 'forwarder@relay.example',
      headers: ['X-CA-Automation: ca-firm-automation'],
    }), empty);
    assert.equal(d.action.type, 'ignore');
    assert.match(d.autoReplyBlockedBy ?? '', /x-ca-automation/i);
  });
});

describe('the reply gate', () => {
  it('blocks a reply to a noreply address while still recording the message', async () => {
    const d = route(await reply({ from: 'noreply@bank.example' }), empty);
    assert.equal(d.autoReply, false);
    assert.match(d.autoReplyBlockedBy ?? '', /unattended or role address/);
    // Recorded and even routed — the gate governs sending, not filing.
    assert.equal(d.action.type, 'new_lead');
  });

  it('blocks a reply once the per-contact hourly limit is reached', async () => {
    const d = route(await reply(), ctx({ rateLimited: true }));
    assert.equal(d.autoReply, false);
    assert.match(d.autoReplyBlockedBy ?? '', /rate limit/);
  });

  it('gives exactly one reason, the most certain one', async () => {
    // Both a role address and rate limited; the loop verdict outranks both.
    const d = route(await reply({
      from: 'noreply@bank.example',
      headers: ['Precedence: bulk'],
    }), ctx({ rateLimited: true }));
    assert.equal(d.autoReply, false);
    assert.match(d.autoReplyBlockedBy ?? '', /Precedence: bulk/);
  });

  it('permits a reply to an ordinary human message', async () => {
    const d = route(await reply(), empty);
    assert.equal(d.autoReply, true);
    assert.equal(d.autoReplyBlockedBy, null);
  });
});

describe('threads we cannot attribute', () => {
  it('records a reply into a thread with no entity, and does nothing else', async () => {
    const d = route(await reply({ from: 'stranger@x.example' }),
      ctx({ thread: { threadId: 't1', entityRef: null } }));
    assert.equal(d.action.type, 'none');
    assert.equal(d.threadId, 't1');
    assert.equal(d.entityRef, null);
    // Not a new lead: they are replying to something we sent, so a lead already existed or
    // the firm wrote to them by hand. Creating one here would duplicate either way.
  });
});
