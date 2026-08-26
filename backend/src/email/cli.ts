/**
 * One pass of the email engine: drain what is queued, poll what has arrived.
 *
 *   npm run email                                  # both, every active tenant
 *   npm run email -- --send                        # outbound only
 *   npm run email -- --poll                        # inbound only
 *   npm run email -- --tenant <uuid> --send        # one firm, useful during onboarding
 *   npm run email -- --poll --mailbox INBOX --limit 50
 *
 * Deliberately a single pass with no loop and no timer. Phase 3 owns scheduling — per-tenant
 * timezones on pg-boss — and building a second, simpler scheduler here would be something to
 * migrate off in three weeks. Until then this is what `cron` or a `while sleep` calls, and
 * it is also the thing a human runs when a firm phones up asking why a reminder has not
 * arrived, which is the more valuable of the two uses.
 *
 * Two properties matter more than anything else this file does:
 *
 *  1. **One firm's failure is one firm's failure.** A wrong app password, an expired token, a
 *     mailbox that times out — each is caught per tenant, recorded, and the loop moves on.
 *     The alternative is that the firm who mistyped their password stops everyone else's mail,
 *     and it stops it silently, at 9am, on the day the GST return is due.
 *  2. **Every connection is closed on every path.** SMTP pools hold a socket; ImapFlow holds a
 *     socket and a keepalive timer. A leak here does not surface as an error, it surfaces as a
 *     process that will not exit and a provider that starts refusing connections.
 */
import { assertUuid, closePools, withAdmin, withTenant, type Tx } from '../db/client.ts';
import { draftHoldForTenant } from '../ai/draft.ts';
import { loadAiConfig, loadMasterKey, type AiConfig } from '../config.ts';
import { tenants } from '../db/schema.ts';
import { drainQueue, type DrainReport, type TxRunner } from './send.ts';
import { smtpTransportForTenant } from './transport.ts';
import { pollMailbox, type PollReport } from './receive.ts';
import { imapSourceForTenant } from './imap.ts';

type Args = {
  tenant: string | null;
  send: boolean;
  poll: boolean;
  mailbox: string;
  limit: number | undefined;
};

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const tenant = get('--tenant');
  const limitRaw = get('--limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`--limit must be a positive integer, got ${JSON.stringify(limitRaw)}`);
  }

  // Neither flag means both, because that is the common case and the flags exist for the
  // uncommon one. Naming both is the same as naming neither rather than an error.
  const send = argv.includes('--send');
  const poll = argv.includes('--poll');

  return {
    tenant: tenant === undefined ? null : assertUuid(tenant, '--tenant'),
    send: send || !poll,
    poll: poll || !send,
    mailbox: get('--mailbox') ?? 'INBOX',
    limit,
  };
}

type TenantRow = { id: string; firmName: string };

/**
 * The tenants to work through.
 *
 * `withAdmin` because this is the one legitimately cross-tenant read in the file, and it is
 * confined to a list of ids and names — everything after this point runs under `withTenant`,
 * so a bug below cannot reach another firm's mail even though the loop knows their ids.
 *
 * Suspended tenants are skipped here as well as being refused inside `drainQueue`. Two checks
 * because they answer different questions: this one keeps a suspended firm's mailbox from
 * being polled at all, and that one keeps any *other* caller from sending on their behalf.
 */
async function selectTenants(only: string | null): Promise<TenantRow[]> {
  return withAdmin('email engine: list tenants to process', async (tx: Tx) => {
    const rows = await tx
      .select({ id: tenants.id, firmName: tenants.firmName, status: tenants.status })
      .from(tenants)
      .orderBy(tenants.firmName);
    const active = rows.filter((r) => r.status === 'active');

    if (only === null) return active.map(({ id, firmName }) => ({ id, firmName }));

    const wanted = rows.find((r) => r.id === only);
    if (!wanted) throw new Error(`no such tenant: ${only}`);
    if (wanted.status !== 'active') {
      throw new Error(`tenant ${only} is ${wanted.status}, not active; refusing to send its mail`);
    }
    return [{ id: wanted.id, firmName: wanted.firmName }];
  });
}

