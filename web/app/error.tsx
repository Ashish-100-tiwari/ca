'use client';

/**
 * The error boundary. Catches the one thing `apiFetch` throws — an unreachable backend — and
 * anything unforeseen.
 *
 * `error.message` is safe to show only because of a Next.js guarantee that is worth stating: in a
 * production build, an error thrown on the server is replaced by a generic message and a digest
 * before it reaches the browser. So this renders a real sentence in development and "an unexpected
 * error occurred" in production, without this file having to decide which. Nothing here logs the
 * error to a third party, and nothing here shows a stack.
 *
 * `reset()` re-renders the segment rather than reloading the page, which for a backend that has
 * just been restarted is usually all that is needed.
 */
export default function Error({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <main className="login">
      <h1>Something went wrong</h1>
      <p className="error" role="alert">{error.message || 'An unexpected error occurred.'}</p>
      <p className="sub">
        If this keeps happening, the backend may be down. Nothing has been sent to any client.
      </p>
      <button type="button" className="primary" onClick={reset}>Try again</button>
    </main>
  );
}
