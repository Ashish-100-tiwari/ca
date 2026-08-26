/**
 * The MIME parser, driven with raw RFC 5322 bytes rather than a stub.
 *
 * Deliberate: the interesting failures here are all about how real mail clients encode
 * things, so a test that hands the parser a pre-built object would only prove the mapping
 * code runs. Every message below is a shape that arrives in practice.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  documentAttachments, htmlToText, MAX_BODY_CHARS, parseInbound,
} from '../../src/email/parse.ts';

/** Joins with CRLF, because a bare LF header block is not what a server delivers. */
const mime = (...lines: string[]): string => lines.join('\r\n');

const PLAIN = mime(
  'From: Sharma Traders <OPS@Sharma.Example>',
  'To: office@ca.example',
  'Subject: Re: Sales register for August',
  'Message-ID: <reply-1@sharma.example>',
  'In-Reply-To: <request-1@ca.example>',
  'References: <request-1@ca.example>',
  'Date: Mon, 24 Aug 2026 09:15:00 +0530',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Sending it tomorrow.',
  '',
);

describe('parsing a plain reply', () => {
  it('normalises the sender and keeps the display name separately', async () => {
    const msg = await parseInbound(PLAIN);
    assert.equal(msg.from, 'ops@sharma.example');
    assert.equal(msg.fromName, 'Sharma Traders');
    assert.deepEqual(msg.to, ['office@ca.example']);
  });

  it('reads the ids and folds In-Reply-To into the References chain', async () => {
    const msg = await parseInbound(PLAIN);
    assert.equal(msg.messageId, 'reply-1@sharma.example');
    assert.equal(msg.inReplyTo, 'request-1@ca.example');
    // One place for the router to look, whichever header the client happened to set.
    assert.deepEqual(msg.references, ['request-1@ca.example']);
  });

  it('keeps the body and the date', async () => {
    const msg = await parseInbound(PLAIN);
    assert.equal(msg.text.trim(), 'Sending it tomorrow.');
    assert.equal(msg.date?.toISOString(), '2026-08-24T03:45:00.000Z');
  });

  it('treats an ordinary reply as replyable', async () => {
    assert.deepEqual((await parseInbound(PLAIN)).loop, { autoReply: true });
  });
});

describe('References the client set inconsistently', () => {
  it('folds In-Reply-To in when there is no References header at all', async () => {
    // Common: several clients set one and not the other.
    const msg = await parseInbound(mime(
      'From: a@x.example', 'Message-ID: <r@x.example>', 'In-Reply-To: <orig@ca.example>',
      '', 'ok', '',
    ));
    assert.deepEqual(msg.references, ['orig@ca.example']);
  });

  it('keeps the full chain in order, oldest first', async () => {
    const msg = await parseInbound(mime(
      'From: a@x.example', 'Message-ID: <r4@x.example>',
      'References: <r1@ca.example> <r2@x.example> <r3@ca.example>',
      'In-Reply-To: <r3@ca.example>',
      '', 'ok', '',
    ));
    assert.deepEqual(msg.references,
      ['r1@ca.example', 'r2@x.example', 'r3@ca.example']);
  });

  it('handles a folded References header spanning several lines', async () => {
    const msg = await parseInbound(mime(
      'From: a@x.example', 'Message-ID: <r@x.example>',
      'References: <r1@ca.example>', "\t<r2@ca.example>", ' <r3@ca.example>',
      '', 'ok', '',
    ));
    assert.deepEqual(msg.references, ['r1@ca.example', 'r2@ca.example', 'r3@ca.example']);
  });
});

describe('a message with no Message-ID', () => {
  it('parses, reporting null rather than throwing', async () => {
    const msg = await parseInbound(mime('From: a@x.example', 'Subject: hi', '', 'body', ''));
    assert.equal(msg.messageId, null);
    assert.equal(msg.from, 'a@x.example');
  });
});

describe('an HTML-only message', () => {
  it('produces readable text, so the audit trail is not blank', async () => {
    const msg = await parseInbound(mime(
      'From: a@x.example',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Attached the <b>sales register</b>.</p><p>Thanks &amp; regards</p>',
      '',
    ));
    assert.match(msg.text, /Attached the sales register\./);
    assert.match(msg.text, /Thanks & regards/);
    assert.doesNotMatch(msg.text, /<p>/);
  });

  it('strips script and style content rather than rendering it as text', () => {
    assert.equal(htmlToText('<style>p{color:red}</style><p>Hi</p>'), 'Hi');
    assert.equal(htmlToText('<script>alert(1)</script>Hi'), 'Hi');
  });

  it('decodes entities once, so &amp;lt; does not become a tag', () => {
    assert.equal(htmlToText('a &amp;lt;b&amp;gt; c'), 'a &lt;b&gt; c');
  });
});

// A real attachment plus a signature logo, which is the shape that decides whether receipt
// detection works or fires at random.
const WITH_ATTACHMENT = mime(
  'From: Sharma Traders <ops@sharma.example>',
  'To: office@ca.example',
  'Subject: Re: Sales register for August',
  'Message-ID: <reply-2@sharma.example>',
  'In-Reply-To: <request-1@ca.example>',
  'Content-Type: multipart/mixed; boundary="OUTER"',
  '',
  '--OUTER',
  'Content-Type: multipart/related; boundary="INNER"',
  '',
  '--INNER',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Attached.</p><img src="cid:logo123">',
  '',
  '--INNER',
  'Content-Type: image/png',
  'Content-ID: <logo123>',
  'Content-Disposition: inline; filename="signature-logo.png"',
  'Content-Transfer-Encoding: base64',
  '',
  'iVBORw0KGgo=',
  '',
  '--INNER--',
  '',
  '--OUTER',
  'Content-Type: application/pdf',
  'Content-Disposition: attachment; filename="sales-register-aug.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  'JVBERi0xLjQKJSVFT0Y=',
  '',
  '--OUTER--',
  '',
);

