# web — the dashboard

Next.js (App Router), server-rendered, in front of the backend's `/app/*` scope. Phase 5's first
slice: **sign in, and work the approval queue.**

Four dependencies — `next`, `react`, `react-dom`, `typescript` — and nothing else. No UI kit, no
CSS framework, no auth library, no state manager. Everything here is MIT or BSD and nothing is
metered, which is the same constraint the backend runs under.

```
web/
  app/
    layout.tsx              html/body and the stylesheet. No session — the login page is under it too.
    page.tsx                → /approvals
    error.tsx               the error boundary. Catches "the backend is not answering".
    not-found.tsx           404, which is also what another firm's message id produces.
    actions.ts              signOut
    login/
      page.tsx              bounces anyone already signed in
      LoginForm.tsx         the one client component here: useActionState, for the error message
      actions.ts            signIn — calls the backend, sets the cookie, redirects
    (dashboard)/
      layout.tsx            requireSession() + the header. The route group *is* the auth boundary.
      approvals/
        page.tsx            the queue, oldest first
        actions.ts          approveDraft / rejectDraft
        [id]/
          page.tsx          one draft: the body, the client, the conversation
          ReviewForm.tsx    editable body + Approve, reason + Decline
  lib/
    api.ts                  transport. Knows nothing about cookies.
    session.ts              the cookie and every call made as a person. The only file that decides who.
    format.ts               dates in the firm's timezone, and the pipeline's words in English
    types.ts                the shapes /app/* returns
```

## The three decisions worth knowing

**This tier holds no API token.** It authenticates as a *person*, by forwarding the browser's
`ca_session` cookie to `/app/*`, and gets exactly one firm's data back. If it held
`INTERNAL_API_TOKEN` it could address any tenant, and one template-injection bug in a page would be
a cross-tenant read. See `backend/src/api/appAuth.ts` for the three scopes.

**Auth is a route group, not a middleware.** `app/(dashboard)/layout.tsx` calls `requireSession()`,
so a page added under `(dashboard)/` cannot be unauthenticated by omission — the same guarantee the
backend gets from registering routes inside a Fastify scope that carries the session hook. A
middleware was the obvious alternative and was rejected: on the edge runtime it can see that a
cookie *exists* but cannot check that the session is live, so it tends to decay into a
cookie-presence check that passes for a revoked session.

**The backend hands back a cookie value; this tier sets the cookie.** The flags that make it safe —
`HttpOnly`, `SameSite=Lax`, `Secure`, no `Domain` — depend on how the dashboard is served, which
the backend does not know. `lib/session.ts` is where they live and why each one is there.

## Running it

The backend must be up, migrated through `0008`, and hold at least one user.

```sh
cp .env.example .env.local        # BACKEND_URL, and that is all that is required
npm install
npm run dev                       # http://127.0.0.1:4000
```

Port 4000, so it does not collide with the backend on 3000.

Create the first login with the operator route — there is no sign-up, by design, and no password
reset yet (that needs outbound email from the platform's own address rather than a firm's):

```sh
curl -sX POST http://127.0.0.1:3000/internal/tenants/$TENANT_ID/users \
  -H "authorization: Bearer $INTERNAL_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"email":"partner@firm.example","password":"a passphrase of twelve or more","name":"A Partner"}'
```

The role defaults to `partner` on that route, because a firm whose only user cannot approve anything
cannot use the product.

## Production

```sh
npm run build && npm start
```

`output: 'standalone'` in `next.config.mjs` emits a self-contained server directory under
`.next/standalone`, which is what makes this deployable to the same small VPS as the backend without
shipping a 400MB `node_modules`.

Set `COOKIE_SECURE` only to override the default, which is on when `NODE_ENV=production`. Getting it
wrong is a *silent* failure rather than an error: a `Secure` cookie on plain http is accepted by the
browser and never sent back, so login appears to work and every page then bounces to the login form.

Serve it over TLS, and keep the backend on loopback. If a browser ever posts to the backend
directly, set `APP_ORIGINS` on the **backend** to the dashboard's origin — its CSRF check refuses an
unsafe request carrying an `Origin` it does not recognise, and server-side calls from here carry
none at all.

## What is not here yet

- Password reset and staff invitations (both need platform email).
- The rest of Phase 5's screens: clients, compliance calendar, invoices, the error log.
- A test suite. The pages are thin and the logic they call is tested in `backend/test`; that is a
  reason to write the first ones against the API rather than the DOM, not a reason to skip them.
