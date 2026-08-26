import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildMessageId, buildReferences, formatReferences, header, headerAll, isUnreplyable,
  LOOP_HEADER, LOOP_HEADER_VALUE, loopVerdict, MAX_REFERENCES, normaliseAddress,
  normaliseMessageId, parseReferences, parseReferencesHeader, replySubject,
} from '../../src/email/headers.ts';

describe('reading headers', () => {
  it('is case-insensitive and trims', () => {
    assert.equal(header({ 'in-reply-to': '  <a@b.com>  ' }, 'In-Reply-To'), '<a@b.com>');
  });

  it('returns the empty string for an absent header rather than undefined', () => {
    assert.equal(header({}, 'precedence'), '');
  });

  it('takes the first value when a header repeats', () => {
    assert.equal(header({ references: ['<a@b.com>', '<c@d.com>'] }, 'references'), '<a@b.com>');
    assert.deepEqual(headerAll({ references: ['<a@b.com>', '<c@d.com>'] }, 'references'),
      ['<a@b.com>', '<c@d.com>']);
  });

  it('drops empty values from headerAll, so a folded blank line is not an entry', () => {
    assert.deepEqual(headerAll({ references: ['<a@b.com>', '  '] }, 'references'), ['<a@b.com>']);
  });
});

describe('Message-IDs', () => {
  it('strips angle brackets and folding whitespace', () => {
    assert.equal(normaliseMessageId('<abc@example.com>'), 'abc@example.com');
    assert.equal(normaliseMessageId(' <abc@exa\r\n mple.com> '), 'abc@example.com');
  });

  it('does not lowercase, because RFC 5322 compares ids byte for byte', () => {
    // Folding case would let one message dedupe away another that is genuinely different.
    assert.equal(normaliseMessageId('<AbC@Example.COM>'), 'AbC@Example.COM');
  });

  it('rejects an id with no domain part', () => {
    // Two senders could both produce "12345"; treating that as an identity would let one
    // tenant's message collide with another's on the dedupe index.
    assert.equal(normaliseMessageId('<12345>'), null);
  });

  it('rejects a value holding more than one id', () => {
    assert.equal(normaliseMessageId('<a@b.com> <c@d.com>'), null);
  });

  it('rejects the empty, missing and absurdly long cases', () => {
    assert.equal(normaliseMessageId(''), null);
    assert.equal(normaliseMessageId(null), null);
    assert.equal(normaliseMessageId(undefined), null);
    assert.equal(normaliseMessageId(`<${'x'.repeat(600)}@e.com>`), null);
  });

  it('builds an id on the sending domain, because Gmail rewrites anything else', () => {
    // A rewritten Message-ID is one we stored and the world never saw, so every later reply
    // fails to match the thread.
    assert.equal(
      buildMessageId('abc-123', 'Office@Sharma.Example'),
      'abc-123@sharma.example',
    );
  });

  it('refuses a from-address with no usable domain', () => {
    assert.throws(() => buildMessageId('abc', 'not-an-address'), /has no domain/);
    assert.throws(() => buildMessageId('abc', 'a@localhost'), /has no domain/);
  });

  it('refuses a local part that would break the header syntax', () => {
    assert.throws(() => buildMessageId('a b>c', 'x@sharma.example'), /unsafe characters/);
  });
});

