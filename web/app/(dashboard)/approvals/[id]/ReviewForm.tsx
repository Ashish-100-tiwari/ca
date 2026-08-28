'use client';

/**
 * The decision. An editable body with Approve, and a reason with Decline.
 *
 * Only rendered for a partner — the page shows a read-only body to anyone else, rather than a
 * disabled form. A form you can fill in and not submit is a worse explanation than a sentence
 * saying whose decision it is.
 *
 * **Two forms, not one.** Approving carries the body and declining carries a reason; a single form
 * with two submit buttons would post both fields to whichever action ran, so a reason typed and
 * then reconsidered would travel along with an approval. Separate forms make each request carry
 * only what it means.
 *
 * The textarea is the point of the whole screen. A queue that only offers yes or no trains people
 * to say yes — the model gets the shape of a reply right and a number or a caveat wrong, and the
 * useful action is almost always "this, but with the last sentence fixed". `defaultValue`, not
 * `value`: this is an uncontrolled input, so React never re-renders over what someone is typing.
 *
 * `original` rides along as a hidden field so the action can tell an edit from an untouched body
 * without a second fetch. It is not trusted for anything — worst case a tampered value makes the
 * backend's `edited` log flag wrong, and the body that gets sent is the one in the textarea either
 * way.
 */
import { useActionState } from 'react';
import { approveDraft, rejectDraft, type ReviewState } from '../actions';

const INITIAL: ReviewState = { error: null };

export default function ReviewForm({ id, body }: { id: string; body: string }) {
  const [approveState, approve, approving] = useActionState(approveDraft, INITIAL);
  const [rejectState, reject, rejecting] = useActionState(rejectDraft, INITIAL);
  const busy = approving || rejecting;
  const error = approveState.error ?? rejectState.error;

  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}

      <form action={approve}>
        <input type="hidden" name="id" value={id} />
        <input type="hidden" name="original" value={body} />
        <div className="field">
          <label htmlFor="body">
            Reply to send{' '}
            <span className="hint">— edit it freely; what is here is what goes out</span>
          </label>
          <textarea id="body" name="body" rows={14} defaultValue={body} spellCheck />
        </div>
        <div className="actions">
          <button type="submit" className="primary" disabled={busy}>
            {approving ? 'Approving…' : 'Approve and send'}
          </button>
          <span className="hint">
            Queues it for the next send. It does not go out from this click.
          </span>
        </div>
      </form>

      <form action={reject} style={{ marginTop: '2rem' }}>
        <input type="hidden" name="id" value={id} />
        <div className="field">
          <label htmlFor="reason">
            Or decline it{' '}
            <span className="hint">— optional reason, kept on the record</span>
          </label>
          <input
            id="reason"
            name="reason"
            type="text"
            maxLength={2000}
            placeholder="e.g. needs the revised figures from the client first"
          />
        </div>
        <div className="actions">
          <button type="submit" disabled={busy}>
            {rejecting ? 'Declining…' : 'Decline'}
          </button>
          <span className="hint">Nothing is sent, and the reason stays on the record.</span>
        </div>
      </form>
    </>
  );
}
