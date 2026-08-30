/**
 * One scheduling pass: for every active firm, work out what time it is *there* and run whatever
 * of the day's four slots that clock has reached.
 *
 *   npm run schedule                                 # what cron calls, every 30 minutes
 *   npm run schedule -- --dry-run                    # decide and print, write nothing
 *   npm run schedule -- --tenant <uuid> --dry-run    # why has this firm not had its reminders?
 *   npm run schedule -- --slot invoices              # force one slot, ignoring the clock
 *   npm run schedule -- --all-slots                  # force all four, ignoring the clock
 *
 * The crontab is two lines, and the order is the point (written with explicit minute lists
 * because the step form of a cron field cannot appear inside a block comment):
 *
 *   0,30 * * * *  cd /srv/ca/backend && npm run schedule >> /var/log/ca/schedule.log 2>&1
 *   0,15,30,45 * * * *  cd /srv/ca/backend && npm run email >> /var/log/ca/email.log 2>&1
 *
 * This pass decides and queues; `npm run email` sends and polls. Splitting them is what makes
 * "kill it mid-run" harmless — see the transaction argument at the top of runner.ts — and it also
 * means a provider outage delays delivery without corrupting a single decision.
 *
 * Every half hour is not arbitrary: it is the coarsest interval that cannot miss a slot, since
 * the slots are 30 minutes apart and each one is claimed for the day the first time a pass sees
 * that the local clock has passed it. Running more often is harmless — the second pass finds the
 * slot rows already settled and does nothing.
 *
 * Two properties this file exists to hold, both inherited from the email CLI for the same
 * reasons:
 *
 *  1. **One firm's failure is one firm's failure.** A bad timezone string, a corrupt due date,
 *     a lost connection — caught per tenant, counted, and the loop moves on. The alternative is
 *     that one firm's bad row stops every other firm's reminders, at 9am, on a due date.
 *  2. **Nothing here decides what day it is.** The date and the local time both come from
 *     Postgres, in the tenant's timezone, from one statement. The host's clock only decides *when
 *     this process runs*, never *what it concludes*, so moving the server between regions changes
 *     nothing a client would see.
 */
import { assertUuid, closePools, withAdmin, withTenant, type Tx } from '../db/client.ts';
import { draftHoldForTenant } from '../ai/draft.ts';
import { loadAiConfig, type AiConfig } from '../config.ts';
import { tenants } from '../db/schema.ts';
import { nowInTimezone } from '../domain/jobRuns.ts';
import type { TxRunner } from '../email/send.ts';
import { reportLine, runSlot, type TenantContext } from './runner.ts';
import { SLOTS, slotByName, slotsDue, type Slot } from './slots.ts';

type Args = {
  tenant: string | null;
  /** A named slot to run regardless of the clock, or null to use the clock. */
  slot: Slot | null;
  allSlots: boolean;
  dryRun: boolean;
  limit: number | undefined;
};

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const tenant = get('--tenant');
  const slot = get('--slot');
  const limitRaw = get('--limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`--limit must be a positive integer, got ${JSON.stringify(limitRaw)}`);
  }

  const allSlots = argv.includes('--all-slots');
  if (slot !== undefined && allSlots) {
    throw new Error('--slot and --all-slots contradict each other; pass one or neither');
  }

  return {
    tenant: tenant === undefined ? null : assertUuid(tenant, '--tenant'),
    slot: slot === undefined ? null : slotByName(slot),
    allSlots,
    dryRun: argv.includes('--dry-run'),
    limit,
  };
}

type TenantRow = {
  id: string;
  firmName: string;
  timezone: string;
  partnerEmail: string;
};

/**
 * The firms to consider.
 *
 * `withAdmin` for the one legitimately cross-tenant read, confined to four columns; everything
 * after this runs under `withTenant`, so RLS still fences the work even though this loop knows
 * every id.
 *
 * Suspended firms are skipped here as well as being refused inside `enqueue`. The duplication is
 * deliberate: this check means a suspended firm's rows are not even scanned, and that one means
 * no other caller can queue mail on their behalf either.
 */
