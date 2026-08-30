'use server';

/**
 * Every write the data screens make. Two actions, five entities, six operations.
 *
 * One file rather than one per entity, because what varies between a client and an invoice is the
 * *fields*, and those are already described once in lib/entities.ts. What does not vary is the part
 * that is easy to get wrong: which path to call, what to do with an empty form field, and how to
 * turn a status code into a sentence a partner can act on. Five copies of that is five chances for
 * one of them to forget that `''` is not a phone number.
 *
 * **The two safety properties, both of which are about the request never being trusted:**
 *
 *   * `entity` and `op` arrive as form fields, which means they arrive from the browser, which
 *     means a person can type them. Both are checked against a whitelist (`isEntityKey`, `isOp`)
 *     before either reaches a URL. Interpolating them unchecked would let a posted
 *     `entity=../internal/tenants` make this tier issue a request it has no business issuing — and
 *     while the backend would refuse it for want of a token, a path built from user input is not a
 *     thing to leave standing on that assurance.
 *   * No field here names *who* is acting. Identity comes from the session cookie the backend
 *     reads, exactly as in the approvals actions: a `userId` in a payload would be a field somebody
 *     could edit to record their edit as someone else's.
 *
 * Nothing else is decided here. The role rule for a delete is in the backend
 * (`refusedForRole` in routes/appTables.ts) and in the `errors` table's grants; the field rules are
 * zod schemas beside it; the CHECK constraints under those. This file forwards and explains.
 */
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { callAsUser } from '@/lib/session';
import {
  ENTITIES, OPS, fieldsFor, isEntityKey, isOp, type EntityMeta,
} from '@/lib/entities';
// Imported, not declared here: a 'use server' module may only export async functions, and a `const`
// among them breaks the module at its first invocation. See the note in formState.ts.
import type { FormState } from './formState';

/**
 * Create or update one row.
 *
 * `id` present means an edit. That is the only difference in the request — POST to the collection
 * against PATCH to the row — and the fields offered differ because `fieldsFor` says they do: a
 * client's reference and an invoice's number may be set once and not rewritten afterwards, since
 * they are what the firm's own correspondence and bank statements refer to.
 */
export async function saveRow(_prev: FormState, form: FormData): Promise<FormState> {
  const entity = form.get('entity');
  if (!isEntityKey(entity)) return { error: 'That is not a table on this dashboard.', message: null };
  const meta = ENTITIES[entity];

  const id = String(form.get('id') ?? '').trim();
  const editing = id !== '';
  const body = collect(meta, form, editing ? 'edit' : 'create');

  if (editing && Object.keys(body).length === 0) {
    return { error: 'Nothing was changed.', message: null };
  }

  const res = editing
    ? await callAsUser<{ data: { id: string } }>(`/app/${meta.api}/${id}`, {
      method: 'PATCH', body,
    })
    : await callAsUser<{ data: { id: string } }>(`/app/${meta.api}`, { method: 'POST', body });

  if (!res.ok) return { error: explain(res.status, res.error, meta, 'save'), message: null };

  // The list is a different URL and its own cached render, and both are now stale. Revalidating
  // only the page we are on would show a partner an edit that their own list denies.
  revalidatePath(meta.href);
  if (editing) {
    revalidatePath(`${meta.href}/${id}`);
    // Deliberately no redirect: the person is on the row they were editing and the useful next
    // action — press a transition button, fix another field — is right here.
    return { error: null, message: 'Saved.' };
  }

  // Outside any try: redirect() signals by throwing. Straight to the new row, because for four of
  // the five entities the next thing to do is a button on it.
  redirect(`${meta.href}/${res.data.data.id}`);
}

/**
 * A transition, or a delete. See OPS in lib/entities.ts for what each one is and which send mail.
 *
 * The 202 is the outcome worth reading rather than a failure: the backend answers it when a message
 * was deliberately *not* queued — a rate limit, a role address like accounts@, a suspended firm —
 * and records a `skipped` row saying why. A screen that reported that as an error would have a
 * partner pressing the button again.
 */
