/**
 * SMTP, behind an interface.
 *
 * Everything above this file talks to `Transport`, not to Nodemailer. That is not
 * ceremony: the send orchestrator makes decisions about quotas, threading and deferral
 * that must be testable without a network, and the alternative — mocking Nodemailer's
 * module shape — tests the mock. The real implementation here is thin enough to read in
 * one sitting, which is the other half of the argument.
 *
 * Mail goes out through each firm's own Gmail account, using an app password from the
 * vault. That is the whole deliverability strategy and it is a good one: SPF and DKIM
 * align because the mail genuinely originates from the firm's Google account, so there is
 * no shared sending pool whose reputation the firm has to inherit, and no mail-provider
 * bill either.
 */
import nodemailer from 'nodemailer';
import { z } from 'zod';
import type { Tx } from '../db/client.ts';
import { getCredential } from '../vault/vault.ts';
import { formatMessageId, formatReferences, LOOP_HEADER, LOOP_HEADER_VALUE } from './headers.ts';

export type OutboundMail = {
  from: string;
  to: string;
  subject: string;
  text: string;
  /** Bare id, no angle brackets — buildMessageId() produced it. */
  messageId: string;
  /** Bare id of the message being replied to, if any. */
  inReplyTo?: string | null;
  /** The full chain, oldest first, bare ids. */
  references?: string[];
};

export type SendResult = {
  accepted: string[];
  rejected: string[];
  /**
   * What the server said the Message-ID was. Gmail rewrites a Message-ID whose domain does
   * not match the authenticated sender, and a rewritten id is one we stored and the world
   * never saw — every later reply would fail to match. Reported here so the caller can
   * notice; buildMessageId() takes the domain from the From address to prevent it.
   */
  messageId: string | null;
  response: string;
};

export interface Transport {
  send(mail: OutboundMail): Promise<SendResult>;
  close(): Promise<void>;
}

/** The non-secret half of a `gmail_smtp` credential, as stored in `tenant_credentials.meta`. */
export const smtpMetaSchema = z.object({
  host: z.string().min(1).default('smtp.gmail.com'),
  port: z.coerce.number().int().min(1).max(65535).default(465),
  user: z.string().min(3),
  /** Implicit TLS on 465. On 587 this is false and STARTTLS is required instead. */
  secure: z.coerce.boolean().default(true),
});

export type SmtpMeta = z.infer<typeof smtpMetaSchema>;

/**
 * Timeouts, and why they are not left at the default.
 *
 * A socket that hangs rather than fails is the failure mode that hurts most here, because
 * the queue is sequential per tenant: one message waiting forever on a half-open
 * connection stops that tenant's entire day of reminders, and nothing in the logs says so.
 * Bounded waits turn that into an ordinary retryable failure.
 */
const TIMEOUTS = {
  connectionTimeout: 20_000,
  greetingTimeout: 20_000,
  socketTimeout: 60_000,
};

export type TransportOptions = {
  meta: SmtpMeta;
  password: string;
  /**
   * Talk to the server in the clear: no implicit TLS, no STARTTLS requirement.
   *
   * This exists so the send path can be exercised end to end over a real SMTP dialogue with
   * a local fake server, which is worth a great deal — the threading headers, the loop
   * marker, the quota accounting around a genuine socket failure. What it is not is a
   * configuration option. Note where it *is not*: `smtpMetaSchema`. A tenant credential
   * cannot express it, `smtpTransportForTenant` never sets it, so no amount of bad data in
   * `tenant_credentials.meta` can turn TLS off for a real send. Reaching it requires writing
   * code that calls `createSmtpTransport` directly.
   */
  allowPlaintext?: boolean;
};

/**
 * A real SMTP transport for one tenant.
 *
 * Pooled with exactly one connection, deliberately. Gmail limits concurrent connections per
 * account and will refuse the extras, and a single connection reused across a batch avoids
 * paying the TLS handshake per message. `rateLimit` spaces sends out at roughly one a
 * second — the daily cap keeps the tenant inside Google's limits, and this keeps a burst
 * from looking like the thing those limits are there to catch.
 */
export function createSmtpTransport(opts: TransportOptions): Transport {
  const plaintext = opts.allowPlaintext === true;
  const transporter = nodemailer.createTransport({
    host: opts.meta.host,
    port: opts.meta.port,
    secure: plaintext ? false : opts.meta.secure,
    // On 587 the connection starts in the clear and must be upgraded. Without this
    // Nodemailer would silently continue unencrypted if the server omitted STARTTLS,
    // which would put an app password on the wire in plaintext.
    requireTLS: !plaintext && !opts.meta.secure,
    ignoreTLS: plaintext,
    auth: { user: opts.meta.user, pass: opts.password },
    pool: true,
    maxConnections: 1,
    maxMessages: 100,
    rateDelta: 1_000,
    rateLimit: 1,
    tls: { minVersion: 'TLSv1.2' },
    ...TIMEOUTS,
  });

  return {
    async send(mail: OutboundMail): Promise<SendResult> {
      const references = mail.references ?? [];
      const info = await transporter.sendMail({
        from: mail.from,
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        messageId: formatMessageId(mail.messageId),
        ...(mail.inReplyTo ? { inReplyTo: formatMessageId(mail.inReplyTo) } : {}),
        ...(references.length > 0 ? { references: formatReferences(references) } : {}),
        headers: {
          // Our own loop marker. If this ever comes back to us on an inbound message the
          // loop has already closed once, and that is the cheapest place to break it —
          // it catches the case no standard header does, our own mail being reflected by
          // a misconfigured forwarder or a client-side rule.
          [LOOP_HEADER]: LOOP_HEADER_VALUE,
          // RFC 3834. Marks this as generated by an automatic responder so that *other*
          // people's mail systems extend us the same courtesy we extend them. Omitting it
          // is how one's own service becomes the other half of somebody else's loop.
          'Auto-Submitted': 'auto-generated',
        },
      });
      return {
        accepted: (info.accepted ?? []).map(String),
        rejected: (info.rejected ?? []).map(String),
        messageId: info.messageId ?? null,
        response: info.response ?? '',
      };
    },
    async close(): Promise<void> {
      transporter.close();
    },
  };
}

/**
 * Builds a transport from the tenant's stored credential.
 *
 * The password is exposed exactly once, into Nodemailer's config, and never assigned to
 * anything that could be logged. `Secret.expose()` is the only place it leaves the wrapper,
 * which is what makes "did this credential end up in a log line" answerable by grep.
 */
export async function smtpTransportForTenant(
  tx: Tx, tenantId: string, masterKey: Buffer,
): Promise<Transport> {
  const loaded = await getCredential(tx, tenantId, 'gmail_smtp', masterKey);
  if (!loaded) {
    throw new Error(
      `tenant ${tenantId} has no gmail_smtp credential; onboarding is incomplete `
      + '(PUT /v1/credentials/gmail_smtp with the app password)',
    );
  }
  const meta = smtpMetaSchema.safeParse(loaded.meta);
  if (!meta.success) {
    throw new Error(
      `tenant ${tenantId} has an unusable gmail_smtp meta: `
      + meta.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '),
    );
  }
  return createSmtpTransport({ meta: meta.data, password: loaded.secret.expose() });
}
