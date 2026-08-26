/**
 * MIME in, one flat normalised shape out.
 *
 * Everything downstream — the loop guard, the router, receipt detection — reads
 * `InboundMessage` and never touches a MIME tree. That keeps the awkward parts of email in
 * one file, and it means the router's tests are about routing rather than about how a
 * particular client encodes a multipart body.
 *
 * The rule this file follows throughout: a message from a stranger must never be able to
 * throw. Anything unparseable becomes a null or an empty list, because the alternative is
 * one malformed message stopping the poller on the rest of the mailbox.
 */
import { simpleParser, type Attachment, type ParsedMail } from 'mailparser';
import type { AttachmentMeta } from '../db/schema.ts';
import {
  buildReferences, header, normaliseAddress, normaliseMessageId, parseReferences,
  type Headers, type LoopVerdict, loopVerdict,
} from './headers.ts';

export type InboundMessage = {
  /** Normalised sender address, or null when the From header was unusable. */
  from: string | null;
  /** Display name from the From header, if any. Untrusted — anyone can set it. */
  fromName: string | null;
  to: string[];
  subject: string | null;
  /** Plain text. Derived from the HTML part when there is no text part. */
  text: string;
  messageId: string | null;
  inReplyTo: string | null;
  /** References chain with In-Reply-To folded in, oldest first. */
  references: string[];
  attachments: AttachmentMeta[];
  date: Date | null;
  headers: Headers;
  /** The loop-safety verdict, computed here so no caller can forget to. */
  loop: LoopVerdict;
};

/**
 * Is this part an embedded body element rather than a real attachment?
 *
 * mailparser hands back every non-text part in one list, which lumps a client's scanned
 * GSTR-3B workings together with the PNG in their email signature. Three signals separate
 * them, and all three are needed because clients differ: `related` marks a part of a
 * multipart/related tree (an image the HTML body references), a `cid` means something in
 * the body points at it, and `contentDisposition: 'inline'` is the sender saying so
 * outright. A part with a filename and none of those is an attachment.
 */
function isInlinePart(a: Attachment): boolean {
  if (a.related === true) return true;
  if (typeof a.cid === 'string' && a.cid !== '') return true;
  return a.contentDisposition === 'inline';
}

function attachmentMeta(a: Attachment): AttachmentMeta {
  return {
    // A part with no filename still gets a row, because "something arrived and we could
    // not name it" is more useful to a human than nothing at all.
    filename: (a.filename ?? '').trim() || '(unnamed)',
    contentType: (a.contentType ?? 'application/octet-stream').toLowerCase(),
    size: typeof a.size === 'number' && Number.isFinite(a.size) ? a.size : 0,
    inline: isInlinePart(a),
  };
}

/**
 * The message's headers, flattened to the plain shape headers.ts expects.
 *
 * `headerLines` is the primary source rather than the parsed `headers` Map, and that ordering
 * is the whole point. mailparser models some headers as objects: Content-Type becomes
 * `{value, params}`, which has no string rendering, so stringifying it yields
 * `'[object Object]'` — and a loop guard asking whether the content type contains
 * `multipart/report` then answers no on every bounce Gmail ever sends. Raw lines have no such
 * shape to lose.
 *
 * The tradeoff is that raw lines are not MIME-decoded, so an RFC 2047 encoded-word subject
 * stays encoded here. That costs nothing: this map exists for the loop guard and the id
 * fallbacks, all of which read structural ASCII headers, while the human-facing subject and
 * addresses come from mailparser's decoded fields.
 */
