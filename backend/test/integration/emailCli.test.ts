/**
 * The email runner, as an operator actually invokes it: a subprocess, real arguments, an exit
 * code.
 *
 * This is the only place four things are exercised together, and each of them is otherwise
 * completely untested:
 *
 *   - `smtpTransportForTenant` — the real transport, built from a real vault credential
 *   - implicit TLS on connect, with certificate verification **on**, which is the shipped
 *     configuration (`secure: true`, `minVersion: TLSv1.2`)
 *   - the vault round trip under the deployment's own `CA_MASTER_KEY`, not a test key
 *   - the CLI itself: argument parsing, per-tenant error isolation, exit status
 *
 * emailSend.test.ts injects a plaintext transport on purpose — its subject is orchestration.
 * The consequence is that nothing there would notice if `smtpTransportForTenant` could not
 * build a working transport at all, or if TLS verification failed against a real handshake.
 * That gap is what this file closes.
 *
 * The certificate is trusted by *adding* it as a CA (`NODE_EXTRA_CA_CERTS`), never by
 * disabling verification. The difference matters: switching verification off would prove the
 * mail path works in a configuration we do not ship, which is worth approximately nothing.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { closePools, withAdmin, withTenant, type Tx } from '../../src/db/client.ts';
import { messages, tenants } from '../../src/db/schema.ts';
import { loadMasterKey } from '../../src/config.ts';
import { LOOP_HEADER, LOOP_HEADER_VALUE } from '../../src/email/headers.ts';
import { putCredential } from '../../src/vault/vault.ts';
import { enqueue } from '../../src/email/send.ts';
import { capturedHeader, startFakeSmtp, type FakeSmtp } from './fakeSmtp.ts';
import { dbSkip, dropTestTenant } from './helpers.ts';

const run = promisify(execFile);

/** Repository root for the backend, so the CLI is spawned the way npm would spawn it. */
const backendDir = path.resolve(import.meta.dirname, '../..');

type CliResult = { code: number; stdout: string; stderr: string };

/**
 * A skip reason, or false.
 *
 * Both halves are required and neither can be substituted: without a database there is no
 * tenant to run for, and without openssl there is no certificate, so the TLS handshake this
 * file exists to prove could not happen.
 */
async function cliSkip(): Promise<string | false> {
  if (dbSkip) return dbSkip;
  try {
    await run('openssl', ['version']);
    return false;
  } catch {
    return 'openssl is not on PATH; needed to mint the fake server certificate';
  }
}

const skip = await cliSkip();

