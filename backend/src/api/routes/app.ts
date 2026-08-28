/**
 * The dashboard's API. Phase 5, first slice: sign in, and work the approval queue.
 *
 * Everything here answers to a session cookie and nothing else — see src/api/appAuth.ts for why
 * that is a separate scope rather than a mode of `/v1`. Two consequences worth stating because
 * they are the point:
 *
 *   * No route takes a tenant. It comes from the session row, so there is no parameter to tamper
 *     with and no handler that can forget to fence a query.
 *   * No route takes a user id either. `approved_by` is filled from the session, so a partner
 *     cannot record an approval in a colleague's name — which is the whole value of recording it.
 *
 * The queue itself is small on purpose. It lists messages in `status = 'draft'`, which since 0005
 * is exactly the set that a model wrote and no human has read: support replies stating a client's
 * tax position. The other nine chains never enter it, because a filing reminder is a fact the firm
 * already decided to send and putting it in front of a partner would train them to click approve
 * without reading — which is how an approval queue stops being a control.
 */
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTenant, type Tx } from '../../db/client.ts';
import {
  clients, complianceItems, documents, invoices, leads, messages, tenants, users,
} from '../../db/schema.ts';
import { approveMessage, rejectMessage } from '../../domain/approval.ts';
import { parseEntityRef } from '../../email/route.ts';
import { login } from '../../auth/login.ts';
import {
  COOKIE_NAME, parseCookie, revokeSession, validateSession,
} from '../../auth/sessions.ts';
import { LoginThrottle } from '../../auth/throttle.ts';
import { readCookie, userOf } from '../appAuth.ts';

const uuid = z.string().uuid();

/**
 * The queue's row shape. Deliberately not the whole message: `draft_input` is the validated facts
 * the prompt was built from and it is useful on the detail screen, not in a list of twelve.
 */
const QUEUE_COLUMNS = {
  id: messages.id,
  contact: messages.contact,
  subject: messages.subject,
  draftKind: messages.draftKind,
  draftStatus: messages.draftStatus,
  aiModel: messages.aiModel,
  promptVersion: messages.promptVersion,
  draftedAt: messages.draftedAt,
  createdAt: messages.createdAt,
} as const;

/**
 * Who the reply is going to, by name.
 *
 * `entity_ref` is a *prefixed reference* — 'client:<uuid>', 'document:<uuid>' — and not a client
 * code, so this is a lookup and not a string comparison. Worth stating because the first version
 * of this screen compared `entity_ref` to `clients.client_ref`, which matched nothing for any
 * message the product had ever produced: the reviewer got a bare email address where the client's
 * name belongs, and nothing failed to say so.
 *
 * A support reply inherits its thread's entity, so the ref is often a document request or an
 * invoice rather than the client. Those resolve through their own `client_id`, because "who am I
 * writing to" has the same answer either way. A lead has no client row at all and may not have
 * given a name yet, which is why the name is nullable here rather than filled with the address.
 *
 * Every read runs inside the caller's tenant transaction, so a tampered `entity_ref` naming
 * another firm's document resolves to nothing rather than to a name.
 */
async function counterparty(
  tx: Tx, ref: string | null,
): Promise<{ name: string | null; email: string | null } | null> {
  const parsed = parseEntityRef(ref);
  if (!parsed) return null;

  if (parsed.kind === 'lead') {
    const [lead] = await tx.select({ name: leads.name, email: leads.email })
      .from(leads).where(eq(leads.id, parsed.id)).limit(1);
    return lead ?? null;
  }

  let clientId: string | null = null;
  switch (parsed.kind) {
    case 'client':
      clientId = parsed.id;
      break;
    case 'document': {
      const [row] = await tx.select({ clientId: documents.clientId }).from(documents)
        .where(eq(documents.id, parsed.id)).limit(1);
      clientId = row?.clientId ?? null;
      break;
    }
    case 'invoice': {
      const [row] = await tx.select({ clientId: invoices.clientId }).from(invoices)
        .where(eq(invoices.id, parsed.id)).limit(1);
      clientId = row?.clientId ?? null;
      break;
    }
    case 'compliance': {
      const [row] = await tx.select({ clientId: complianceItems.clientId }).from(complianceItems)
        .where(eq(complianceItems.id, parsed.id)).limit(1);
      clientId = row?.clientId ?? null;
      break;
    }
  }
  if (!clientId) return null;

  const [client] = await tx.select({ name: clients.name, email: clients.email })
    .from(clients).where(eq(clients.id, clientId)).limit(1);
  return client ?? null;
}