function flattenHeaders(parsed: ParsedMail): Headers {
  const out: Headers = {};

  const add = (key: string, value: string): void => {
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    // A header that legitimately repeats — Received:, and References: in practice — keeps
    // every copy, in arrival order, because headerAll() is what reads them.
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  };

  for (const line of parsed.headerLines ?? []) {
    const colon = line.line.indexOf(':');
    // Unfolded to spaces: a folded value is one value, and every consumer here either splits
    // on whitespace or strips it.
    const value = colon === -1 ? '' : line.line.slice(colon + 1).replace(/\s+/g, ' ').trim();
    add(line.key.toLowerCase(), value);
  }

  // Anything mailparser knew about that never appeared as a raw line. Not expected, but a
  // missing header here is a loop check that silently does not run, so it is worth the loop.
  for (const [name, value] of parsed.headers) {
    const key = name.toLowerCase();
    if (out[key] !== undefined) continue;
    if (typeof value === 'string') out[key] = value;
    else if (value instanceof Date) out[key] = value.toISOString();
    else if (Array.isArray(value)) {
      out[key] = value.map((v) => (typeof v === 'string' ? v : String(v)));
    } else if (value && typeof value === 'object') {
      const obj = value as { text?: unknown; value?: unknown };
      // Address headers carry a `text` rendering; Content-Type-style headers carry `value`.
      if (typeof obj.text === 'string') out[key] = obj.text;
      else if (typeof obj.value === 'string') out[key] = obj.value;
    }
  }
  return out;
}

/**
 * HTML to something a human can read in a log or a dashboard.
 *
 * Not a general converter and not trying to be. Its only job is that a client who replies
 * "yes, attached" from a mail client that sends HTML only does not end up with an empty
 * body in the audit trail.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    // Last, so an entity like &amp;lt; does not decode twice into a tag.
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * How much inbound body text is kept.
 *
 * Replies quote the whole thread, so an unbounded body means the fourth message in a chase
 * stores the first three again — and a mailing-list digest or an auto-reply loop can arrive
 * megabytes at a time. 64KB is far more than any real reply and small enough that a mailbox
 * of them cannot fill the disk.
 */
export const MAX_BODY_CHARS = 64 * 1024;

/** At most `MAX_ATTACHMENTS` recorded, so a hostile message cannot write an unbounded row. */
export const MAX_ATTACHMENTS = 50;

export async function parseInbound(raw: Buffer | string): Promise<InboundMessage> {
  const parsed = await simpleParser(raw, {
    // The bytes are dropped on the floor either way (see below), and not decoding them
    // saves reading a 20MB attachment into memory to measure it.
    skipHtmlToText: true,
    skipTextLinks: true,
  });

  const headers = flattenHeaders(parsed);

  const text = (parsed.text ?? '').trim() !== ''
    ? parsed.text!
    : htmlToText(typeof parsed.html === 'string' ? parsed.html : '');

  const inReplyTo = normaliseMessageId(
    // mailparser models In-Reply-To when it can and leaves it in headerLines when it
    // cannot; the flattened map covers both.
    typeof parsed.inReplyTo === 'string' ? parsed.inReplyTo : header(headers, 'in-reply-to'),
  );

  const rawReferences = Array.isArray(parsed.references)
    ? parsed.references
    : typeof parsed.references === 'string' ? [parsed.references] : [];
  const references = buildReferences(
    parseReferences({ references: rawReferences }),
    // In-Reply-To is folded into the chain, because plenty of clients set one and not the
    // other and the router needs a single place to look for the thread.
    inReplyTo,
  );

  const fromValue = parsed.from?.value?.[0];

  const attachments = (parsed.attachments ?? [])
    .slice(0, MAX_ATTACHMENTS)
    // Metadata only. `a.content` holds the decoded bytes and is deliberately never read:
    // storing a client's tax documents would turn every database backup into a
    // data-protection incident, and nothing in this product needs them.
    .map(attachmentMeta);

  return {
    from: normaliseAddress(fromValue?.address ?? parsed.from?.text),
    fromName: fromValue?.name?.trim() || null,
    to: (parsed.to === undefined
      ? []
      : (Array.isArray(parsed.to) ? parsed.to : [parsed.to])
        .flatMap((a) => a.value.map((v) => normaliseAddress(v.address)))
    ).filter((a): a is string => a !== null),
    subject: (parsed.subject ?? '').trim() || null,
    text: text.slice(0, MAX_BODY_CHARS),
    messageId: normaliseMessageId(parsed.messageId ?? header(headers, 'message-id')),
    inReplyTo,
    references,
    attachments,
    date: parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime())
      ? parsed.date
      : null,
    headers,
    loop: loopVerdict(headers),
  };
}

/** Attachments that could be a client's document: real parts, not signature furniture. */
export const documentAttachments = (msg: InboundMessage): AttachmentMeta[] =>
  msg.attachments.filter((a) => !a.inline && a.size > 0);