export async function actOnRow(_prev: FormState, form: FormData): Promise<FormState> {
  const entity = form.get('entity');
  const op = form.get('op');
  if (!isEntityKey(entity)) return { error: 'That is not a table on this dashboard.', message: null };
  if (!isOp(op)) return { error: 'That is not something this screen can do.', message: null };

  const meta = ENTITIES[entity];
  const spec = OPS[op];
  const id = String(form.get('id') ?? '').trim();
  if (!id) return { error: 'No row was named.', message: null };

  // The only op with a body. An unchecked box means the payment is recorded and the client is not
  // written to — for one paid three weeks ago, or already thanked on the phone, a "we have received
  // your payment" email reads as if the firm has only just noticed.
  const body = op === 'paid' ? { notify: form.get('notify') !== null } : undefined;

  const res = await callAsUser<{ mail?: { queued: boolean; reason?: string } }>(
    `/app/${meta.api}/${id}${spec.suffix}`,
    { method: spec.method, ...(body === undefined ? {} : { body }) },
  );

  if (!res.ok) return { error: explain(res.status, res.error, meta, 'op'), message: null };

  revalidatePath(meta.href);
  revalidatePath('/overview');

  if (op === 'delete') {
    // Nothing to come back to. `revalidatePath` before the redirect, or the list still holds it.
    redirect(meta.href);
  }

  revalidatePath(`${meta.href}/${id}`);

  const mail = res.data?.mail;
  if (spec.sends && mail && !mail.queued) {
    return {
      error: null,
      message: `Recorded, but no email was sent: ${mail.reason ?? 'the send was declined'}. `
        + 'It is on the record as skipped, with the reason.',
    };
  }
  return { error: null, message: sentence(op) };
}

/** What just happened, in the past tense, for the line under the buttons. */
function sentence(op: string): string {
  switch (op) {
    case 'filed': return 'Recorded as filed. The reminders for it stop here.';
    case 'received': return 'Recorded as received. The chasing stops here.';
    case 'request': return 'The request is queued and goes out on the next send.';
    case 'paid': return 'Recorded as paid.';
    case 'opener': return 'The first email is queued and goes out on the next send.';
    default: return 'Done.';
  }
}

/**
 * Form fields to a JSON body, and the whole of the reason this is a function.
 *
 * An HTML form posts a string for every input it has, whether or not anybody touched it, so a body
 * built by copying the form is a body that sets `phone = ''` and `urgency = ''` on every save.
 * Empty means one of two different things and the field says which:
 *
 *   `clearable`  the backend accepts null here, so an emptied box is an instruction — send null.
 *                Without this, a follow-up date a partner deleted would silently come back.
 *   otherwise    the value is absent, so the key is dropped. `status: ''` would be a validation
 *                error on a field the person never went near.
 *
 * On an edit, an untouched field is sent with its unchanged value rather than diffed away. That is a
 * considered choice: diffing would need the original in a hidden field, and a hidden field is
 * something a browser can be talked into sending back stale — which would turn a save into a
 * silent revert of somebody else's edit.
 */
function collect(
  meta: EntityMeta, form: FormData, mode: 'create' | 'edit',
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of fieldsFor(meta, mode)) {
    const raw = form.get(field.name);
    // Not in the form at all — a screen that chose not to offer this field. Not the same as empty.
    if (raw === null) continue;
    const value = String(raw).trim();
    if (value === '') {
      if (field.clearable) body[field.name] = null;
      continue;
    }
    body[field.name] = value;
  }
  return body;
}

/**
 * The backend's message, helped where it needs it.
 *
 * Mostly repeated as it stands: it was written for a person, and rewording it here would be a
 * second place for the product's vocabulary to live. Four statuses get more than that.
 */
function explain(
  status: number, error: string, meta: EntityMeta,
  /** A failed save can be a duplicate reference; a failed operation cannot. */
  kind: 'save' | 'op',
): string {
  if (status === 401) {
    return 'Your session ended. Sign in again in another tab, then press the button once more — '
      + 'nothing you have typed here is lost.';
  }
  if (status === 403) return error;
  if (status === 404) return `That ${meta.singular} no longer exists.`;
  // Two different 409s. A delete refused because rows are attached to the row, and the backend's
  // message names both what is attached and the way out — repeated as it stands. A save refused by a
  // UNIQUE constraint, where Postgres's "conflicts with an existing row" is true and useless, so the
  // entity says which field it means.
  if (status === 409) return kind === 'save' && meta.unique ? `${error}. ${meta.unique}` : error;
  if (status === 422) return `${error}. Check the fields against what the firm already has.`;
  return error;
}
