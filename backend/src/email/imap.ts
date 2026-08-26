/**
 * The real IMAP implementation of `MailboxSource`, over ImapFlow.
 *
 * Kept as thin as the SMTP transport and for the same reason: everything worth testing about
 * receiving mail lives in receive.ts and route.ts, and it can only be tested there if this
 * file has no logic in it worth testing.
 *
 * Read-only, always. `mailboxOpen(..., { readOnly: true })` means polling never sets \Seen,
 * so the firm's own inbox looks exactly as it would if we were not there. Marking their
 * client mail as read on their behalf would be the fastest way to lose a customer's trust in
 * the product, and it is a one-word decision to get right.
 */
import { ImapFlow } from 'imapflow';
import { z } from 'zod';
import type { Tx } from '../db/client.ts';
import { getCredential } from '../vault/vault.ts';
import type { FetchedMessage, MailboxSource, MailboxStatus } from './receive.ts';

/** The non-secret half of a `gmail_imap` credential. */
export const imapMetaSchema = z.object({
  host: z.string().min(1).default('imap.gmail.com'),
  port: z.coerce.number().int().min(1).max(65535).default(993),
  user: z.string().min(3),
  secure: z.coerce.boolean().default(true),
});

export type ImapMeta = z.infer<typeof imapMetaSchema>;

export type ImapSourceOptions = {
  meta: ImapMeta;
  password: string;
  /** Bounds a single poll's memory: how many messages to ask for at once. */
  batchSize?: number;
};

/** What ImapFlow yields from `fetch()` when `uid` and `source` are requested. */
type FetchedRow = { uid: number; source?: Buffer | undefined };

/**
 * The `N:*` guard, extracted so it can be tested without an IMAP server.
 *
 * An IMAP `N:*` range **never returns an empty set**: if no message has a UID at or above N,
 * the server returns the *last* message in the mailbox instead. That is not a quirk of one
 * server, it is what the sequence-set grammar requires, and it is the single most expensive
 * thing to get wrong here — on an idle mailbox the newest message comes back on every poll,
 * forever. It would be deduped by the unique index, so nothing visible breaks; the firm just
 * pays a full fetch and MIME parse of the same message every polling interval for the life of
 * the account.
 *
 * It lives here rather than in receive.ts because it is a property of the protocol, and
 * `MailboxSource` is the boundary that promises the layer above never sees one twice.
 */
export async function* onlyNewerThan(
  afterUid: number,
  batchSize: number,
  fetched: AsyncIterable<FetchedRow>,
): AsyncIterable<FetchedMessage> {
  let seen = 0;
  for await (const msg of fetched) {
    if (msg.uid <= afterUid) continue;
    // No source means the fetch came back without the body — nothing to parse, and yielding
    // an empty buffer would record a blank message rather than skip a broken one.
    if (!msg.source) continue;
    yield { uid: msg.uid, source: msg.source };
    // Bounds one poll's work, not the mailbox's. The cursor advances per message, so the
    // remainder is picked up by the next poll rather than lost.
    if (++seen >= batchSize) return;
  }
}

export function createImapSource(opts: ImapSourceOptions): MailboxSource {
  const client = new ImapFlow({
    host: opts.meta.host,
    port: opts.meta.port,
    secure: opts.meta.secure,
    auth: { user: opts.meta.user, pass: opts.password },
    // Off, and this is not a preference. ImapFlow's logger prints protocol traffic, and the
    // IMAP LOGIN command carries the app password as an argument.
    logger: false,
    emitLogs: false,
    // Polling, not IDLE. IDLE means holding a connection open per tenant indefinitely, which
    // at any real tenant count is hundreds of sockets and a reconnect strategy for each; the
    // plan allows either. Auto-IDLE between our own commands would also add two round-trips
    // to every one of them.
    disableAutoIdle: true,
    tls: { minVersion: 'TLSv1.2' },
    // Bounded waits, for the reason transport.ts gives about SMTP and one more that is
    // specific to receiving. ImapFlow's defaults are 90s to connect and 300s of socket
    // inactivity; the runner works through tenants in sequence, so one firm whose mailbox
    // hangs rather than fails would delay every firm after it by up to six minutes, and on a
    // short polling interval that is a backlog that never clears. A bounded wait turns it
    // into an ordinary error against one tenant's mailbox_state.last_error.
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
  });

  let connected = false;

  return {
    async open(mailbox: string): Promise<MailboxStatus> {
      await client.connect();
      connected = true;
      const box = await client.mailboxOpen(mailbox, { readOnly: true });
      return {
        // uidValidity is a bigint because IMAP allows the full unsigned 32-bit range.
        // Number is exact well past that, so the conversion is lossless.
        uidValidity: Number(box.uidValidity),
        uidNext: box.uidNext ?? 0,
      };
    },

    fetchSince(afterUid: number): AsyncIterable<FetchedMessage> {
      return onlyNewerThan(
        afterUid,
        opts.batchSize ?? 200,
        client.fetch(`${afterUid + 1}:*`, { uid: true, source: true }, { uid: true }),
      );
    },

    async close(): Promise<void> {
      if (!connected) return;
      connected = false;
      try {
        await client.logout();
      } catch {
        // A server that dropped the connection first makes LOGOUT fail, and there is nothing
        // useful to do about it: the socket is going away either way. close() is
        // unconditional so a failed logout cannot leak the handle.
        client.close();
      }
    },
  };
}

/**
 * Builds an IMAP source from the tenant's stored credential.
 *
 * Falls back to the `gmail_smtp` credential when no separate `gmail_imap` one exists, because
 * a Gmail app password authenticates both and asking the firm to paste the same secret into
 * two fields during onboarding invites them to get one of them wrong.
 */
export async function imapSourceForTenant(
  tx: Tx, tenantId: string, masterKey: Buffer,
): Promise<MailboxSource> {
  const loaded = await getCredential(tx, tenantId, 'gmail_imap', masterKey)
    ?? await getCredential(tx, tenantId, 'gmail_smtp', masterKey);
  if (!loaded) {
    throw new Error(
      `tenant ${tenantId} has neither a gmail_imap nor a gmail_smtp credential; `
      + 'onboarding is incomplete',
    );
  }
  // An SMTP meta names smtp.gmail.com on port 465, which is not an IMAP server. The schema
  // defaults cover the host and port; only the username carries over, which is the part that
  // is genuinely shared.
  const source = { ...loaded.meta };
  if (typeof source.host === 'string' && source.host.includes('smtp')) {
    delete source.host;
    delete source.port;
    delete source.secure;
  }
  const meta = imapMetaSchema.safeParse(source);
  if (!meta.success) {
    throw new Error(
      `tenant ${tenantId} has an unusable IMAP meta: `
      + meta.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '),
    );
  }
  return createImapSource({ meta: meta.data, password: loaded.secret.expose() });
}