describe('the email runner', { skip }, () => {
  let smtp: FakeSmtp;
  let certDir: string;
  let certPath: string;
  let masterKey: Buffer;

  /** Tenants created here, dropped in `after` whatever happens in between. */
  const created: string[] = [];

  /**
   * A tenant, optionally with a working `gmail_smtp` credential.
   *
   * Deliberately not `createTestTenant`: that seeds the data key under `testMasterKey`, and
   * the subprocess decrypts with the `CA_MASTER_KEY` from .env. Two different keys over one
   * data key is exactly the failure the vault is designed to produce, so the credential has
   * to be written under the key the CLI will actually use.
   */
  const makeTenant = async (
    label: string, opts: { credential: boolean; status?: string } = { credential: true },
  ): Promise<{ id: string; fromEmail: string; firmName: string }> => {
    const suffix = randomUUID().slice(0, 8);
    const firmName = `test-cli-${label}-${suffix}`;
    const fromEmail = `office-${suffix}@test.invalid`;

    const id = await withAdmin(`cli test: create ${label}`, async (tx: Tx) => {
      const rows = await tx.insert(tenants).values({
        firmName,
        partnerEmail: `partner-${suffix}@test.invalid`,
        fromEmail,
        ...(opts.status === undefined ? {} : { status: opts.status }),
      }).returning({ id: tenants.id });
      const created = rows[0]?.id;
      if (!created) throw new Error('failed to create tenant');
      return created;
    });
    created.push(id);

    if (opts.credential) {
      await withTenant(id, (tx) => putCredential(
        tx, id, 'gmail_smtp', smtp.password,
        // The meta a real tenant would have, with the host and port pointed at the fake.
        // `secure: true` is the part under test: it selects implicit TLS on connect.
        { host: smtp.host, port: smtp.port, user: fromEmail, secure: true },
        masterKey,
      ));
    }
    return { id, fromEmail, firmName };
  };

  /**
   * Runs the CLI as a child process.
   *
   * `execFile` rejects on a non-zero exit, which here is an expected outcome rather than an
   * error — a tenant whose password is wrong must exit 1 — so the rejection is unwrapped back
   * into a result. A missing `code` would mean the process was killed or never ran, and that
   * is a real failure, so it is left to throw.
   */
  const cli = async (...args: string[]): Promise<CliResult> => {
    const options = {
      cwd: backendDir,
      env: { ...process.env, NODE_EXTRA_CA_CERTS: certPath },
      timeout: 60_000,
    };
    try {
      const { stdout, stderr } = await run('node', ['src/email/cli.ts', ...args], options);
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: unknown; stdout?: string; stderr?: string };
      if (typeof e.code !== 'number') throw err;
      return { code: e.code, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  before(async () => {
    masterKey = loadMasterKey();
    certDir = await mkdtemp(path.join(tmpdir(), 'ca-smtp-cert-'));
    certPath = path.join(certDir, 'cert.pem');
    const keyPath = path.join(certDir, 'key.pem');

    // SAN is not optional: Node matches the connection's IP literal against subjectAltName,
    // and a certificate with only a CN would be rejected by any current TLS stack.
    await run('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ]);

    smtp = await startFakeSmtp({
      tls: {
        key: await readFile(keyPath, 'utf8'),
        cert: await readFile(certPath, 'utf8'),
      },
    });
  });

  after(async () => {
    await smtp.stop();
    for (const id of created) await dropTestTenant(id);
    await rm(certDir, { recursive: true, force: true });
    await closePools();
  });

  it('sends a queued message over verified TLS and exits zero', async () => {
    const firm = await makeTenant('send');
    smtp.captured.length = 0;

    const queued = await withTenant(firm.id, (tx) => enqueue(tx, firm.id, {
      contact: 'client@sharma-cli.example',
      subject: 'Sales register for August',
      body: 'Please send the sales register.',
      entityRef: `document:${randomUUID()}`,
    }));
    assert.equal(queued.queued, true);

    const result = await cli('--send', '--tenant', firm.id);
    assert.equal(result.code, 0, `expected success, got:\n${result.stderr}`);
    assert.match(result.stdout, /send {2}sent 1,/);
    assert.match(result.stdout, new RegExp(firm.firmName));

    // The message reached the server, over TLS, authenticated as the firm's own address.
    assert.equal(smtp.captured.length, 1);
    const mail = smtp.captured[0]!;
    assert.equal(mail.user, firm.fromEmail, 'each firm authenticates as itself');
    assert.deepEqual(mail.envelopeTo, ['client@sharma-cli.example']);
    assert.equal(capturedHeader(mail.raw, 'Subject'), 'Sales register for August');
    // The loop markers are on the wire, not merely in the orchestrator's intent.
    assert.equal(capturedHeader(mail.raw, 'Auto-Submitted'), 'auto-generated');
    assert.equal(capturedHeader(mail.raw, LOOP_HEADER), LOOP_HEADER_VALUE,
      'our own loop marker survives to the wire, which is what makes it catchable inbound');

    // And the row agrees with what happened.
    const [row] = await withTenant(firm.id, (tx: Tx) => tx.select().from(messages)
      .where(eq(messages.id, queued.queued ? queued.id : '')));
    assert.equal(row!.status, 'sent');
    assert.ok(row!.sentAt);
    assert.equal(row!.sendDate !== null, true, 'the send is attributed to a day, for the cap');
  });

  it('polls and sends in one pass when neither flag is given', async () => {
    // The default invocation, which is what cron will run. The poll half fails — there is no
    // IMAP server behind the credential — and that is the point: the send half must still
    // have happened, and the exit code must still report that something went wrong.
    const firm = await makeTenant('both');
    smtp.captured.length = 0;
    await withTenant(firm.id, (tx) => enqueue(tx, firm.id, {
      contact: 'client@both-cli.example',
      subject: 'Reminder',
      body: 'Due next week.',
      entityRef: `document:${randomUUID()}`,
    }));

    const result = await cli('--tenant', firm.id);
    assert.match(result.stdout, /send \+ poll for 1 tenant/);
    assert.match(result.stdout, /send {2}sent 1,/);
    assert.equal(smtp.captured.length, 1, 'the outbound half completed');
    assert.equal(result.code, 1, 'and the failed poll is still reported in the exit status');
    assert.match(result.stderr, /poll {2}FAILED/);
  });

  it('reports a firm with no credential without touching the others', async () => {
    // The most common real failure: onboarding stopped halfway. It must name the tenant, say
    // what is missing, and exit non-zero — and it must not be able to stop anyone else.
    const broken = await makeTenant('nocred', { credential: false });
    const result = await cli('--send', '--tenant', broken.id);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /send {2}FAILED: .*no gmail_smtp credential/);
    assert.match(result.stderr, /onboarding is incomplete/);
    assert.match(result.stdout, new RegExp(broken.firmName), 'the failing firm is named');
    assert.match(result.stderr, /1 tenant operation\(s\) failed; the rest completed/);
  });

  it('records a wrong app password as a failure rather than a crash', async () => {
    const firm = await makeTenant('badpw', { credential: false });
    await withTenant(firm.id, (tx) => putCredential(
      tx, firm.id, 'gmail_smtp', 'not-the-app-password',
      { host: smtp.host, port: smtp.port, user: firm.fromEmail, secure: true },
      masterKey,
    ));
    await withTenant(firm.id, (tx) => enqueue(tx, firm.id, {
      contact: 'client@badpw-cli.example',
      subject: 'Reminder',
      body: 'Due next week.',
      entityRef: `document:${randomUUID()}`,
    }));

    // drainQueue owns this failure — an auth refusal fails the whole day rather than retrying
    // it 300 times — so the CLI exits zero: it ran correctly, and the queue recorded the
    // problem where the firm can see it.
    const result = await cli('--send', '--tenant', firm.id);
    assert.equal(result.code, 0, `expected a clean run, got:\n${result.stderr}`);
    assert.match(result.stdout, /send {2}sent 0,.*failed 1/);

    const [row] = await withTenant(firm.id, (tx: Tx) => tx.select().from(messages)
      .where(eq(messages.tenantId, firm.id)));
    assert.equal(row!.status, 'failed');
    assert.match(row!.error ?? '', /Invalid login|535|EAUTH/i);
  });

  it('refuses to send for a suspended tenant', async () => {
    const firm = await makeTenant('suspended', { credential: true, status: 'suspended' });
    const result = await cli('--send', '--tenant', firm.id);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /is suspended, not active/);
  });

  it('rejects a tenant id that is not a uuid, before opening anything', async () => {
    const result = await cli('--send', '--tenant', 'not-a-uuid');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--tenant/);
  });

  it('rejects a nonsense limit rather than silently sending everything', async () => {
    const result = await cli('--send', '--tenant', randomUUID(), '--limit', '0');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--limit must be a positive integer/);
  });

  it('says so plainly when the tenant does not exist', async () => {
    const result = await cli('--send', '--tenant', randomUUID());
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no such tenant/);
  });
});
