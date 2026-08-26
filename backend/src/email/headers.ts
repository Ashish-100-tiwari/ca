/**
 * RFC 5322 header handling: threading, Message-IDs, addresses, and the loop-safety
 * verdict on an inbound message.
 *
 * Pure, with no database and no network, because these are the decisions that are hard to
 * get right and easy to test — and because the receive path calls them on every message a
 * stranger can send. A malformed or hostile header must produce a boring answer, never an
 * exception that stalls the poller on message one of four hundred.
 */

/** {filename, contentType, size}. Re-exported shape, defined with the schema. */
export type { AttachmentMeta } from '../db/schema.ts';

/**
 * Headers as the parser hands them over: lowercased names, joined values. A header can
 * legitimately appear more than once (Received:, and in practice References:), so the
 * value may be an array.
 */
export type Headers = Record<string, string | string[] | undefined>;

/** First value of a header, trimmed. '' when absent — callers test truthiness. */
export function header(headers: Headers, name: string): string {
  const raw = headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

/** Every value of a header, in order, for the ones that legitimately repeat. */
export function headerAll(headers: Headers, name: string): string[] {
  const raw = headers[name.toLowerCase()];
  if (raw === undefined) return [];
  return (Array.isArray(raw) ? raw : [raw])
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v !== '');
}

// -------------------------------------------------------------------- Message-IDs

/**
 * Angle brackets off, whitespace out, one id.
 *
 * Message-IDs are compared byte-for-byte per RFC 5322, so this deliberately does not
 * lowercase: two ids differing only in case are different ids, and folding them would let
 * one message dedupe away another. What it does remove is the surrounding `<>` and any
 * folding whitespace a mail server inserted, because those are transport syntax and not
 * part of the identity.
 *
 * Returns null for anything that is not a single plausible id, which includes the empty
 * string, an id with no `@`, and a value long enough to look like an attack rather than a
 * header — the column is unbounded text and the dedupe index is a b-tree with a page-size
 * limit, so a 20KB "Message-ID" would fail the INSERT instead of the parse.
 */
export function normaliseMessageId(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const inner = raw.trim().replace(/^<|>$/g, '').replace(/\s+/g, '');
  if (inner === '' || inner.length > 500) return null;
  // An id without a domain part is not a Message-ID, and treating it as one risks two
  // different senders colliding on something like "12345".
  if (!inner.includes('@')) return null;
  // A stray '<' or '>' inside means the value held more than one id, so we cannot say
  // which was meant.
  if (inner.includes('<') || inner.includes('>')) return null;
  return inner;
}

/** `<id>`, ready for a header. */
export const formatMessageId = (id: string): string => `<${id}>`;

/**
 * A Message-ID for a message we are about to send: a caller-supplied unique local part and
 * the sending domain.
 *
 * The domain has to be the tenant's own, because Gmail rewrites a Message-ID whose domain
 * does not match the authenticated sender — and a rewritten Message-ID is one we stored
 * and the world never saw, which breaks every reply match afterwards. Taking the local
 * part as an argument keeps this function pure and the randomness at the one call site
 * that needs it.
 */