export function registerAppRoutes(app: FastifyInstance, throttle: LoginThrottle): void {
  // ------------------------------------------------------------------ sign in
  /**
   * The one route in this scope that runs without a session, which is why the session hook is
   * attached to a *sibling* plugin scope rather than to `/app/*` as a whole: a hook with an
   * exception in it is a hook somebody will later add a second exception to.
   *
   * Returns the cookie *value*, and does not set the cookie. The web tier sets it, because the
   * flags that make it safe — Secure, HttpOnly, SameSite, Domain — depend on how the dashboard is
   * served and this process does not know that. See web/lib/session.ts.
   */
  app.post('/app/login', async (req, reply) => {
    const parsed = z.strictObject({
      email: z.string().trim().min(3).max(320),
      password: z.string().min(1).max(1024),
    }).safeParse(req.body ?? {});
    // One message for a malformed body, because "email is not an email" is still a failed login
    // and a form that distinguishes the two is an enumerator with better manners.
    if (!parsed.success) return reply.code(400).send({ error: 'email and password are required' });

    const result = await login(parsed.data.email, parsed.data.password, throttle, new Date(), {
      userAgent: req.headers['user-agent'] ?? null,
      // `trustProxy` is set on the server, so this is the client address and not the proxy's.
      ip: req.ip,
    });

    if (!result.ok) {
      if (result.reason === 'throttled') {
        return reply
          .code(429)
          .header('retry-after', Math.ceil(result.retryAfterMs / 1000))
          .send({ error: 'too many attempts; try again shortly' });
      }
      if (result.reason === 'suspended') {
        // Only reachable by someone who got the password right, so naming the real reason here
        // tells an attacker nothing and saves a support call.
        return reply.code(403).send({ error: 'this account has been suspended' });
      }
      return reply.code(401).send({ error: 'wrong email or password' });
    }

    req.log.info({ userId: result.user.userId, tenantId: result.user.tenantId }, 'signed in');
    return reply.code(200).send({
      cookie: { name: COOKIE_NAME, value: result.cookie, expiresAt: result.expiresAt },
      user: {
        id: result.user.userId,
        email: result.user.email,
        name: result.user.name,
        role: result.user.role,
      },
    });
  });

  /**
   * Logging out is not gated on the session still being valid.
   *
   * If it were, an expired cookie could not be cleaned up and the browser would keep sending a
   * dead token until it expired on its own. So this parses the cookie, revokes whatever it points
   * at if anything, and answers 204 either way — the honest answer to "log me out" when there was
   * nothing to log out of is "done".
   */
  app.post('/app/logout', async (req, reply) => {
    const parsed = parseCookie(readCookie(req.headers.cookie, COOKIE_NAME));
    if (parsed) {
      const now = new Date();
      await withTenant(parsed.tenantId, async (tx) => {
        const found = await validateSession(tx, parsed, now);
        if (found) await revokeSession(tx, found.sessionId, now);
      });
    }
    return reply.code(204).send();
  });
}

/**
 * Everything that needs a signed-in person. Registered by the caller inside a scope carrying the
 * session hook, the same way `/v1` gets its tenant hook — so a route added here cannot be
 * unauthenticated by omission.
 */
