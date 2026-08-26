/**
 * Phase 0 -> Phase 1 migration for one firm.
 *
 *   # export each tab of the firm's Sheet as CSV into one directory, then:
 *   npm run import -- --tenant <uuid> --dir ./exports/sharma --dry-run
 *   npm run import -- --tenant <uuid> --dir ./exports/sharma
 *
 * --dry-run is the default posture, not an afterthought: it parses, validates and prints
 * everything it would write without opening a write transaction. The intended workflow is
 * to run it, send the problem list to the firm, have them fix the spreadsheet, and repeat
 * until the list is empty. The import itself is idempotent, so running it again after a
 * correction is safe.
 *
 * Any error-severity problem aborts the write. Warnings do not, but they are printed and
 * they are worth reading — "marked Received with no received_date" means a date got
 * approximated.
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseCsv } from './csv.ts';
import {
  buildImportPlan, countBySeverity, type Source, type SheetTab,
} from './mapping.ts';
import { loadPlan } from './load.ts';
import { assertUuid, closePools, withTenant } from '../db/client.ts';

const TABS: readonly SheetTab[] = [
  'Clients', 'Compliance_Calendar', 'Documents_Tracker', 'Leads', 'Invoices',
  'Query_Log', 'Error_Log',
];

type Args = { tenant: string; dir: string; dryRun: boolean };

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const tenant = get('--tenant');
  const dir = get('--dir');
  if (!tenant || !dir) {
    throw new Error('usage: --tenant <uuid> --dir <csv directory> [--dry-run]');
  }
  return { tenant: assertUuid(tenant, '--tenant'), dir, dryRun: argv.includes('--dry-run') };
}

/**
 * Reads `<Tab>.csv` for each known tab. A missing file is fine — a firm that never used
 * the leads branch has no Leads.csv, and demanding one would just invite a placebo file.
 * An *unrecognised* file is reported, because it is usually a rename typo.
 */
async function readSource(dir: string): Promise<{ source: Source; found: string[] }> {
  const present = new Set(await readdir(dir));
  const source: Source = {};
  const found: string[] = [];

  for (const tab of TABS) {
    const filename = `${tab}.csv`;
    if (!present.has(filename)) continue;
    const parsed = parseCsv(await readFile(path.join(dir, filename), 'utf8'));
    source[tab] = { rows: parsed.rows, lines: parsed.lines };
    found.push(`${filename} (${parsed.rows.length} rows)`);
    present.delete(filename);
  }

  for (const leftover of present) {
    if (leftover.toLowerCase().endsWith('.csv')) {
      console.warn('warning: ignoring %s — not one of %s', leftover, TABS.join(', '));
    }
  }
  return { source, found };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const { source, found } = await readSource(args.dir);
  if (found.length === 0) {
    console.error('no recognised CSV files in %s — expected %s', args.dir, TABS.join(', '));
    return 1;
  }
  console.log('read:\n  %s', found.join('\n  '));

  const plan = buildImportPlan(source);
  const { errors, warnings } = countBySeverity(plan.problems);

  if (plan.problems.length) {
    console.log('\nproblems:');
    for (const p of plan.problems) {
      console.log(
        '  %s %s:%d%s %s%s',
        p.severity === 'error' ? 'ERROR  ' : 'warning',
        p.tab, p.line,
        p.field ? ` [${p.field}]` : '',
        p.message,
        p.value ? ` (value: ${JSON.stringify(p.value)})` : '',
      );
    }
  }

  console.log(
    '\nwould import: %d clients, %d compliance items, %d documents, %d invoices, '
    + '%d leads, %d messages, %d error records',
    plan.clients.length, plan.complianceItems.length, plan.documents.length,
    plan.invoices.length, plan.leads.length, plan.messages.length, plan.errors.length,
  );
  console.log('%d error(s), %d warning(s)', errors, warnings);

  if (errors > 0) {
    console.error(
      '\nrefusing to import: fix the %d error row(s) in the spreadsheet and re-run.', errors,
    );
    return 1;
  }
  if (args.dryRun) {
    console.log('\ndry run: nothing written');
    return 0;
  }

  const counts = await withTenant(args.tenant, (tx) => loadPlan(tx, args.tenant, plan));
  console.log('\nimported into tenant %s:', args.tenant);
  // padEnd, not a '%-16s' width in the format string: console.log delegates to
  // util.format, which understands %s and %d but no printf-style width or flags, so the
  // specifier prints literally and the arguments shift.
  for (const [key, value] of Object.entries(counts)) {
    console.log('  %s %d', key.padEnd(16), value);
  }
  return 0;
}

if (import.meta.filename === process.argv[1]) {
  let code = 1;
  try {
    code = await main();
  } catch (err) {
    console.error('import failed: %s', (err as Error).message);
  } finally {
    await closePools();
  }
  process.exit(code);
}