describe('the References chain', () => {
  it('parses several ids from one header, in order, deduped', () => {
    assert.deepEqual(
      parseReferences({ references: '<a@x.com> <b@x.com> <a@x.com>' }),
      ['a@x.com', 'b@x.com'],
    );
  });

  it('parses ids that were written with no space between them', () => {
    // Seen in the wild; the split has to treat '<' as a boundary as well as whitespace.
    assert.deepEqual(parseReferences({ references: '<a@x.com><b@x.com>' }), ['a@x.com', 'b@x.com']);
  });

  it('drops tokens that are not ids rather than passing them on', () => {
    // A chain we cannot vouch for is what puts a reply into a stranger's thread.
    assert.deepEqual(parseReferences({ references: '<a@x.com> garbage <nodomain>' }), ['a@x.com']);
  });

  it('appends the parent and does not duplicate it', () => {
    assert.deepEqual(buildReferences(['a@x.com'], 'b@x.com'), ['a@x.com', 'b@x.com']);
    assert.deepEqual(buildReferences(['a@x.com', 'b@x.com'], 'b@x.com'), ['a@x.com', 'b@x.com']);
  });

  it('handles a first message, with no parent at all', () => {
    assert.deepEqual(buildReferences([], null), []);
    assert.equal(formatReferences([]), '');
  });

  it('keeps the thread root when it has to trim', () => {
    // Trimming from the front instead would sever attempt 4 of a chase from the original
    // request, which is the one thing threading is here to prevent.
    const long = Array.from({ length: 40 }, (_, i) => `m${i}@x.com`);
    const trimmed = buildReferences(long, 'newest@x.com');
    assert.equal(trimmed.length, MAX_REFERENCES);
    assert.equal(trimmed[0], 'm0@x.com', 'the root is what mail clients group on');
    assert.equal(trimmed.at(-1), 'newest@x.com');
  });

  it('does not duplicate the root when the root is already in the kept tail', () => {
    const short = ['root@x.com', 'a@x.com'];
    assert.deepEqual(buildReferences(short, 'b@x.com'), ['root@x.com', 'a@x.com', 'b@x.com']);
  });

  it('round-trips through the stored header form', () => {
    const chain = ['a@x.com', 'b@x.com'];
    assert.equal(formatReferences(chain), '<a@x.com> <b@x.com>');
    assert.deepEqual(parseReferencesHeader(formatReferences(chain)), chain);
    assert.deepEqual(parseReferencesHeader(null), []);
  });
});

describe('reply subjects', () => {
  it('adds one Re:', () => {
    assert.equal(replySubject('Sales register for August'), 'Re: Sales register for August');
  });

  it('does not stack them, however many are already there', () => {
    assert.equal(replySubject('Re: RE: Re: Documents'), 'Re: Documents');
    assert.equal(replySubject('Re[2]: Fwd: Documents'), 'Re: Documents');
    assert.equal(replySubject('AW: Documents'), 'Re: Documents');
  });

  it('survives a missing or whitespace-only subject', () => {
    assert.equal(replySubject(null), 'Re: (no subject)');
    assert.equal(replySubject('   '), 'Re: (no subject)');
    assert.equal(replySubject('Re: '), 'Re: (no subject)');
  });
});

