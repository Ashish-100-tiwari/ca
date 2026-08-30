'use client';

/**
 * The buttons on a detail screen: mark it filed, ask the client for it, record the payment, delete.
 *
 * Which buttons appear is decided by the *page*, from the row's status, and passed in as `ops` —
 * not decided here from a rule this component would have to keep in step with the backend. A
 * document that has already been received has nothing to request, and the honest way to say so is to
 * leave the button out rather than to show one that answers 409.
 *
 * **One form per operation, all sharing one `useActionState`.** Separate forms because each request
 * must carry only its own fields — a single form with five submit buttons would post the "thank the
 * client" checkbox along with a delete. One state because there is one place on the screen to put
 * the answer, and two operations cannot be in flight at once.
 *
 * Three of the six operations put an email in front of a client. Those say so on the button itself
 * and again beside it, because the moment to learn that is before the click.
 *
 * **It renders even with nothing to do, and that is the point.** Most of these operations remove
 * their own button: a filing marked filed has nothing left to file. If this component disappeared at
 * that moment it would take its own answer with it — and the answer is sometimes more than "done",
 * because a send can be recorded and skipped, with a reason a partner needs. So `idle` is what to say
 * when there are no buttons, said *here*, where the message can sit above it.
 */
import { useActionState } from 'react';
import { OPS, type EntityKey, type Op } from '@/lib/entities';
import { actOnRow } from '../_data/actions';
import { NO_STATE } from '../_data/formState';

export default function RowActions({
  entity, id, ops, isPartner, idle,
}: {
  entity: EntityKey;
  id: string;
  ops: readonly Op[];
  /** Delete is a partner's only. Enforced in the backend; reflected here so the button is honest. */
  isPartner: boolean;
  /** Why there is nothing to press. Shown whether or not an operation has just run. */
  idle?: string;
}) {
  const [state, act, busy] = useActionState(actOnRow, NO_STATE);
  const visible = ops.filter((op) => !OPS[op].partnerOnly || isPartner);

  return (
    <>
      {state.error && <p className="error" role="alert">{state.error}</p>}
      {state.message && <p className="saved" role="status">{state.message}</p>}

      {visible.length === 0 && idle && <p className="sub">{idle}</p>}

      {visible.map((op) => {
        const spec = OPS[op];
        return (
          <form action={act} key={op} className={op === 'delete' ? 'op danger' : 'op'}>
            <input type="hidden" name="entity" value={entity} />
            <input type="hidden" name="id" value={id} />
            <input type="hidden" name="op" value={op} />

            {op === 'paid' && (
              <label className="check">
                <input type="checkbox" name="notify" defaultChecked />
                {' '}Thank the client by email
              </label>
            )}

            {op === 'delete' && (
              // A checkbox rather than a confirm dialog. `required` makes the browser refuse the
              // submit until it is ticked, which needs no JavaScript to work and — unlike a dialog
              // — is still there to read while deciding.
              <label className="check">
                <input type="checkbox" name="sure" required />
                {' '}Yes, destroy this record permanently
              </label>
            )}

            <div className="actions">
              <button
                type="submit"
                className={op === 'delete' ? 'danger' : 'primary'}
                disabled={busy}
              >
                {spec.label}
                {spec.sends ? ' (sends an email)' : ''}
              </button>
              <span className="hint">{spec.note}</span>
            </div>
          </form>
        );
      })}
    </>
  );
}
