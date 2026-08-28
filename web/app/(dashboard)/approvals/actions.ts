'use server';

/**
 * Approve and decline. Thin on purpose.
 *
 * Neither action decides anything. The identity comes from the session cookie the backend reads,
 * the partner-only rule is in backend/src/domain/approval.ts, and the races — a drafting pass
 * returning mid-approval, two partners clicking at once — are held by the transaction there. What
 * is left here is turning a status code into either a redirect or a sentence.
 *
 * In particular there is no `userId` in either payload, and there must never be. A form field
 * naming the approver would be a field a partner could edit to record someone else's sign-off,
 * which is the one thing an approval record has to be proof against.
 */
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { callAsUser } from '@/lib/session';
import type { Decision } from '@/lib/types';

export type ReviewState = { error: string | null };

export async function approveDraft(_prev: ReviewState, form: FormData): Promise<ReviewState> {
  const id = String(form.get('id') ?? '');
  const edited = String(form.get('body') ?? '');
  const original = String(form.get('original') ?? '');

  // Only send a body when the reviewer actually changed it. Sending the unchanged text would be
  // harmless but would make `edited: true` in the backend's log a lie, and that log line is how we
  // will eventually answer "how often does the model's wording survive review?" — the question the
  // whole drafting feature stands or falls on.
  const changed = edited.trim() !== original.trim();
  if (changed && edited.trim() === '') {
    return { error: 'A reply cannot be empty. Decline it instead if it should not go out.' };
  }

  const res = await callAsUser<Decision>(`/app/approvals/${id}/approve`, {
    method: 'POST',
    ...(changed ? { body: { body: edited.trim() } } : {}),
  });

  if (!res.ok) return { error: explain(res.status, res.error) };

  // The queue is one row shorter now. Without this, going back would show the row still waiting —
  // and a reviewer who approves the same draft twice gets a 409 for what looks like a first click.
  revalidatePath('/approvals');
  redirect('/approvals');
}

export async function rejectDraft(_prev: ReviewState, form: FormData): Promise<ReviewState> {
  const id = String(form.get('id') ?? '');
  const reason = String(form.get('reason') ?? '').trim();

  const res = await callAsUser<Decision>(`/app/approvals/${id}/reject`, {
    method: 'POST',
    ...(reason ? { body: { reason } } : {}),
  });

  if (!res.ok) return { error: explain(res.status, res.error) };

  revalidatePath('/approvals');
  redirect('/approvals');
}

/**
 * The backend's messages are written for a person and are mostly used as they are. Two get help:
 *
 *   401 — the session ended between rendering the page and clicking the button. A redirect would
 *         lose the edited body, so the reviewer is told to sign in again in another tab instead.
 *         Silently discarding twenty minutes of careful rewording is the worst outcome here.
 *   409 — someone else got there first, or the sender already picked it up. "Already decided" is
 *         the useful summary; the backend's exact wording says which.
 */
function explain(status: number, error: string): string {
  if (status === 401) {
    return 'Your session ended. Sign in again in another tab, then press the button once more — '
      + 'nothing you have typed here is lost.';
  }
  if (status === 403) return error;
  if (status === 404) return 'This draft no longer exists.';
  if (status === 409) return `Already decided: ${error}.`;
  return error;
}
