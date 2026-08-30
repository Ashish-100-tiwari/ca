/**
 * One drafting pass: for every active firm that has a model, improve the wording of what is
 * already queued, then classify whatever leads nobody has read.
 *
 *   npm run draft                                  # what cron calls, every five minutes
 *   npm run draft -- --dry-run                     # what would be drafted; no model call at all
 *   npm run draft -- --tenant <uuid> --limit 5
 *   npm run draft -- --compare --limit 3           # template vs model, side by side, writes nothing
 *   npm run draft -- --no-classify                 # work the queue only
 *
 * The crontab becomes three lines, and this one is the only one that is *optional*:
 *
 *   0,30 * * * *       cd /srv/ca/backend && npm run schedule >> /var/log/ca/schedule.log 2>&1
 *   0,5,10,15,20,25,30,35,40,45,50,55 * * * *
 *                      cd /srv/ca/backend && npm run draft >> /var/log/ca/draft.log 2>&1
 *   0,15,30,45 * * * * cd /srv/ca/backend && npm run email >> /var/log/ca/email.log 2>&1
 *
 * Every five minutes because the hold is ten (see DRAFT_HOLD_MS): two chances at a message before
 * the queue takes it, which is what makes a single rate-limited minute cost nothing. Remove the
 * line entirely and the product is Phase 3 — every reminder goes out on time in our own words,
 * ten minutes after it was decided. That is the whole safety argument of this phase, and it is
 * worth being able to demonstrate it by commenting out one cron line.
 *
 * The two properties inherited from the other CLIs, for the same reasons:
 *
 *  1. **One firm's failure is one firm's failure.** A revoked API key, a provider outage, a
 *     mangled `draft_input` — caught per tenant, reported, and the loop moves on. And unlike the
 *     other two passes, a failure here costs nothing but wording.
 *  2. **A firm with no model is not an error.** It is reported as a line of output and skipped,
 *     because that is what every firm looks like between signing up and onboarding finishing.
 */
import { assertUuid, closePools, withAdmin, withTenant, type Tx } from '../db/client.ts';
import { loadAiConfig, loadMasterKey } from '../config.ts';
import { tenants } from '../db/schema.ts';
import type { TxRunner } from '../email/send.ts';
import {
  compareDrafts, draftPass, draftReportLine, listPendingDrafts, type Comparison,
} from './draft.ts';
import { completerForTenant } from './provider.ts';

type Args = {
  tenant: string | null;
  limit: number | undefined;
  dryRun: boolean;
  compare: boolean;
  classify: boolean;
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

  const dryRun = argv.includes('--dry-run');
  const compare = argv.includes('--compare');
  if (dryRun && compare) {
    // --dry-run promises no model call; --compare is nothing but model calls. Silently
    // preferring one would mean a flag that spends a firm's budget when told not to.
    throw new Error('--dry-run and --compare contradict each other; pass one or neither');
  }

  return {
    tenant: tenant === undefined ? null : assertUuid(tenant, '--tenant'),
    limit,
    dryRun,
    compare,
    classify: !argv.includes('--no-classify'),
  };
}

type TenantRow = { id: string; firmName: string };

/**
 * The firms to consider.
 *
 * `withAdmin` for the one legitimately cross-tenant read, confined to two columns; everything
 * after this runs under `withTenant`, so RLS fences the work — and here that matters more than
 * anywhere else in the codebase, because the thing being fenced is what gets put in a prompt and
 * sent to a third party.
 */
async function selectTenants(only: string | null): Promise<TenantRow[]> {
  return withAdmin('drafting pass: list tenants to consider', async (tx: Tx) => {
    const rows = await tx
      .select({ id: tenants.id, firmName: tenants.firmName, status: tenants.status })
      .from(tenants)
      .orderBy(tenants.firmName);
    const active = rows.filter((r) => r.status === 'active');

    if (only === null) return active.map(({ id, firmName }) => ({ id, firmName }));

    const wanted = rows.find((r) => r.id === only);
    if (!wanted) throw new Error(`no such tenant: ${only}`);
    if (wanted.status !== 'active') {
      throw new Error(`tenant ${only} is ${wanted.status}, not active; refusing to draft its mail`);
    }
    return [{ id: wanted.id, firmName: wanted.firmName }];
  });
}

const indent = (text: string): string => text
  .split('\n')
  .map((line) => `      ${line}`)
  .join('\n');

const printComparison = (c: Comparison): void => {
  console.log('\n  %s  ->  %s\n  subject: %s', c.kind, c.contact, c.subject);
  console.log('    --- template (what goes out if the model does not) ---');
  console.log(indent(c.template));
  if (c.model === null) {
    console.log('    --- model: REJECTED, the template above goes out ---\n      %s', c.rejected);
    return;
  }
  console.log('    --- model ---');
  console.log(indent(c.model));
};

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadAiConfig();
  // Loaded even for --dry-run, which needs no key: a pass that would fail on the master key at
  // 9am should fail now, in front of whoever is running the dry run.
  const masterKey = loadMasterKey();
  const list = await selectTenants(args.tenant);

  if (list.length === 0) {
    console.log('no active tenants; nothing to draft');
    return 0;
  }
  console.log(
    'drafting pass for %d tenant(s)%s',
    list.length,
    args.dryRun ? ' (dry run: no model call, nothing written)' : '',
  );

  let failures = 0;

  for (const tenant of list) {
    const runTx: TxRunner = (fn) => withTenant(tenant.id, fn);
    console.log('\n%s (%s)', tenant.firmName, tenant.id);

    try {
      if (args.dryRun) {
        const pending = await runTx((tx) => listPendingDrafts(tx, tenant.id, args.limit ?? 100));
        console.log('  %d row(s) mid-pipeline', pending.length);
        for (const row of pending) {
          // padEnd for the same reason as elsewhere: util.format has no printf widths.
          console.log(
            '    %s %s %s -> %s',
            (row.kind ?? '(no kind)').padEnd(20), (row.draftStatus ?? '(none)').padEnd(10),
            row.status, row.contact,
          );
        }
        continue;
      }

      const resolved = await runTx((tx) =>
        completerForTenant(tx, tenant.id, masterKey, cfg));
      if (resolved.completer === null) {
        // Not a failure, and not counted as one: the templates go out in our own words.
        console.log('  no model: %s', resolved.reason);
        continue;
      }
      console.log('  model %s (%s)', resolved.completer.model, resolved.source);

      if (args.compare) {
        const comparisons = await compareDrafts(runTx, tenant.id, resolved.completer, {
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        });
        if (comparisons.length === 0) console.log('  nothing with recorded facts to compare');
        for (const c of comparisons) printComparison(c);
        continue;
      }

      const report = await draftPass(runTx, tenant.id, resolved.completer, {
        classify: args.classify,
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        log: (line: string) => console.log(line),
      });
      console.log('  %s', draftReportLine(report));
      // Deliberately not a failure exit: `failed` here means the provider refused and the
      // template went out on time, which is the designed behaviour rather than an incident. Only
      // an error that stopped the pass reaching rows at all is worth waking anybody for.
    } catch (err) {
      failures++;
      console.error('  FAILED: %s', (err as Error).message);
    }
  }

  if (failures > 0) {
    console.error('\n%d tenant(s) could not be drafted; the rest completed', failures);
    return 1;
  }
  return 0;
}

if (import.meta.filename === process.argv[1]) {
  let code = 1;
  try {
    code = await main();
  } catch (err) {
    console.error('drafting pass failed: %s', (err as Error).message);
  } finally {
    await closePools();
  }
  process.exit(code);
}
