/**
 * The four daily slots, and which of them a tenant's local clock has reached.
 *
 * Phase 0 had four n8n schedule triggers at 9:00, 9:30, 10:00 and 10:30 — in the n8n
 * instance's timezone, which is the bug. A firm in Kolkata on a server set to UTC got its
 * "9am" compliance reminders at 2:30pm, in the middle of the working afternoon, and there was
 * no way to fix it for one firm without moving it for all of them.
 *
 * Here the times are the tenant's own. There is no daemon and no in-process timer: `npm run
 * schedule` is run from cron every half hour, and each pass asks Postgres for the local time in
 * each tenant's timezone and works out which slots that firm has passed today. Two consequences
 * worth stating, because they are the reason this is a slot table and not four cron lines:
 *
 *   * **Catch-up is free.** The test is "has the local clock passed 09:00", not "is it 09:00",
 *     so a host that was down all morning runs every missed slot on its first pass back. Phase 0
 *     lost anything it slept through.
 *   * **Nothing depends on the server's timezone**, including the server's own idea of the date.
 *     `run_date` is the tenant's date, so two tenants either side of midnight are never confused
 *     for each other.
 *
 * The staggering itself is kept from Phase 0 and is not arbitrary: four scans starting at the
 * same instant would collide on the send quota and mean the least important mail of the day
 * (lead follow-ups) could consume the cap before the most important (a filing due today) was
 * queued. Thirty minutes apart also keeps a firm's clients from receiving four unrelated emails
 * in the same minute.
 */

export type SlotName = 'compliance' | 'documents' | 'leads' | 'invoices';

export type Slot = {
  name: SlotName;
  /** 'HH:MM', 24-hour, zero-padded — so a plain string comparison orders them. */
  at: string;
  /** The `job_runs.kind` this slot writes. Phase 0's names, unchanged. */
  kind: string;
};

export const SLOTS: readonly Slot[] = [
  { name: 'compliance', at: '09:00', kind: 'compliance_reminder' },
  { name: 'documents', at: '09:30', kind: 'document_followup' },
  { name: 'leads', at: '10:00', kind: 'lead_followup' },
  { name: 'invoices', at: '10:30', kind: 'invoice_reminder' },
];

/**
 * After this local time a missed slot is left for tomorrow morning rather than caught up.
 *
 * The catch-up above is what stops a reminder being lost; this is what stops it arriving at
 * 23:50. A client who gets a payment reminder at midnight does not think "their host was down",
 * they think the firm is either disorganised or automated badly, and the whole product depends
 * on it not looking automated badly. Nothing is lost by waiting: every rule here is expressed
 * against dates and elapsed days rather than "did we run today", so tomorrow's 9am pass sends
 * exactly the same thing.
 */
export const SLOT_LATEST_START = '21:00';

/** 'HH:MM' or 'HH:MM:SS' → the 'HH:MM' a slot comparison needs. */
const hhmm = (localTime: string): string => {
  if (!/^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(localTime)) {
    throw new Error(`not an 'HH:MM' local time: ${JSON.stringify(localTime)}`);
  }
  return localTime.slice(0, 5);
};

/**
 * The slots whose time this tenant's local clock has passed, in order.
 *
 * Empty before the first slot of the day and again after `SLOT_LATEST_START`. The caller still
 * has to check `job_runs` — this function only knows about the clock, not about what has
 * already run.
 */
export function slotsDue(localTime: string): Slot[] {
  const now = hhmm(localTime);
  if (now > SLOT_LATEST_START) return [];
  return SLOTS.filter((slot) => now >= slot.at);
}

/** A slot by name, for `--slot` on the command line. Throws listing the valid names. */
export function slotByName(name: string): Slot {
  const found = SLOTS.find((slot) => slot.name === name);
  if (!found) {
    throw new Error(
      `no such slot ${JSON.stringify(name)}; expected one of `
      + SLOTS.map((s) => s.name).join(', '),
    );
  }
  return found;
}