async function selectTenants(only: string | null): Promise<TenantRow[]> {
  return withAdmin('scheduler: list tenants to consider', async (tx: Tx) => {
    const rows = await tx
      .select({
        id: tenants.id,
        firmName: tenants.firmName,
        timezone: tenants.timezone,
        partnerEmail: tenants.partnerEmail,
        status: tenants.status,
      })
      .from(tenants)
      .orderBy(tenants.firmName);
    const active = rows.filter((r) => r.status === 'active');

    if (only === null) {
      return active.map(({ id, firmName, timezone, partnerEmail }) => (
        { id, firmName, timezone, partnerEmail }
      ));
    }

    const wanted = rows.find((r) => r.id === only);
    if (!wanted) throw new Error(`no such tenant: ${only}`);
    if (wanted.status !== 'active') {
      throw new Error(
        `tenant ${only} is ${wanted.status}, not active; refusing to schedule its reminders`,
      );
    }
    const { id, firmName, timezone, partnerEmail } = wanted;
    return [{ id, firmName, timezone, partnerEmail }];
  });
}

async function runTenant(row: TenantRow, args: Args, cfg: AiConfig): Promise<{ failed: boolean }> {
  const runTx: TxRunner = (fn) => withTenant(row.id, fn);

  // One instant and one local clock reading for the whole tenant, so every slot in this pass
  // agrees about the date even if the scan takes minutes.
  const now = new Date();
  const local = await runTx((tx) => nowInTimezone(tx, row.timezone));
  // Asked once per tenant, not once per message: it is three cheap facts and no decryption, and
  // asking per message would put a credential lookup inside every enqueue. null here — the
  // default, and what every firm looks like before onboarding — means nothing is held back and
  // this pass behaves exactly as it did in Phase 3.
  const draftHoldMs = await runTx((tx) => draftHoldForTenant(tx, row.id, cfg));

  const wanted: readonly Slot[] = args.slot !== null
    ? [args.slot]
    : args.allSlots ? SLOTS : slotsDue(local.time);

  console.log(
    '\n%s (%s)\n  local %s %s — %s%s',
    row.firmName, row.id, local.date, local.time,
    wanted.length === 0
      ? 'no slot reached yet today'
      : `slot(s): ${wanted.map((s) => s.name).join(', ')}`,
    draftHoldMs === null
      ? ''
      : `; client mail held ${Math.round(draftHoldMs / 60_000)}m for drafting`,
  );
  if (wanted.length === 0) return { failed: false };

  const tenant: TenantContext = {
    id: row.id,
    firmName: row.firmName,
    partnerEmail: row.partnerEmail,
    today: local.date,
    draftHoldMs,
  };

  let failed = false;
  for (const slot of wanted) {
    try {
      const report = await runSlot(runTx, tenant, slot, {
        now,
        dryRun: args.dryRun,
        // Per-entity detail is worth reading when a human is asking a question, and is noise in
        // a log that runs 48 times a day.
        ...(args.dryRun ? { log: (line: string) => console.log(line) } : {}),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      });
      // padEnd, not a '%-11s' width in the format string — see the note in importer/cli.ts:
      // console.log delegates to util.format, which has no printf widths, so the specifier prints
      // literally and every argument after it shifts one place left.
      console.log('  %s %s', slot.name.padEnd(11), reportLine(report));
      // Entity-level failures are already counted inside the report; surfacing them as a tenant
      // failure is what makes cron's non-zero exit mean "somebody look at this".
      if (report.failed > 0 || report.truncated) failed = true;
    } catch (err) {
      failed = true;
      console.error('  %s FAILED: %s', slot.name.padEnd(11), (err as Error).message);
    }
  }
  return { failed };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  // Read once, and deliberately without the master key: this pass never decrypts an API key or
  // talks to a model, it only needs to know whether a later pass could.
  const cfg = loadAiConfig();
  const list = await selectTenants(args.tenant);

  if (list.length === 0) {
    console.log('no active tenants; nothing to schedule');
    return 0;
  }
  console.log(
    'scheduling pass for %d tenant(s)%s',
    list.length,
    args.dryRun ? ' (dry run: nothing will be claimed or queued)' : '',
  );

  let failures = 0;
  for (const row of list) {
    try {
      if ((await runTenant(row, args, cfg)).failed) failures++;
    } catch (err) {
      // Reaching here means the tenant's local time could not even be resolved — almost always
      // an invalid timezone string on the row.
      failures++;
      console.error('  FAILED: %s', (err as Error).message);
    }
  }

  if (failures > 0) {
    console.error('\n%d tenant(s) had failures; the rest completed', failures);
    return 1;
  }
  return 0;
}

if (import.meta.filename === process.argv[1]) {
  let code = 1;
  try {
    code = await main();
  } catch (err) {
    console.error('scheduling pass failed: %s', (err as Error).message);
  } finally {
    await closePools();
  }
  process.exit(code);
}