export function registerAppSessionRoutes(app: FastifyInstance): void {
  /**
   * Who am I. The dashboard's first call on every page load.
   *
   * Carries the firm's timezone, which is the only field here that is not already in the session
   * row. It costs one extra indexed read and it saves the dashboard from having a timezone of its
   * own: a filing deadline shown in the server's UTC, or in a `DISPLAY_TIMEZONE` env var that is
   * necessarily wrong for the second firm, is a date an accountant will act on. `tenants.timezone`
   * is what the scheduler already uses to decide what "today" means, so it is the same answer.
   */
  app.get('/app/session', async (req) => {
    const user = userOf(req);
    const [firm] = await withTenant(user.tenantId, (tx) => tx
      .select({ firmName: tenants.firmName, timezone: tenants.timezone })
      .from(tenants).limit(1));
    return {
      data: {
        id: user.userId,
        email: user.email,
        name: user.name,
        role: user.role,
        tenantId: user.tenantId,
        firmName: firm?.firmName ?? null,
        // UTC only if the row has vanished under us, which RLS makes impossible for a live
        // session — the fallback exists so a null cannot reach the formatter.
        timezone: firm?.timezone ?? 'UTC',
      },
    };
  });

  // ---------------------------------------------------------- approval queue
  /**
   * What is waiting for a human, oldest first — because the oldest is the client who has been
   * waiting longest for an answer, and a queue sorted newest-first quietly starves the tail.
   *
   * `status = 'draft'` alone. Not joined to the drafting pipeline's own status: a row whose model
   * call failed still holds the template body and still needs a decision, and filtering on
   * `draft_status = 'drafted'` would hide exactly the messages most in need of a human.
   */
  app.get('/app/approvals', async (req) => {
    const user = userOf(req);
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).safeParse(req.query ?? {});
    const limit = query.success ? query.data.limit : 50;

    return withTenant(user.tenantId, async (tx) => {
      const rows = await tx.select(QUEUE_COLUMNS).from(messages)
        .where(eq(messages.status, 'draft'))
        .orderBy(asc(messages.createdAt))
        .limit(limit);

      // A count, so the screen can say "50 of 118" rather than implying the queue is 50 long.
      const [{ total } = { total: 0 }] = await tx
        .select({ total: sql<number>`count(*)::int` }).from(messages)
        .where(eq(messages.status, 'draft'));

      return { data: rows, total, limit };
    });
  });

  /**
   * One draft, with the two things a reviewer needs and a list view cannot carry: the body being
   * proposed, and the conversation it is answering.
   *
   * The thread matters more than it looks. Approving a reply without the client's question in
   * front of you is not review, it is clicking — and the question is a different row, linked by
   * `thread_id`. A draft with no thread (a first contact) simply returns an empty one.
   */
  app.get('/app/approvals/:id', async (req, reply) => {
    const user = userOf(req);
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });

    const found = await withTenant(user.tenantId, async (tx) => {
      const [row] = await tx.select({
        ...QUEUE_COLUMNS,
        body: messages.body,
        status: messages.status,
        error: messages.error,
        threadId: messages.threadId,
        entityRef: messages.entityRef,
        draftInput: messages.draftInput,
      }).from(messages).where(eq(messages.id, params.data.id));
      if (!row) return null;

      // Named rather than shown as an address: the reviewer knows their clients by name.
      const client = await counterparty(tx, row.entityRef);

      const thread = row.threadId
        ? await tx.select({
          id: messages.id,
          direction: messages.direction,
          subject: messages.subject,
          body: messages.body,
          createdAt: messages.createdAt,
          sentAt: messages.sentAt,
        }).from(messages)
          .where(and(eq(messages.threadId, row.threadId), ne(messages.id, row.id)))
          .orderBy(desc(messages.createdAt))
          .limit(12)
        : [];

      return { ...row, client, thread };
    });

    if (!found) return reply.code(404).send({ error: 'not found' });
    return reply.send({ data: found });
  });

  /**
   * Approve, optionally with the reviewer's own wording.
   *
   * The transaction is `approveMessage` in src/domain/approval.ts, shared with the infrastructure
   * route, and it is what holds the two races: a drafting pass that comes back mid-approval cannot
   * overwrite the wording that was read, and two partners clicking at once produce one queued
   * message and one 409. All this handler adds is the identity — from the session, never from the
   * request body.
   */
  app.post('/app/approvals/:id/approve', async (req, reply) => {
    const user = userOf(req);
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({
      body: z.string().trim().min(1).max(50_000).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }

    const outcome = await withTenant(user.tenantId, (tx) => approveMessage(
      tx, params.data.id, new Date(), {
        ...(body.data.body === undefined ? {} : { body: body.data.body }),
        approver: { userId: user.userId, role: user.role },
      },
    ));

    if (!outcome.ok) return reply.code(outcome.code).send({ error: outcome.error });
    req.log.info(
      { messageId: outcome.id, userId: user.userId, edited: body.data.body !== undefined },
      'draft approved',
    );
    return reply.code(200).send({ data: { id: outcome.id, status: outcome.status } });
  });

  /**
   * Decline one. The row stays, with the reason in `error`, because a partner asked later why a
   * client never got an answer should be able to read the answer that was proposed and refused.
   */
  app.post('/app/approvals/:id/reject', async (req, reply) => {
    const user = userOf(req);
    const params = z.object({ id: uuid }).safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'id must be a uuid' });
    const body = z.strictObject({
      reason: z.string().trim().min(1).max(2_000).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid body', issues: body.error.issues });
    }

    const outcome = await withTenant(user.tenantId, (tx) => rejectMessage(
      tx, params.data.id, new Date(), {
        ...(body.data.reason === undefined ? {} : { reason: body.data.reason }),
        approver: { userId: user.userId, role: user.role },
      },
    ));

    if (!outcome.ok) return reply.code(outcome.code).send({ error: outcome.error });
    req.log.info({ messageId: outcome.id, userId: user.userId }, 'draft rejected');
    return reply.code(200).send({ data: { id: outcome.id, status: outcome.status } });
  });

  /**
   * The firm's own people, for the account menu and — once a partner can add staff — the user
   * list. Read-only in this slice; creating users is the provisioning route's job until the
   * invitation email exists.
   */
  app.get('/app/users', async (req, reply) => {
    const user = userOf(req);
    if (user.role !== 'partner') {
      return reply.code(403).send({ error: 'only a partner may list the firm\'s users' });
    }
    const rows = await withTenant(user.tenantId, (tx) => tx.select({
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      status: users.status,
      lastLoginAt: users.lastLoginAt,
      createdAt: users.createdAt,
    }).from(users).orderBy(asc(users.email)));
    return reply.send({ data: rows });
  });
}

/** Exported for the server to construct one per process. */
export const makeThrottle = (): LoginThrottle => new LoginThrottle();
