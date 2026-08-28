'use client';

/**
 * The only client component on the login page, and the only reason it is one: `useActionState`,
 * so a wrong password re-renders the form with a message instead of navigating to an error page.
 *
 * The form still works with JavaScript disabled — a Server Action posts natively — which is why
 * the action is passed to `<form action=...>` rather than wired to an onClick handler. The pending
 * state is the part that needs the client.
 *
 * `email` is echoed back from the action so a typo'd password does not also cost the address. The
 * password never is: putting it back in the DOM writes it into the browser's form history and the
 * React payload for nothing.
 */
import { useActionState } from 'react';
import { signIn, type LoginState } from './actions';

const INITIAL: LoginState = { error: null, email: '' };

export default function LoginForm() {
  const [state, action, pending] = useActionState(signIn, INITIAL);

  return (
    <form action={action}>
      {/* role="alert" so a screen reader announces the failure; without it the message appears
          silently and the user is left wondering whether the button did anything. */}
      {state.error && <p className="error" role="alert">{state.error}</p>}

      <div className="field">
        <label htmlFor="email">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="username"
          defaultValue={state.email}
          required
          autoFocus
        />
      </div>

      <div className="field">
        <label htmlFor="password">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
      </div>

      <button type="submit" className="primary" disabled={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}