const drainLine = (r: DrainReport): string =>
  `sent ${r.sent}, deferred ${r.deferredCap} (cap) + ${r.deferredTransient} (transient), `
  + `failed ${r.failed}, skipped ${r.skipped}`;

const pollLine = (r: PollReport): string =>
  `fetched ${r.fetched}, ingested ${r.ingested}, duplicates ${r.duplicates}, `
  + `unparseable ${r.unparseable}, cursor ${r.lastUid}`
  + (r.uidValidityChanged ? ' (UIDVALIDITY changed: mailbox re-read)' : '');

async function sendFor(runTx: TxRunner, id: string, masterKey: Buffer, limit?: number) {
  const transport = await runTx((tx) => smtpTransportForTenant(tx, id, masterKey));
  try {
    return await drainQueue(runTx, id, transport, limit === undefined ? {} : { limit });
  } finally {
    await transport.close();
  }
}

async function pollFor(
  runTx: TxRunner, id: string, masterKey: Buffer, cfg: AiConfig, mailbox: string, limit?: number,
) {
  // Asked once per poll rather than once per message, exactly as the scheduler asks it once per
  // pass: an acknowledgement to a lead is held back for the drafting pass only if this firm has
  // a model for that pass to use. null — the default — is Phase 3 behaviour, and the template
  // acknowledgement goes out on the next `npm run email`.
  const draftHoldMs = await runTx((tx) => draftHoldForTenant(tx, id, cfg));
  const source = await runTx((tx) => imapSourceForTenant(tx, id, masterKey));
  // pollMailbox closes the source itself — it has to, because it opens it. Nothing to undo
  // here, and a second close() would be the leak-shaped bug this comment exists to prevent.
  return pollMailbox(runTx, id, source, {
    mailbox, draftHoldMs, ...(limit === undefined ? {} : { limit }),
  });
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const masterKey = loadMasterKey();
  // Read here, never used to reach a model: this pass only needs to know whether `npm run draft`
  // could, so that an acknowledgement it will improve is not sent before it gets the chance.
  const cfg = loadAiConfig();
  const list = await selectTenants(args.tenant);

  if (list.length === 0) {
    console.log('no active tenants; nothing to do');
    return 0;
  }
  console.log(
    '%s for %d tenant(s)',
    [args.send ? 'send' : null, args.poll ? 'poll' : null].filter(Boolean).join(' + '),
    list.length,
  );

  let failures = 0;

  for (const tenant of list) {
    const runTx: TxRunner = (fn) => withTenant(tenant.id, fn);
    console.log('\n%s (%s)', tenant.firmName, tenant.id);

    if (args.send) {
      try {
        console.log('  send  %s', drainLine(await sendFor(runTx, tenant.id, masterKey, args.limit)));
      } catch (err) {
        failures++;
        console.error('  send  FAILED: %s', (err as Error).message);
      }
    }

    if (args.poll) {
      try {
        const report = await pollFor(
          runTx, tenant.id, masterKey, cfg, args.mailbox, args.limit,
        );
        console.log('  poll  %s', pollLine(report));
      } catch (err) {
        // pollMailbox has already written the reason to mailbox_state.last_error, so this is
        // visible to the firm's own dashboard and not only to whoever reads stdout.
        failures++;
        console.error('  poll  FAILED: %s', (err as Error).message);
      }
    }
  }

  if (failures > 0) {
    console.error('\n%d tenant operation(s) failed; the rest completed', failures);
    return 1;
  }
  return 0;
}

if (import.meta.filename === process.argv[1]) {
  let code = 1;
  try {
    code = await main();
  } catch (err) {
    console.error('email run failed: %s', (err as Error).message);
  } finally {
    await closePools();
  }
  process.exit(code);
}
