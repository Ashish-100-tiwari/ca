/**
 * A real SMTP server, in-process, that keeps what it is given.
 *
 * Chosen over a stubbed Transport because the things most likely to be wrong about sending
 * mail are not in our code — they are in the bytes. Whether `references` reaches the wire as
 * a single folded header, whether the loop marker survives Nodemailer's header handling,
 * whether a 4xx reply is classified the way the queue assumes: none of that is observable
 * against a stub that resolves a promise. The orchestration tests use a stub where the point
 * is orchestration; this is for the parts where the point is the protocol.
 *
 * smtp-server is MIT-0 and a devDependency, so it ships with nothing.
 */
import { SMTPServer } from 'smtp-server';
import type { AddressInfo } from 'node:net';

export type CapturedMail = {
  /** The raw message as the server received it, headers and all. */
  raw: string;
  envelopeFrom: string;
  envelopeTo: string[];
  /** The username the client authenticated as. */
  user: string;
};

/**
 * How the server should answer the next DATA. Null means accept.
 *
 * `responseCode` matters: it is what `isRefundableSendError` reads to decide whether a slot
 * goes back, so a test that wants to exercise the refund path has to make the server reply
 * the way a real one would rather than just break the socket.
 */
export type NextReply = { message: string; responseCode?: number } | null;

export type FakeSmtp = {
  host: string;
  port: number;
  password: string;
  captured: CapturedMail[];
  /** Applies to the next DATA only, then resets. */
  rejectNext(reply: NextReply): void;
  /** Rejects every DATA until cleared with null. */
  rejectAll(reply: NextReply): void;
  stop(): Promise<void>;
};

export async function startFakeSmtp(
  options: {
    password?: string;
    /**
     * PEM key and certificate. Given, the server speaks implicit TLS on connect, exactly like
     * smtp.gmail.com:465, and the client must *verify* it — the caller arranges that by
     * pointing `NODE_EXTRA_CA_CERTS` at the certificate.
     *
     * That distinction is the whole reason this option exists. Adding a CA leaves certificate
     * verification switched on, so what gets tested is the configuration we actually ship
     * (`secure: true`, `minVersion: TLSv1.2`, no `rejectUnauthorized: false` anywhere).
     * Turning verification off in the client would have tested a configuration that never
     * runs, which is why the plaintext mode below exists instead — reachable only from
     * `createSmtpTransport({ allowPlaintext: true })`, never from a tenant credential.
     */
    tls?: { key: string; cert: string };
  } = {},
): Promise<FakeSmtp> {
  const password = options.password ?? 'fake-app-password';
  const captured: CapturedMail[] = [];
  let nextReply: NextReply = null;
  let standingReply: NextReply = null;
  const tls = options.tls;

  const server = new SMTPServer({
    // Plaintext by default. The certificate would be self-signed and unverifiable, and a test
    // that turned verification off would be testing a configuration we never ship. The
    // transport's `allowPlaintext` is the matching half of this, and it is deliberately
    // unreachable from a tenant credential. Pass `tls` to get the real thing instead.
    secure: tls !== undefined,
    ...(tls === undefined ? {} : { key: tls.key, cert: tls.cert }),
    hideSTARTTLS: true,
    // AUTH on an unencrypted connection, which a real server should refuse and this one has
    // to allow: the point is that the transport authenticates at all. Under TLS the question
    // does not arise, because the whole session is already encrypted.
    allowInsecureAuth: tls === undefined,
    authOptional: false,
    disabledCommands: ['STARTTLS'],
    logger: false,

    // Any username, one password. Each tenant authenticates as its own from-address — which
    // is what Gmail requires and what makes the two-tenant test meaningful — so the username
    // is recorded rather than checked, and the password is what has to be right.
    onAuth(auth, _session, callback) {
      if (auth.password === password && (auth.username ?? '') !== '') {
        callback(null, { user: auth.username });
        return;
      }
      // Shaped like Gmail's refusal, so the transport's EAUTH path is the real one.
      callback(Object.assign(new Error('Invalid login'), { responseCode: 535 }));
    },

    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const reply = nextReply ?? standingReply;
        nextReply = null;
        if (reply) {
          callback(Object.assign(
            new Error(reply.message),
            reply.responseCode === undefined ? {} : { responseCode: reply.responseCode },
          ));
          return;
        }
        captured.push({
          raw: Buffer.concat(chunks).toString('utf8'),
          envelopeFrom: session.envelope.mailFrom === false
            ? ''
            : session.envelope.mailFrom.address,
          envelopeTo: session.envelope.rcptTo.map((r) => r.address),
          user: String(session.user ?? ''),
        });
        callback(null);
      });
    },
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.on('error', reject);
    // Port 0: the OS picks a free one, so a stale process from an earlier run cannot make
    // this test fail for a reason that has nothing to do with mail.
    server.listen(0, '127.0.0.1', () => {
      const address = server.server.address() as AddressInfo | null;
      if (!address) reject(new Error('fake SMTP server did not bind'));
      else resolve(address.port);
    });
  });

  return {
    host: '127.0.0.1',
    port,
    password,
    captured,
    rejectNext(reply) { nextReply = reply; },
    rejectAll(reply) { standingReply = reply; },
    stop() {
      return new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}

/** One header's value out of a captured raw message, unfolded. Null when absent. */
export function capturedHeader(raw: string, name: string): string | null {
  const headerBlock = raw.split(/\r?\n\r?\n/)[0] ?? '';
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    if (line.slice(0, colon).trim().toLowerCase() === name.toLowerCase()) {
      return line.slice(colon + 1).trim();
    }
  }
  return null;
}