describe('addresses', () => {
  it('pulls the address out of a display-name form', () => {
    assert.equal(normaliseAddress('Sharma Traders <ops@sharma.example>'), 'ops@sharma.example');
  });

  it('prefers the bracketed address, because a display name may contain an @', () => {
    assert.equal(
      normaliseAddress('"ops@decoy.example" <real@sharma.example>'),
      'real@sharma.example',
    );
  });

  it('lowercases, so a client whose phone capitalises still matches their record', () => {
    assert.equal(normaliseAddress('OPS@Sharma.Example'), 'ops@sharma.example');
  });

  it('strips mailto: and a trailing comment', () => {
    assert.equal(normaliseAddress('mailto:ops@sharma.example (office)'), 'ops@sharma.example');
  });

  it('takes the first of several, which in a From header is the sender', () => {
    assert.equal(normaliseAddress('a@x.example, b@y.example'), 'a@x.example');
  });

  it('returns null rather than a guess for anything unusable', () => {
    for (const bad of ['', '   ', null, undefined, 'nobody', 'a@b', '@x.com', 'a b@x.com']) {
      assert.equal(normaliseAddress(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
  });
});

describe('loop safety', () => {
  const human = { from: 'client@x.example', subject: 'Re: Documents' };

  it('allows an ordinary human reply', () => {
    assert.deepEqual(loopVerdict(human), { autoReply: true });
  });

  it('blocks RFC 3834 Auto-Submitted, for every value except no', () => {
    for (const value of ['auto-generated', 'auto-replied', 'auto-notified', 'something-new']) {
      const v = loopVerdict({ ...human, 'auto-submitted': value });
      assert.equal(v.autoReply, false, value);
    }
    // 'no' is the only value that asserts a human, and it must not block.
    assert.equal(loopVerdict({ ...human, 'auto-submitted': 'no' }).autoReply, true);
    // Parameters after a semicolon are legal and must not defeat the 'no' case either.
    assert.equal(loopVerdict({ ...human, 'auto-submitted': 'no; x=y' }).autoReply, true);
  });

  it('blocks every List-* header a mailing list might use', () => {
    for (const name of [
      'list-id', 'list-unsubscribe', 'list-help', 'list-post', 'list-owner', 'list-archive',
    ]) {
      assert.equal(loopVerdict({ ...human, [name]: '<x>' }).autoReply, false, name);
    }
  });

  it('does not treat an empty List-* header as a signal', () => {
    assert.equal(loopVerdict({ ...human, 'list-id': '' }).autoReply, true);
  });

  it('blocks bulk precedence but not the ordinary values', () => {
    assert.equal(loopVerdict({ ...human, precedence: 'bulk' }).autoReply, false);
    assert.equal(loopVerdict({ ...human, precedence: 'list' }).autoReply, false);
    assert.equal(loopVerdict({ ...human, precedence: 'junk' }).autoReply, false);
    assert.equal(loopVerdict({ ...human, precedence: 'normal' }).autoReply, true);
  });

  it('blocks the Microsoft and legacy autoresponder headers', () => {
    assert.equal(loopVerdict({ ...human, 'x-auto-response-suppress': 'All' }).autoReply, false);
    assert.equal(loopVerdict({ ...human, 'x-autoreply': 'yes' }).autoReply, false);
    assert.equal(loopVerdict({ ...human, 'x-autorespond': 'yes' }).autoReply, false);
  });

  it('blocks a bounce, by content type and by null return path', () => {
    assert.equal(
      loopVerdict({ ...human, 'content-type': 'multipart/report; report-type=delivery-status' })
        .autoReply,
      false,
    );
    assert.equal(loopVerdict({ ...human, 'return-path': '<>' }).autoReply, false);
    assert.equal(loopVerdict({ ...human, 'x-failed-recipients': 'a@b.com' }).autoReply, false);
  });

  it('does not treat an absent Return-Path as a signal', () => {
    // Plenty of ordinary mail arrives without one; blocking on absence would silence
    // most genuine replies.
    assert.equal(loopVerdict(human).autoReply, true);
  });

  it('blocks our own loop header coming back at us', () => {
    // The case no standard header catches: our message reflected by a misconfigured
    // forwarder or a client-side rule. The loop has closed once already at this point.
    const v = loopVerdict({ ...human, [LOOP_HEADER.toLowerCase()]: LOOP_HEADER_VALUE });
    assert.equal(v.autoReply, false);
  });

  it('gives a reason, because the reason is stored and read later', () => {
    const v = loopVerdict({ ...human, 'list-id': '<ca.example>' });
    assert.equal(v.autoReply, false);
    assert.match(v.autoReply === false ? v.reason : '', /list-id/i);
  });

  it('never throws on a hostile or nonsense header set', () => {
    assert.doesNotThrow(() => loopVerdict({ precedence: undefined, 'list-id': [] as string[] }));
  });
});

describe('addresses nothing may be sent to', () => {
  it('covers the noreply spellings and the RFC 2142 role addresses', () => {
    for (const a of [
      'noreply@x.com', 'no-reply@x.com', 'donotreply@x.com', 'do-not-reply@x.com',
      'mailer-daemon@x.com', 'postmaster@x.com', 'abuse@x.com', 'bounces@x.com',
    ]) {
      assert.equal(isUnreplyable(a), true, a);
    }
  });

  it('sees through a plus-address', () => {
    assert.equal(isUnreplyable('noreply+tag@x.com'), true);
  });

  it('leaves ordinary firm addresses alone', () => {
    for (const a of ['ops@sharma.example', 'accounts@patel.example', 'ca@firm.example']) {
      assert.equal(isUnreplyable(a), false, a);
    }
  });
});
