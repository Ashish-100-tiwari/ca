'use client';

/**
 * One form for all five tables, drawn from the field list in lib/entities.ts.
 *
 * A client component for exactly one reason: `useActionState`, which is what lets a rejected save
 * come back as a sentence above the form with everything typed still in the boxes. The alternative —
 * a plain server-action form — loses the fields on a redirect, and losing four careful minutes of
 * data entry to a mistyped email address is how people go back to the spreadsheet.
 *
 * Every input is uncontrolled (`defaultValue`, never `value`). React then never re-renders over what
 * somebody is halfway through typing, and the browser keeps its own state across a failed submit.
 * The consequence worth knowing is that this form has no idea whether a field was touched — which
 * is why `collect()` in the save action decides what an empty box means from the field's declaration
 * rather than from a diff.
 *
 * The `required` attributes here are a courtesy: they let the browser refuse an empty submit without
 * a round trip. They are not the validation. Every rule that matters is a zod schema in
 * backend/src/api/routes/appTables.ts and a constraint under it, and this form would be trivial to
 * bypass — which is fine, because nothing is trusting it.
 */
import { useActionState } from 'react';
import Link from 'next/link';
import { ENTITIES, fieldsFor, type EntityKey, type Field } from '@/lib/entities';
import type { ClientOption } from '@/lib/types';
import { saveRow } from '../_data/actions';
import { NO_STATE } from '../_data/formState';

export default function EntityForm({
  entity, mode, id, defaults, clients, cancelHref, submitLabel,
}: {
  entity: EntityKey;
  mode: 'create' | 'edit';
  /** Absent on create. Its presence is what makes the action PATCH instead of POST. */
  id?: string;
  defaults?: Record<string, string>;
  /** The firm's clients, for the one field that is a choice between rows. */
  clients?: readonly ClientOption[];
  cancelHref: string;
  submitLabel?: string;
}) {
  const [state, save, saving] = useActionState(saveRow, NO_STATE);
  const meta = ENTITIES[entity];
  const fields = fieldsFor(meta, mode);

  return (
    <form action={save}>
      {/* The entity is a form field because one action serves five tables. It is checked against a
          whitelist server-side before it reaches a URL — see actions.ts. */}
      <input type="hidden" name="entity" value={entity} />
      {id && <input type="hidden" name="id" value={id} />}

      {state.error && <p className="error" role="alert">{state.error}</p>}
      {state.message && <p className="saved" role="status">{state.message}</p>}

      {fields.map((field) => (
        <div className="field" key={field.name}>
          <label htmlFor={field.name}>
            {field.label}
            {field.required && <span className="req" aria-hidden="true"> *</span>}
            {field.hint && <span className="hint"> — {field.hint}</span>}
          </label>
          <Control field={field} value={defaults?.[field.name] ?? ''} clients={clients} />
        </div>
      ))}

      <div className="actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? 'Saving…' : submitLabel ?? (mode === 'create' ? `Add ${meta.singular}` : 'Save changes')}
        </button>
        <Link href={cancelHref} className="button-link">Cancel</Link>
        {mode === 'create' && (
          <span className="hint">Nothing is sent to anybody by saving this.</span>
        )}
      </div>
    </form>
  );
}

function Control({
  field, value, clients,
}: {
  field: Field;
  value: string;
  // Explicitly `| undefined` rather than `clients?:`. `exactOptionalPropertyTypes` distinguishes an
  // absent prop from one passed as undefined, and this one is always passed — the caller has no idea
  // whether the field it is rendering is the client select.
  clients: readonly ClientOption[] | undefined;
}) {
  const common = {
    id: field.name,
    name: field.name,
    defaultValue: value,
    required: field.required ?? false,
  };

  if (field.kind === 'client') {
    // A select and not a typed id. `(tenant_id, client_id)` is a composite foreign key, so a
    // mistyped uuid is a 422 rather than a lost row — but there is no reason to make anybody read
    // that when the list is right here. An inactive client is still offered: a client the firm has
    // closed can still have a return to file for the year they were open.
    return (
      <select {...common}>
        <option value="">Choose a client…</option>
        {(clients ?? []).map((client) => (
          <option key={client.id} value={client.id}>
            {client.name} · {client.clientRef}
            {client.status === 'active' ? '' : ' (inactive)'}
          </option>
        ))}
      </select>
    );
  }

  if (field.kind === 'select') {
    return (
      <select {...common}>
        {/* An empty option only where empty is a legal answer. On a required select it would be a
            first option that cannot be submitted. */}
        {!field.required && <option value="">{field.clearable ? '(none)' : '(unchanged)'}</option>}
        {(field.options ?? []).map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    );
  }

  if (field.kind === 'textarea') {
    return (
      <textarea
        {...common}
        rows={field.name === 'notes' ? 4 : 3}
        maxLength={field.maxLength}
        spellCheck
      />
    );
  }

  if (field.kind === 'money') {
    // `type="text"` with a decimal keypad, not `type="number"`. A number input on a currency amount
    // brings a spinner that can scroll an invoice from 12,500 to 12,499 with a stray trackpad
    // gesture, and browsers localise its value in ways a numeric(14,2) column does not accept.
    return (
      <input
        {...common}
        type="text"
        inputMode="decimal"
        pattern="\d{1,12}(\.\d{1,2})?"
        placeholder={field.placeholder}
        autoComplete="off"
      />
    );
  }

  if (field.kind === 'number') {
    return (
      <input
        {...common}
        type="number"
        min={field.min}
        max={field.max}
        step={1}
        placeholder={field.placeholder}
      />
    );
  }

  return (
    <input
      {...common}
      type={field.kind === 'date' ? 'date' : field.kind === 'email' ? 'email' : field.kind === 'tel' ? 'tel' : 'text'}
      maxLength={field.maxLength}
      placeholder={field.placeholder}
      autoComplete="off"
    />
  );
}
