/**
 * What to do with an inbound message. Pure — every database lookup is done by the caller
 * and handed in, so the routing rules can be tested exhaustively against a table of cases
 * instead of against a fixture database.
 *
 * The plan's requirement in one line: "a known client's reply resolves against the open
 * thread's entity_ref; an unknown sender becomes a lead". The interesting part is
 * everything that is neither.
 */
import { isUnreplyable } from './headers.ts';
import type { InboundMessage } from './parse.ts';
import { documentAttachments } from './parse.ts';

export type EntityKind = 'document' | 'invoice' | 'compliance' | 'lead' | 'client';

export type ParsedEntityRef = { kind: EntityKind; id: string };

const ENTITY_REF_RE =
  /^(document|invoice|compliance|lead|client):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** 'document:<uuid>' → {kind, id}, or null. Same grammar the API's `entityRef` enforces. */
export function parseEntityRef(ref: string | null | undefined): ParsedEntityRef | null {
  const m = ENTITY_REF_RE.exec((ref ?? '').trim());
  return m ? { kind: m[1] as EntityKind, id: m[2]! } : null;
}

/** The thread an inbound message belongs to, as resolved from its References chain. */
export type ThreadMatch = {
  threadId: string;
  entityRef: string | null;
};

/** Everything the router needs that only the database knows. */
export type RouteContext = {
  /** The client whose email matches the sender, if any. */
  client: { id: string; clientRef: string } | null;
  /** The thread this message replies into, if any of its References matched one of ours. */
  thread: ThreadMatch | null;
  /** An open lead already on file for this sender, if any. */
  lead: { id: string } | null;
  /** Whether an outbound message to this contact would breach the per-contact hourly limit. */
  rateLimited: boolean;
};

export type RouteDecision = {
  /** What this message is filed against, for `messages.entity_ref`. Null when unknown. */
  entityRef: string | null;
  /** The thread to file it under. Null starts a new one. */
  threadId: string | null;
  /**
   * May an automated reply be generated for this message? Phase 4 does the drafting; this
   * is the gate it must pass through.
   */
  autoReply: boolean;
  /** Why not, when autoReply is false. Stored on the message row so it is answerable later. */
  autoReplyBlockedBy: string | null;
  /** The action the receive path should take beyond recording the message. */
  action:
    | { type: 'none' }
    | { type: 'client_reply'; clientId: string }
    | { type: 'document_received'; documentId: string; filenames: string[] }
    | { type: 'new_lead' }
    | { type: 'lead_reply'; leadId: string }
    | { type: 'ignore'; reason: string };
};

/**
 * Content types that are a copy of a previous message rather than a client's document.
 *
 * This list is the difference between working receipt detection and a product that marks
 * documents received at random. A bounce is a `multipart/report` whose parts include the
 * *original message we sent*, attachments and all — so a document request that bounced comes
 * back looking exactly like the client returning their sales register. Some corporate mail
 * gateways attach the original to an auto-reply for the same reason.
 */
const NOT_A_DOCUMENT = [
  'message/rfc822',
  'message/delivery-status',
  'message/disposition-notification',
  'text/rfc822-headers',
];

const isDocumentLike = (contentType: string): boolean =>
  !NOT_A_DOCUMENT.includes(contentType) && !contentType.startsWith('multipart/');

