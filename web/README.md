# web — the dashboard

Next.js (App Router), server-rendered, in front of the backend's `/app/*` scope. Phase 5:
**sign in, work the approval queue, and keep the firm's seven records.**

Those seven are the seven tabs of the Google Sheet this product replaces. Five of them — clients, the
compliance calendar, document requests, invoices, leads — are editable here: list, search, filter,
create, edit, the transitions that move a row's state, and delete. Two are read-only, each for a
reason worth knowing: a client's question is one half of an email conversation rather than a row
anybody types, and the error log is `SELECT, INSERT` to the application role by database grant, so a
firm cannot edit or clear its own record of what failed.

Three runtime dependencies — `next`, `react`, `react-dom` — and nothing else; `typescript` and the
`@types/*` packages are dev-only. No UI kit, no CSS framework, no auth library, no state manager.
Everything here is MIT or BSD and nothing is metered, which is the same constraint the backend runs
under.

```
web/
  app/
    layout.tsx              html/body and the stylesheet. No session — the login page is under it too.
    page.tsx                → /overview
    error.tsx               the error boundary. Catches "the backend is not answering".
    not-found.tsx           404, which is also what another firm's message id produces.
    actions.ts              signOut
    login/
      page.tsx              bounces anyone already signed in
      LoginForm.tsx         the one client component here: useActionState, for the error message
      actions.ts            signIn — calls the backend, sets the cookie, redirects
    (dashboard)/
      layout.tsx            requireSession() + the sidebar. The route group *is* the auth boundary.
      overview/page.tsx     the numbers that mean "there is work here", and the seven records
      approvals/
        page.tsx            the queue, oldest first
        actions.ts          approveDraft / rejectDraft
        [id]/
          page.tsx          one draft: the body, the client, the conversation
          ReviewForm.tsx    editable body + Approve, reason + Decline
      clients/ compliance/ documents/ invoices/ leads/
        page.tsx            the list: toolbar, table, pager
        new/page.tsx        the create form
        [id]/page.tsx       the row: its facts, its work, its buttons, its edit form
      queries/page.tsx      client questions and the firm's answers. Read-only.
      errors/page.tsx       what has failed. Read-only by grant, not by choice.
      _components/          DataTable, Toolbar, Pager, StatusTag, Activity, EntityForm, RowActions
                            SideNav + navIcons — the sidebar, and the only reason for usePathname
      _data/
        actions.ts          saveRow / actOnRow — every write the five screens make
        formState.ts        the initial useActionState value. Separate because 'use server' forbids it.
        load.ts             list fetching, query strings, the 401 → /login bounce
  lib/
    api.ts                  transport. Knows nothing about cookies.
    session.ts              the cookie and every call made as a person. The only file that decides who.
    format.ts               dates in the firm's timezone, and the pipeline's words in English
    entities.ts             the five tables' fields, filters and operations, described once
    types.ts                the shapes /app/* returns
```

`_components` and `_data` are private folders: the leading underscore keeps them out of routing, so
neither is reachable as a URL.

## The look

`app/globals.css` is the whole of it — about 860 lines, no framework, no build step of its own. Two
things about it are worth knowing before editing it.

**Nothing below `:root` names a colour.** Ink, surfaces, lines, the accent and the three tones are
tokens, which is why the dark scheme is a thirty-line `prefers-color-scheme` block and not a second
stylesheet. It follows the operating system and is not switchable in the product: a toggle needs
somewhere to remember the answer, and the choice between a cookie read in the layout and client
JavaScript that flashes the wrong theme first is not worth making while the OS already knows.

Every text-on-background pair in both schemes clears 4.5:1 (3:1 for the large tile figures). That is
not a claim about taste — it is arithmetic, and `--ink-soft` is the token to be careful with, because
it is the colour of half the words on a list screen and it has to clear the ratio on the palest
surface it appears on, which is a hovered table row rather than white.

**The chrome is a sidebar, and it is one grid.** Nine sections across the top of a laptop either wrap
to two rows or scroll out of sight; down the left they are all visible at once and the work keeps the
full height of the window. Below 62rem the same markup unwraps into a header with the sections
scrolling sideways — CSS only, no second layout and no JavaScript to open a drawer.

`SideNav` is a client component for exactly one reason, `usePathname`, and it renders correctly with
JavaScript off: the hook is available while a client component renders on the server, so the
`aria-current="page"` marker is in the HTML that arrives. The CSS keys off that attribute rather than
off a class, so the highlight cannot drift out of step with what a screen reader announces.

There is also a `@media print` block, because a compliance list does end up on paper. It hides the
navigation, the filter bar and the buttons — but deliberately not `form`, since the "Details" section
of every detail page *is* an edit form, and hiding forms wholesale would print a client's page with
the client's details missing.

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

Port 4000, so it does not collide with the backend. Point `BACKEND_URL` at wherever the backend
actually listens — `.env.example` says 3000; this checkout runs it on 3399.

Create the first login with the operator route — there is no sign-up, by design, and no password
reset yet (that needs outbound email from the platform's own address rather than a firm's):

```sh
curl -sX POST http://127.0.0.1:3399/internal/tenants/$TENANT_ID/users \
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
- Sorting a list by a column, and bulk actions. Both were considered and left out: the orderings are
  the ones that make the tail of a list get read (soonest due, longest unanswered), and a screen that
  can be re-sorted is a screen somebody leaves sorted the wrong way. A checkbox column that emails
  forty clients at once is a different feature from a button that emails one, and needs the confirming
  step that goes with it.
- A test suite. The pages are thin and the logic they call is tested in `backend/test`; that is a
  reason to write the first ones against the API rather than the DOM, not a reason to skip them. Two
  bugs found by driving this by hand say the same thing: a `'use server'` module exporting a constant
  (every submit 500s, and nothing that only *renders* the page will notice), and a confirmation
  message unmounting with the button that produced it.