export function buildMessageId(localPart: string, fromAddress: string): string {
  const domain = fromAddress.split('@')[1]?.trim().toLowerCase();
  if (!domain || domain === '' || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
    throw new Error(`cannot build a Message-ID: ${JSON.stringify(fromAddress)} has no domain`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(localPart)) {
    throw new Error(`Message-ID local part ${JSON.stringify(localPart)} has unsafe characters`);
  }
  return `${localPart}@${domain}`;
}

// -------------------------------------------------------------------- References

/**
 * The References chain, oldest first, deduped and with order preserved.
 *
 * Accepts the header in any of the shapes it arrives in: several `<a> <b>` ids on one
 * line, folded across lines, or the header repeated. Anything that does not parse as an id
 * is dropped rather than passed along, because a References chain we cannot vouch for is
 * worse than a short one — it is what puts a reply into a stranger's thread.
 */
export function parseReferences(headers: Headers, name = 'references'): string[] {
  const seen = new Set<string>();
  for (const value of headerAll(headers, name)) {
    for (const token of value.split(/(?=<)|\s+/)) {
      const id = normaliseMessageId(token);
      if (id) seen.add(id);
    }
  }
  return [...seen];
}

/**
 * How many ids a References chain may carry. RFC 5322 sets no limit and says a replier
 * should append; some servers reject headers past a few kilobytes, so an unbounded chain
 * on a thread that runs all year eventually bounces the very follow-up it was meant to
 * thread. 20 is comfortably above any real document chase (a request plus four follow-ups
 * plus the client's replies) and far below any server limit.
 */
export const MAX_REFERENCES = 20;

/**
 * The References for a reply to a message that had `parentReferences` and id `parentId`.
 *
 * When the chain has to be trimmed, the *first* id is kept and the middle is dropped:
 * the first id is the thread root, which is what mail clients actually use to group a
 * conversation. Trimming from the front instead would sever attempt 4 of a chase from
 * the original request — the exact thing the plan says threading is for.
 */
export function buildReferences(parentReferences: string[], parentId: string | null): string[] {
  const chain = [...parentReferences];
  if (parentId && !chain.includes(parentId)) chain.push(parentId);
  if (chain.length <= MAX_REFERENCES) return chain;
  const root = chain[0]!;
  const tail = chain.slice(-(MAX_REFERENCES - 1));
  return tail.includes(root) ? tail : [root, ...tail];
}

/** `<a> <b> <c>`, or '' for an empty chain — never a header with no value. */
export const formatReferences = (chain: string[]): string =>
  chain.map(formatMessageId).join(' ');

/** Splits a stored `references_header` back into ids. */
export const parseReferencesHeader = (stored: string | null | undefined): string[] =>
  (stored ? parseReferences({ references: stored }) : []);

// -------------------------------------------------------------------- subjects

/** One `Re: `, however many the thread already accumulated. */
export function replySubject(subject: string | null | undefined): string {
  const base = (subject ?? '').trim();
  if (base === '') return 'Re: (no subject)';
  // Strips any run of Re:/RE:/Fwd:/AW: prefixes, including the `Re[2]:` some clients use.
  const stripped = base.replace(/^(\s*(re|aw|fwd|fw)(\[\d+\])?\s*:\s*)+/i, '').trim();
  return `Re: ${stripped === '' ? '(no subject)' : stripped}`;
}

// -------------------------------------------------------------------- addresses

/**
 * The bare address, lowercased, out of anything from `a@b.com` to
 * `"Sharma, A." <A@B.COM> (office)`.
 *
 * Lowercasing the local part is technically lossy — RFC 5321 says the local part is the
 * receiving server's business and may be case-sensitive. It is done anyway because every
 * provider this product touches treats it case-insensitively, and the alternative is that
 * a client whose phone capitalises their own address stops matching their client record
 * and gets filed as a new lead. Returns null rather than a guess when there is no
 * recognisable address.
 */
export function normaliseAddress(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let value = raw.trim();
  // Prefer the angle-bracketed form when present: display names can contain an @.
  const bracketed = value.match(/<([^<>]*)>/);
  if (bracketed?.[1] !== undefined) value = bracketed[1];
  value = value.trim().replace(/^mailto:/i, '');
  // Trailing comments and anything after a comma — a header with two addresses gives us
  // no basis to pick one, so this takes the first, which is the sender in a From:.
  value = value.split(',')[0]!.trim().replace(/\s*\(.*\)\s*$/, '').trim();
  if (!/^[^\s@<>"]+@[^\s@<>",]+\.[^\s@<>",]{2,}$/.test(value)) return null;
  return value.toLowerCase();
}

// -------------------------------------------------------------------- loop safety

/**
 * Headers that mean "a machine sent this, do not answer it".
 *
 * Two automated systems replying to each other is a real failure mode, it is visible to
 * the firm's client, and it burns the tenant's Gmail quota until the account is flagged.
 * The rule is therefore conservative in one direction only: when in doubt, do not reply.
 * Skipping one genuine reply costs a follow-up; a loop costs the sending account.
 */
export type LoopVerdict =
  | { autoReply: true }
  | { autoReply: false; reason: string };

/**
 * RFC 3834 (Auto-Submitted), the list headers from RFC 2369 and RFC 2919, the de-facto
 * Precedence: bulk/list/junk, and the Microsoft/Exchange equivalents. Checked as a set
 * because different providers announce the same fact differently and a rule that only
 * knows Gmail's spelling will meet Exchange in production.
 */
const LIST_HEADER_RE = /^list-(id|help|unsubscribe|subscribe|post|owner|archive)$/;

/**
 * Headers whose mere presence means a machine sent this.
 *
 * Auto-Submitted is deliberately NOT in this list even though it is the standard one: it is
 * the only header here with a value that means "a human sent this" (`no`), so it is handled
 * separately above. Having it in both places is not redundant, it is a bug — the presence
 * check fires on `Auto-Submitted: no` and blocks a reply the standard explicitly permits.
 */
const AUTOMATION_HEADERS = [
  'x-auto-response-suppress',  // Microsoft: present at all means suppress
  'x-autoreply',
  'x-autorespond',
  'x-autoreply-from',
  'x-mailer-loopcheck',
  'x-loop',                    // the classic convention
  'x-failed-recipients',       // a bounce
];

const BULK_PRECEDENCE = ['bulk', 'list', 'junk', 'auto_reply'];

/**
 * The header we stamp on our own outbound mail. If it comes back to us the loop has
 * already closed once, and that is the cheapest possible place to break it — it catches
 * the case no standard header does, which is *our own* message being reflected by a
 * misconfigured forwarder or a client-side rule.
 */
export const LOOP_HEADER = 'X-CA-Automation';
export const LOOP_HEADER_VALUE = 'ca-firm-automation';

export function loopVerdict(headers: Headers): LoopVerdict {
  const autoSubmitted = header(headers, 'auto-submitted').toLowerCase();
  // RFC 3834: 'no' is the only value that asserts a human sent it. Anything else —
  // auto-generated, auto-replied, or a value we have never seen — is a machine.
  if (autoSubmitted && autoSubmitted.split(';')[0]!.trim() !== 'no') {
    return { autoReply: false, reason: `Auto-Submitted: ${autoSubmitted}` };
  }

  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (LIST_HEADER_RE.test(lower) && header(headers, lower)) {
      return { autoReply: false, reason: `${name} present` };
    }
  }

  // Our own marker is checked with the rest, not separately: if it comes back to us the loop
  // has already closed once. This is the only check that catches our own mail being reflected
  // by a forwarder or a client-side rule, which no standard header describes.
  for (const name of [...AUTOMATION_HEADERS, LOOP_HEADER.toLowerCase()]) {
    const value = header(headers, name);
    if (value) return { autoReply: false, reason: `${name}: ${value}` };
  }

  const precedence = header(headers, 'precedence').toLowerCase();
  if (BULK_PRECEDENCE.includes(precedence)) {
    return { autoReply: false, reason: `Precedence: ${precedence}` };
  }

  // A delivery status notification. Replying to a bounce means writing to a mailbox that
  // just told us it does not accept mail, which is how a sending reputation is lost.
  const contentType = header(headers, 'content-type').toLowerCase();
  if (contentType.includes('report-type=delivery-status')
      || contentType.includes('multipart/report')) {
    return { autoReply: false, reason: 'delivery status notification' };
  }

  // The null return path RFC 5321 reserves for bounces and other auto-generated mail.
  // An *absent* Return-Path is not a signal — plenty of ordinary mail arrives without one.
  if (header(headers, 'return-path') === '<>') {
    return { autoReply: false, reason: 'null Return-Path' };
  }

  return { autoReply: true };
}

/**
 * Addresses no automated reply may ever go to, regardless of what the headers said.
 *
 * `noreply@` is the obvious one. The others are the RFC 2142 role addresses: mail to
 * postmaster or abuse is read by a human dealing with a problem, and an automated
 * "thanks, we received your document" in that thread is at best noise and at worst the
 * thing that gets the tenant's domain reported.
 */
const UNREPLYABLE_LOCAL_PARTS = [
  'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'bounce', 'bounces',
  'mailer-daemon', 'postmaster', 'abuse', 'nobody',
];

export function isUnreplyable(address: string): boolean {
  const local = address.split('@')[0]?.toLowerCase() ?? '';
  const bare = local.split('+')[0]!;
  return UNREPLYABLE_LOCAL_PARTS.includes(bare);
}