export function route(msg: InboundMessage, ctx: RouteContext): RouteDecision {
  const sender = msg.from;

  if (!sender) {
    return {
      entityRef: null,
      threadId: msg.references[0] ?? null,
      autoReply: false,
      autoReplyBlockedBy: 'no usable From address',
      action: { type: 'ignore', reason: 'no usable From address' },
    };
  }

  // ------------------------------------------------------------------ the reply gate
  //
  // Ordered cheapest-and-most-certain first, and every one of them is a reason to stay
  // silent rather than a reason to drop the message. The message is always recorded; what
  // is in question is only whether we write back.
  const blockedBy = ((): string | null => {
    if (!msg.loop.autoReply) return msg.loop.reason;
    if (isUnreplyable(sender)) return `${sender} is an unattended or role address`;
    if (ctx.rateLimited) return 'per-contact hourly rate limit reached';
    return null;
  })();

  const thread = ctx.thread;
  const threadEntity = parseEntityRef(thread?.entityRef);

  // ------------------------------------------------------------- receipt detection
  //
  // An attachment on a reply inside a document-request thread means the document arrived.
  // This is what replaced WhatsApp media, and it is the single feature that makes email
  // document chasing self-terminating rather than something a partner has to tick off by
  // hand.
  //
  // Gated on the loop verdict — but note this is a *different* use of that verdict than
  // the reply gate above. Marking a document received sends nothing, so the loop is not the
  // concern; the concern is that the two message classes the verdict identifies, bounces and
  // auto-replies, are precisely the two that quote our own outbound attachments back at us.
  // A rate limit, by contrast, has nothing to do with whether a file arrived, which is why
  // it is not part of this condition.
  if (threadEntity?.kind === 'document' && msg.loop.autoReply) {
    const files = documentAttachments(msg).filter((a) => isDocumentLike(a.contentType));
    if (files.length > 0) {
      return {
        entityRef: thread!.entityRef,
        threadId: thread!.threadId,
        autoReply: blockedBy === null,
        autoReplyBlockedBy: blockedBy,
        action: {
          type: 'document_received',
          documentId: threadEntity.id,
          filenames: files.map((f) => f.filename),
        },
      };
    }
  }

  // ------------------------------------------------------------- route by sender
  if (ctx.client) {
    return {
      // The thread's entity when there is one — that is what tells us *which* document
      // request or invoice this reply is about. A client writing out of the blue has no
      // entity, and filing it against the client itself is the honest answer.
      entityRef: thread?.entityRef ?? `client:${ctx.client.id}`,
      threadId: thread?.threadId ?? null,
      autoReply: blockedBy === null,
      autoReplyBlockedBy: blockedBy,
      action: { type: 'client_reply', clientId: ctx.client.id },
    };
  }

  // Not a client, but replying inside a thread we started. A lead answering the opener is
  // the common case; the other is a client writing from a second address, and filing that
  // against the thread's entity keeps the conversation together either way.
  if (threadEntity?.kind === 'lead') {
    return {
      entityRef: thread!.entityRef,
      threadId: thread!.threadId,
      autoReply: blockedBy === null,
      autoReplyBlockedBy: blockedBy,
      action: { type: 'lead_reply', leadId: threadEntity.id },
    };
  }
  if (thread) {
    return {
      entityRef: thread.entityRef,
      threadId: thread.threadId,
      autoReply: blockedBy === null,
      autoReplyBlockedBy: blockedBy,
      action: { type: 'none' },
    };
  }

  // An existing lead writing again, outside any thread we can match — a new enquiry from
  // someone already on file. Filed against the lead they already are rather than creating
  // a second one, because Phase 0's duplicate-lead problem came from exactly this.
  if (ctx.lead) {
    return {
      entityRef: `lead:${ctx.lead.id}`,
      threadId: null,
      autoReply: blockedBy === null,
      autoReplyBlockedBy: blockedBy,
      action: { type: 'lead_reply', leadId: ctx.lead.id },
    };
  }

  // A stranger. This is the one case that creates something, so it is also the one an
  // automated sender could use to fill the leads table — hence the loop verdict gating it.
  // A bounce or a mailing list becoming a "lead" is not a lead, it is noise in the one
  // screen the firm uses to decide who to call.
  if (!msg.loop.autoReply) {
    return {
      entityRef: null,
      threadId: null,
      autoReply: false,
      autoReplyBlockedBy: msg.loop.reason,
      action: { type: 'ignore', reason: `automated mail from an unknown sender: ${msg.loop.reason}` },
    };
  }

  return {
    entityRef: null,
    threadId: null,
    autoReply: blockedBy === null,
    autoReplyBlockedBy: blockedBy,
    action: { type: 'new_lead' },
  };
}