describe('attachments', () => {
  it('records both parts, so the audit trail is complete', async () => {
    const msg = await parseInbound(WITH_ATTACHMENT);
    const names = msg.attachments.map((a) => a.filename).sort();
    assert.deepEqual(names, ['sales-register-aug.pdf', 'signature-logo.png']);
  });

  it('marks the signature logo inline and the PDF not', async () => {
    const msg = await parseInbound(WITH_ATTACHMENT);
    const byName = new Map(msg.attachments.map((a) => [a.filename, a]));
    assert.equal(byName.get('signature-logo.png')?.inline, true);
    assert.equal(byName.get('sales-register-aug.pdf')?.inline, false);
  });

  it('counts only the PDF as a possible document', async () => {
    // The whole point: without this, every reply from a client whose signature has an image
    // marks their document received.
    const docs = documentAttachments(await parseInbound(WITH_ATTACHMENT));
    assert.equal(docs.length, 1);
    assert.equal(docs[0]!.filename, 'sales-register-aug.pdf');
    assert.equal(docs[0]!.contentType, 'application/pdf');
    assert.ok(docs[0]!.size > 0);
  });

  it('names an unnamed part rather than dropping it', async () => {
    const msg = await parseInbound(mime(
      'From: a@x.example',
      'Content-Type: multipart/mixed; boundary="B"',
      '',
      '--B', 'Content-Type: text/plain', '', 'see attached', '',
      '--B', 'Content-Type: application/octet-stream',
      'Content-Disposition: attachment', 'Content-Transfer-Encoding: base64', '',
      'AAAA', '',
      '--B--', '',
    ));
    assert.equal(msg.attachments.length, 1);
    assert.equal(msg.attachments[0]!.filename, '(unnamed)');
  });
});

describe('the loop verdict, computed during parsing', () => {
  it('flags an out-of-office auto-reply', async () => {
    const msg = await parseInbound(mime(
      'From: ops@sharma.example',
      'Subject: Automatic reply: Sales register',
      'Auto-Submitted: auto-replied',
      'Message-ID: <ooo@sharma.example>',
      '', 'I am on leave.', '',
    ));
    assert.equal(msg.loop.autoReply, false);
  });

  it('flags a mailing list, from a header mailparser does not model', async () => {
    // The reason parse.ts merges headerLines in: List-Id is not part of ParsedMail.
    const msg = await parseInbound(mime(
      'From: digest@list.example',
      'List-Id: CA practitioners <ca.list.example>',
      'Message-ID: <d@list.example>',
      '', 'digest', '',
    ));
    assert.equal(msg.loop.autoReply, false);
    assert.match(msg.loop.autoReply === false ? msg.loop.reason : '', /list-id/i);
  });

  it('exposes parameterised headers as their text, not as [object Object]', async () => {
    // mailparser models Content-Type as {value, params}. Stringifying that gives
    // '[object Object]', and a loop guard looking for 'multipart/report' in it then answers
    // no on every bounce Gmail sends. Hence raw header lines rather than the parsed map.
    const msg = await parseInbound(mime(
      'From: a@x.example',
      'Content-Type: multipart/mixed; boundary="B"',
      'Content-Disposition: inline',
      '', '--B', 'Content-Type: text/plain', '', 'x', '', '--B--', '',
    ));
    for (const [name, value] of Object.entries(msg.headers)) {
      assert.doesNotMatch(String(value), /\[object Object\]/, name);
    }
    assert.match(String(msg.headers['content-type']), /^multipart\/mixed; boundary="B"$/);
  });

  it('flags a bounce', async () => {
    const msg = await parseInbound(mime(
      'From: mailer-daemon@googlemail.com',
      'Subject: Delivery Status Notification (Failure)',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="B"',
      'Message-ID: <dsn@googlemail.com>',
      '',
      '--B', 'Content-Type: text/plain', '', 'Address not found', '',
      '--B--', '',
    ));
    assert.equal(msg.loop.autoReply, false);
  });
});

describe('bounds on a message from a stranger', () => {
  it('truncates a body that would otherwise be unbounded', async () => {
    const msg = await parseInbound(mime(
      'From: a@x.example', 'Content-Type: text/plain', '', 'x'.repeat(MAX_BODY_CHARS * 2), '',
    ));
    assert.equal(msg.text.length, MAX_BODY_CHARS);
  });

  it('does not throw on a truncated multipart message', async () => {
    // A message cut off mid-part. The poller must survive it and move on.
    const msg = await parseInbound(mime(
      'From: a@x.example',
      'Content-Type: multipart/mixed; boundary="B"',
      '', '--B', 'Content-Type: text/plain', '', 'half a mess',
    ));
    assert.equal(msg.from, 'a@x.example');
  });

  it('does not throw on an empty input', async () => {
    const msg = await parseInbound('');
    assert.equal(msg.from, null);
    assert.equal(msg.messageId, null);
    assert.deepEqual(msg.attachments, []);
  });

  it('returns null for a From header that is not an address', async () => {
    const msg = await parseInbound(mime('From: undisclosed-recipients', 'Subject: x', '', 'y', ''));
    assert.equal(msg.from, null);
  });
});
