/**
 * The dashboard's scope, over the real HTTP stack and a real database. Phase 5.
 *
 * Almost everything worth proving about this slice is a *database* behaviour, which is why so
 * little of it is unit-testable: `validateSession` is one SQL predicate, the approval race is a
 * conditional UPDATE, and the tenancy boundary is RLS. A fake would test the fake.
 *
 * The tests that matter most, in order:
 *
 *   * a cookie whose tenant half has been edited resolves to nothing. That is the claim the whole
 *     design rests on — see the comment at the top of src/auth/sessions.ts — and if it ever fails,
 *     the session table has become a cross-tenant index.
 *   * a suspended user stops working on their *next request*, not when their token expires. That is
 *     the property a JWT cannot have and the reason for a database read per request.
 *   * two partners approving at once produce one queued message and one 409.
 *
 * Every user here gets a password of at least MIN_LENGTH code points, because `hashPassword`
 * refuses shorter ones — the same rule the login form is subject to.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { closePools, withTenant, type Tx } from '../../src/db/client.ts';
import { clients, documents, messages, sessions, users } from '../../src/db/schema.ts';
import { buildServer } from '../../src/api/server.ts';
import { loadApiConfig } from '../../src/config.ts';
import { COOKIE_NAME, hashToken } from '../../src/auth/sessions.ts';
import { createTestTenant, dbSkip, dropTestTenant, testMasterKey } from './helpers.ts';

const PARTNER_PASSWORD = 'a partner passphrase';
const STAFF_PASSWORD = 'a senior passphrase';

describe('the dashboard scope', { skip: dbSkip }, () => {
  let app: FastifyInstance;
  let token = '';
  let tenantA = '';
  let tenantB = '';

  let partnerEmail = '';
  let staffEmail = '';
  let partnerId = '';
  let otherFirmEmail = '';

  let partnerCookie = '';
  let staffCookie = '';
  let otherFirmCookie = '';

  let clientId = '';

  // ------------------------------------------------------------------ helpers

  const login = (email: string, password: string): Promise<LightMyRequestResponse> => app.inject({
    method: 'POST', url: '/app/login', payload: { email, password },
  });

  /** Sign in and return the cookie value, failing loudly if the login did not work. */
  const cookieFor = async (email: string, password: string): Promise<string> => {
    const res = await login(email, password);
    assert.equal(res.statusCode, 200, `login for ${email}: ${res.body}`);
    const value = res.json().cookie.value as string;
    assert.ok(value, 'login returned no cookie value');
    return value;
  };

  const asUser = (
    cookie: string, url: string, method: 'GET' | 'POST' = 'GET', payload?: unknown,
  ): Promise<LightMyRequestResponse> => app.inject({
    method,
    url,
    headers: { cookie: `${COOKIE_NAME}=${cookie}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

  /** Create a login through the operator route, which is the only way a first user exists. */
  const createUser = async (
    tenantId: string, email: string, password: string, role: 'partner' | 'staff',
  ): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: `/internal/tenants/${tenantId}/users`,
      headers: { authorization: `Bearer ${token}` },
      payload: { email, password, role, name: role === 'partner' ? 'A Partner' : 'A Senior' },
    });
    assert.equal(res.statusCode, 201, `create ${role}: ${res.body}`);
    return res.json().data.id as string;
  };

  /**
   * A message in the queue: `status = 'draft'`, which is what the queue is defined as.
   *
   * `drafted_at` is set only alongside `draft_status = 'drafted'`, because 0005's
   * `messages_drafted_pair` is a biconditional and not an implication — a 'failed' row with a
   * drafted_at is refused, and so is a 'drafted' row without one. Building the fixture the way the
   * constraint demands is the reason this file found the reject bug: the unit tests have no CHECK.
   */
  const newDraft = async (
    tenantId: string,
    over: {
      subject?: string; body?: string; createdAt?: Date; threadId?: string;
      draftStatus?: string; entityRef?: string;
    } = {},
  ): Promise<string> => withTenant(tenantId, async (tx: Tx) => {
    const draftStatus = over.draftStatus ?? 'drafted';
    const [row] = await tx.insert(messages).values({
      tenantId,
      direction: 'outbound',
      contact: 'ops@client.test.invalid',
      subject: over.subject ?? 'Re: your GST query',
      body: over.body ?? 'The template wording, before a model touched it.',
      status: 'draft',
      draftStatus,
      draftKind: 'support_reply',
      promptVersion: 'v1',
      ...(draftStatus === 'drafted'
        ? { draftedAt: new Date(), aiModel: 'test-model' }
        : {}),
      ...(over.createdAt === undefined ? {} : { createdAt: over.createdAt }),
      ...(over.threadId === undefined ? {} : { threadId: over.threadId }),
      ...(over.entityRef === undefined ? {} : { entityRef: over.entityRef }),
    }).returning({ id: messages.id });
    return row!.id;
  });

  const messageRow = (tenantId: string, id: string) => withTenant(tenantId, async (tx: Tx) => {
    const [row] = await tx.select().from(messages).where(eq(messages.id, id));
    return row;
  });

  before(async () => {
    const config = loadApiConfig();
    token = config.INTERNAL_API_TOKEN;
    app = buildServer(config, testMasterKey);
    await app.ready();

    tenantA = await createTestTenant('app-session-a');
    tenantB = await createTestTenant('app-session-b');

    // Unique addresses per run: `users_email_key` is unique across the whole product, so a fixed
    // address would collide with a previous run's leftovers rather than with a bug.
    const suffix = randomUUID().slice(0, 8);
    partnerEmail = `partner-${suffix}@firm.test.invalid`;
    staffEmail = `senior-${suffix}@firm.test.invalid`;
    otherFirmEmail = `partner-${suffix}@other.test.invalid`;

    partnerId = await createUser(tenantA, partnerEmail, PARTNER_PASSWORD, 'partner');
    await createUser(tenantA, staffEmail, STAFF_PASSWORD, 'staff');
    await createUser(tenantB, otherFirmEmail, PARTNER_PASSWORD, 'partner');

    partnerCookie = await cookieFor(partnerEmail, PARTNER_PASSWORD);
    staffCookie = await cookieFor(staffEmail, STAFF_PASSWORD);
    otherFirmCookie = await cookieFor(otherFirmEmail, PARTNER_PASSWORD);

    clientId = await withTenant(tenantA, async (tx: Tx) => {
      const [row] = await tx.insert(clients).values({
        tenantId: tenantA, clientRef: 'CL-APP', name: 'Sharma Traders',
        email: 'ops@client.test.invalid',
      }).returning({ id: clients.id });
      return row!.id;
    });
  });

  after(async () => {
    await app.close();
    // ON DELETE CASCADE takes the users and sessions with the tenant, which is what makes
    // teardown one statement — and is worth knowing: deleting a firm ends its logins.
    if (tenantA) await dropTestTenant(tenantA);
    if (tenantB) await dropTestTenant(tenantB);
    await closePools();
  });

  // ----------------------------------------------------------------- creation

  describe('creating a login', () => {
    it('refuses a duplicate address, product-wide and not just per firm', async () => {
      // The functional unique index in 0007. It is why the login form needs no firm selector, and
      // the price of that is exactly this: one address, one account, anywhere in the product.
      const res = await app.inject({
        method: 'POST',
        url: `/internal/tenants/${tenantB}/users`,
        headers: { authorization: `Bearer ${token}` },
        payload: { email: partnerEmail.toUpperCase(), password: PARTNER_PASSWORD },
      });
      assert.equal(res.statusCode, 409, res.body);
    });

    it('refuses a password below the minimum, as a 400 and not a 500', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/internal/tenants/${tenantA}/users`,
        headers: { authorization: `Bearer ${token}` },
        payload: { email: `short-${randomUUID().slice(0, 6)}@firm.test.invalid`, password: 'short' },
      });
      assert.equal(res.statusCode, 400, res.body);
    });

    it('refuses a tenant that does not exist, rather than creating an orphan login', async () => {
      // The insert runs under withTenant even though the caller holds the admin token, so RLS is
      // what refuses this — not a check in the handler that could be forgotten.
      const res = await app.inject({
        method: 'POST',
        url: `/internal/tenants/${randomUUID()}/users`,
        headers: { authorization: `Bearer ${token}` },
        payload: { email: `ghost-${randomUUID().slice(0, 6)}@firm.test.invalid`, password: PARTNER_PASSWORD },
      });
      assert.notEqual(res.statusCode, 201, res.body);
      assert.ok(res.statusCode >= 400 && res.statusCode < 500, `expected a 4xx, got ${res.statusCode}`);
    });

    it('never echoes the password or its hash back', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/internal/tenants/${tenantA}/users`,
        headers: { authorization: `Bearer ${token}` },
        payload: {
          email: `echo-${randomUUID().slice(0, 6)}@firm.test.invalid`,
          password: PARTNER_PASSWORD,
        },
      });
      assert.equal(res.statusCode, 201, res.body);
      assert.ok(!res.body.includes(PARTNER_PASSWORD));
      assert.ok(!res.body.includes('scrypt$'));
    });
  });

  // -------------------------------------------------------------------- login

  describe('signing in', () => {
    it('returns a cookie value and records a session row', async () => {
      const res = await login(partnerEmail, PARTNER_PASSWORD);
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.cookie.name, COOKIE_NAME);
      assert.equal(body.user.email, partnerEmail);
      assert.equal(body.user.role, 'partner');
      assert.ok(new Date(body.cookie.expiresAt).getTime() > Date.now());

      // The cookie is `<tenant>.<token>`, and the row holds the token's *hash* and never the
      // token: a stolen database dump must not be a stack of live logins.
      const [tenantHalf, tokenHalf] = String(body.cookie.value).split('.');
      assert.equal(tenantHalf, tenantA);
      const row = await withTenant(tenantA, async (tx: Tx) => {
        const [found] = await tx.select().from(sessions)
          .where(eq(sessions.tokenHash, hashToken(tokenHalf!)));
        return found;
      });
      assert.ok(row, 'no session row for the token that was just issued');
      assert.equal(row.userId, partnerId);
      assert.equal(row.revokedAt, null);
      assert.ok(!JSON.stringify(row).includes(tokenHalf!), 'the plaintext token was stored');
    });

    it('stamps last_login_at', async () => {
      await cookieFor(partnerEmail, PARTNER_PASSWORD);
      const row = await withTenant(tenantA, async (tx: Tx) => {
        const [found] = await tx.select().from(users).where(eq(users.id, partnerId));
        return found;
      });
      assert.ok(row?.lastLoginAt, 'last_login_at was not set');
    });

    it('answers the same way to a wrong password and an unknown address', async () => {
      const wrong = await login(partnerEmail, 'definitely not it at all');
      const unknown = await login(`nobody-${randomUUID().slice(0, 8)}@firm.test.invalid`, PARTNER_PASSWORD);

      assert.equal(wrong.statusCode, 401, wrong.body);
      assert.equal(unknown.statusCode, 401, unknown.body);
      // Byte-identical, because a form that distinguishes them is an account enumerator.
      assert.equal(wrong.body, unknown.body);
    });

    it('is indifferent to the case of the address', async () => {
      const res = await login(partnerEmail.toUpperCase(), PARTNER_PASSWORD);
      assert.equal(res.statusCode, 200, res.body);
    });

    it('refuses an empty body as a 400 without touching the database', async () => {
      const res = await app.inject({ method: 'POST', url: '/app/login', payload: {} });
      assert.equal(res.statusCode, 400, res.body);
    });

    it('tells a suspended user the real reason, but only after the password verifies', async () => {
      const email = `suspended-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      const id = await createUser(tenantA, email, PARTNER_PASSWORD, 'partner');
      await withTenant(tenantA, (tx: Tx) => tx.update(users)
        .set({ status: 'suspended' }).where(eq(users.id, id)));

      const right = await login(email, PARTNER_PASSWORD);
      assert.equal(right.statusCode, 403, right.body);

      // The same account with the wrong password is a plain 401: "suspended" must not be a way to
      // confirm that an address exists here.
      const wrong = await login(email, 'not the right passphrase');
      assert.equal(wrong.statusCode, 401, wrong.body);
    });

    it('throttles repeated failures against one address', async () => {
      // A server of its own, because buildServer mints one LoginThrottle per instance and the
      // shared one carries whatever the tests above spent. Same database, fresh counters.
      const throttled = buildServer(loadApiConfig(), testMasterKey);
      await throttled.ready();
      try {
        const email = `throttle-${randomUUID().slice(0, 8)}@firm.test.invalid`;
        await createUser(tenantA, email, PARTNER_PASSWORD, 'staff');

        let last: LightMyRequestResponse | null = null;
        for (let i = 0; i < 11; i++) {
          last = await throttled.inject({
            method: 'POST', url: '/app/login', payload: { email, password: `wrong ${i} attempt` },
          });
        }
        assert.equal(last?.statusCode, 429, last?.body);
        assert.ok(Number(last?.headers['retry-after']) > 0, 'no usable Retry-After');

        // And the throttle is checked before the password is, so the right one is refused too —
        // being locked out has to mean locked out.
        const evenRight = await throttled.inject({
          method: 'POST', url: '/app/login', payload: { email, password: PARTNER_PASSWORD },
        });
        assert.equal(evenRight.statusCode, 429, evenRight.body);
      } finally {
        await throttled.close();
      }
    });
  });

  // ------------------------------------------------------------------ session

  describe('the session', () => {
    it('identifies the signed-in person, with the firm\'s own timezone', async () => {
      const res = await asUser(partnerCookie, '/app/session');
      assert.equal(res.statusCode, 200, res.body);
      const data = res.json().data;
      assert.equal(data.id, partnerId);
      assert.equal(data.tenantId, tenantA);
      assert.equal(data.role, 'partner');
      // Not UTC and not the server's: the dashboard renders deadlines in it.
      assert.equal(data.timezone, 'Asia/Kolkata');
      assert.ok(data.firmName);
    });

    it('refuses a request with no cookie, a junk cookie, or an unknown token', async () => {
      const none = await app.inject({ method: 'GET', url: '/app/session' });
      assert.equal(none.statusCode, 401, none.body);

      for (const value of ['', 'rubbish', 'not-a-uuid.token', `${randomUUID()}.${randomUUID()}`]) {
        const res = await asUser(value, '/app/session');
        assert.equal(res.statusCode, 401, `cookie ${JSON.stringify(value)}: ${res.body}`);
      }
    });

    it('resolves nothing when the tenant half of the cookie is edited', async () => {
      // **The load-bearing test of the whole design.** The tenant in the cookie is a routing hint,
      // not a claim: the lookup runs inside a transaction fenced to whatever tenant it names, so a
      // real token pointed at the wrong firm matches no visible row. If this ever returns 200, the
      // sessions table has quietly become a cross-tenant index.
      const tokenHalf = partnerCookie.slice(partnerCookie.indexOf('.') + 1);
      const forged = await asUser(`${tenantB}.${tokenHalf}`, '/app/session');
      assert.equal(forged.statusCode, 401, forged.body);

      const nonexistent = await asUser(`${randomUUID()}.${tokenHalf}`, '/app/session');
      assert.equal(nonexistent.statusCode, 401, nonexistent.body);

      // And the real cookie still works afterwards — the forgery attempt did not revoke anything.
      const honest = await asUser(partnerCookie, '/app/session');
      assert.equal(honest.statusCode, 200, honest.body);
    });

    it('ends immediately when the user is suspended, not when the token expires', async () => {
      // The property a signed token cannot have, and the reason for a database read per request.
      const email = `mid-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      const id = await createUser(tenantA, email, STAFF_PASSWORD, 'staff');
      const cookie = await cookieFor(email, STAFF_PASSWORD);
      assert.equal((await asUser(cookie, '/app/session')).statusCode, 200);

      await withTenant(tenantA, (tx: Tx) => tx.update(users)
        .set({ status: 'suspended' }).where(eq(users.id, id)));

      const after = await asUser(cookie, '/app/session');
      assert.equal(after.statusCode, 401, after.body);
    });

    it('does not write last_seen_at on every request', async () => {
      // A dashboard that polls would otherwise turn a read into a write per request, and one row
      // per signed-in person is the hottest row there is. TOUCH_INTERVAL_MS is the staleness the
      // write is conditional on, so two requests in the same second must move nothing.
      const email = `touch-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      await createUser(tenantA, email, STAFF_PASSWORD, 'staff');
      const cookie = await cookieFor(email, STAFF_PASSWORD);
      const tokenHash = hashToken(cookie.slice(cookie.indexOf('.') + 1));
      const seen = () => withTenant(tenantA, async (tx: Tx) => {
        const [row] = await tx.select({ lastSeenAt: sessions.lastSeenAt }).from(sessions)
          .where(eq(sessions.tokenHash, tokenHash));
        return row?.lastSeenAt?.getTime();
      });

      assert.equal((await asUser(cookie, '/app/session')).statusCode, 200);
      const first = await seen();
      assert.equal((await asUser(cookie, '/app/session')).statusCode, 200);
      assert.equal(await seen(), first, 'last_seen_at moved on a request seconds after the last');

      // But a stale one does move, or the idle deadline would never be extended and every session
      // would end 12 hours after sign-in however active it was.
      await withTenant(tenantA, (tx: Tx) => tx.update(sessions)
        .set({ lastSeenAt: new Date(Date.now() - 10 * 60 * 1000) })
        .where(eq(sessions.tokenHash, tokenHash)));
      assert.equal((await asUser(cookie, '/app/session')).statusCode, 200);
      assert.ok((await seen())! > first!, 'a stale last_seen_at was not refreshed');
    });

    it('keeps two sign-ins independent, so signing out here is not signing out there', async () => {
      const email = `two-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      await createUser(tenantA, email, STAFF_PASSWORD, 'staff');
      const laptop = await cookieFor(email, STAFF_PASSWORD);
      const phone = await cookieFor(email, STAFF_PASSWORD);
      assert.notEqual(laptop, phone, 'the same token was issued twice');

      await app.inject({
        method: 'POST', url: '/app/logout', headers: { cookie: `${COOKIE_NAME}=${laptop}` },
      });
      assert.equal((await asUser(laptop, '/app/session')).statusCode, 401);
      assert.equal((await asUser(phone, '/app/session')).statusCode, 200);
    });

    it('ends when the idle deadline has passed', async () => {
      const email = `idle-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      await createUser(tenantA, email, STAFF_PASSWORD, 'staff');
      const cookie = await cookieFor(email, STAFF_PASSWORD);
      const tokenHalf = cookie.slice(cookie.indexOf('.') + 1);

      // Both timestamps, and that is not incidental: `sessions_check` is `expires_at > created_at`,
      // so pushing only the deadline into the past writes a row that could never have existed and
      // the constraint refuses it. An idle session is one created a while ago whose twelve hours
      // have since run out — which is what this sets.
      await withTenant(tenantA, (tx: Tx) => tx.update(sessions)
        .set({
          createdAt: new Date(Date.now() - 13 * 60 * 60 * 1000),
          expiresAt: new Date(Date.now() - 1000),
        })
        .where(eq(sessions.tokenHash, hashToken(tokenHalf))));

      const res = await asUser(cookie, '/app/session');
      assert.equal(res.statusCode, 401, res.body);
    });

    it('ends when the absolute lifetime has passed, however active it has been', async () => {
      // A stolen token kept warm by an attacker's own traffic still dies here. The idle deadline
      // is deliberately left in the future so this proves the *second* check.
      const email = `old-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      await createUser(tenantA, email, STAFF_PASSWORD, 'staff');
      const cookie = await cookieFor(email, STAFF_PASSWORD);
      const tokenHalf = cookie.slice(cookie.indexOf('.') + 1);

      await withTenant(tenantA, (tx: Tx) => tx.update(sessions)
        .set({ createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
        .where(eq(sessions.tokenHash, hashToken(tokenHalf))));

      const res = await asUser(cookie, '/app/session');
      assert.equal(res.statusCode, 401, res.body);
    });

    it('logs out, and the same cookie is dead afterwards', async () => {
      const email = `bye-${randomUUID().slice(0, 8)}@firm.test.invalid`;
      await createUser(tenantA, email, STAFF_PASSWORD, 'staff');
      const cookie = await cookieFor(email, STAFF_PASSWORD);

      const out = await app.inject({
        method: 'POST', url: '/app/logout', headers: { cookie: `${COOKIE_NAME}=${cookie}` },
      });
      assert.equal(out.statusCode, 204, out.body);
      assert.equal((await asUser(cookie, '/app/session')).statusCode, 401);

      // Revoked, not deleted: "when did this session end, and was it the user or us?" stays
      // answerable.
      const tokenHalf = cookie.slice(cookie.indexOf('.') + 1);
      const row = await withTenant(tenantA, async (tx: Tx) => {
        const [found] = await tx.select().from(sessions)
          .where(eq(sessions.tokenHash, hashToken(tokenHalf)));
        return found;
      });
      assert.ok(row?.revokedAt, 'the session row was deleted or left unrevoked');
    });

    it('answers 204 to logging out with no session at all', async () => {
      // Otherwise an expired cookie could never be cleaned up, and the browser would keep sending
      // a dead token until it expired on its own.
      const bare = await app.inject({ method: 'POST', url: '/app/logout' });
      assert.equal(bare.statusCode, 204, bare.body);

      const junk = await app.inject({
        method: 'POST', url: '/app/logout', headers: { cookie: `${COOKIE_NAME}=rubbish` },
      });
      assert.equal(junk.statusCode, 204, junk.body);
    });

    it('does not accept the internal bearer token in place of a session', async () => {
      // The three scopes are separate for a reason: our own infrastructure's token must not be a
      // way to act as a person, because /app/* fills approved_by from the session.
      const res = await app.inject({
        method: 'GET', url: '/app/session', headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.statusCode, 401, res.body);
    });

    it('refuses an unsafe request carrying an Origin it does not know', async () => {
      // The second CSRF defence, after SameSite=Lax. A server-side call from the web tier sends no
      // Origin at all and is unaffected — which is why every other test here passes without one.
      const res = await app.inject({
        method: 'POST',
        url: '/app/approvals/00000000-0000-0000-0000-000000000000/approve',
        headers: { cookie: `${COOKIE_NAME}=${partnerCookie}`, origin: 'https://evil.example' },
        payload: {},
      });
      assert.equal(res.statusCode, 403, res.body);
    });
  });

  // ---------------------------------------------------------- approval queue

  describe('the approval queue', () => {
    it('lists drafts oldest first, with a total, and nothing else', async () => {
      const older = await newDraft(tenantA, {
        subject: 'Older question', createdAt: new Date(Date.now() - 60 * 60 * 1000),
      });
      const newer = await newDraft(tenantA, { subject: 'Newer question' });
      // Not a draft: already queued for sending, so it is nobody's decision any more.
      await withTenant(tenantA, (tx: Tx) => tx.insert(messages).values({
        tenantId: tenantA, direction: 'outbound', contact: 'ops@client.test.invalid',
        subject: 'Already going out', status: 'queued',
      }));

      const res = await asUser(partnerCookie, '/app/approvals');
      assert.equal(res.statusCode, 200, res.body);
      const { data, total } = res.json();
      const ids = data.map((r: { id: string }) => r.id);

      assert.ok(ids.includes(older) && ids.includes(newer));
      assert.ok(ids.indexOf(older) < ids.indexOf(newer), 'the queue is not oldest-first');
      assert.equal(total, data.length);
      assert.ok(!data.some((r: { subject: string }) => r.subject === 'Already going out'));
      // The list carries no body: it is a list of twelve, not twelve bodies.
      assert.ok(!('body' in data[0]));
    });

    it('shows one draft with its client and the conversation it answers', async () => {
      const threadId = `thread-${randomUUID()}`;
      await withTenant(tenantA, (tx: Tx) => tx.insert(messages).values({
        tenantId: tenantA, direction: 'inbound', contact: 'ops@client.test.invalid',
        subject: 'A question about GSTR-3B', body: 'Do I need to file if turnover was nil?',
        status: 'received', threadId,
      }));
      const id = await newDraft(tenantA, {
        subject: 'Re: A question about GSTR-3B', threadId, entityRef: `client:${clientId}`,
      });

      const res = await asUser(partnerCookie, `/app/approvals/${id}`);
      assert.equal(res.statusCode, 200, res.body);
      const draft = res.json().data;
      assert.ok(draft.body, 'the detail view must carry the body being proposed');
      assert.equal(draft.client?.name, 'Sharma Traders');
      // The question being answered, without which approving is clicking rather than reviewing.
      assert.equal(draft.thread.length, 1);
      assert.match(draft.thread[0].body, /turnover was nil/);
      // And not the draft itself, which is already on the screen.
      assert.ok(!draft.thread.some((m: { id: string }) => m.id === id));
    });

    it('names the client when the reply is filed against a document request', async () => {
      // A support reply inherits its thread's entity, and a client answering a document chase-up
      // with a question rather than a file is the common way one of these appears. `entity_ref` is
      // then 'document:<uuid>' and the client is one join further away — but the reviewer's
      // question, "who is this going to", has the same answer.
      const docId = await withTenant(tenantA, async (tx: Tx) => {
        const [row] = await tx.insert(documents).values({
          tenantId: tenantA, clientId, complianceType: 'GST', name: 'Bank statement, August',
        }).returning({ id: documents.id });
        return row!.id;
      });
      const id = await newDraft(tenantA, { entityRef: `document:${docId}` });

      const res = await asUser(partnerCookie, `/app/approvals/${id}`);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().data.client?.name, 'Sharma Traders');
    });

    it('leaves the client null rather than guessing, when the ref names nothing here', async () => {
      // Including a ref that is well-formed but belongs to another firm: the lookup runs inside
      // this firm's transaction, so RLS makes it resolve to nothing rather than to a name.
      for (const ref of ['CL-APP', 'client:not-a-uuid', `client:${randomUUID()}`]) {
        const id = await newDraft(tenantA, { entityRef: ref });
        const res = await asUser(partnerCookie, `/app/approvals/${id}`);
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(res.json().data.client, null, `ref ${ref} resolved to something`);
      }
    });

    it('is fenced to the signed-in firm', async () => {
      const mine = await newDraft(tenantA, { subject: 'Firm A only' });

      const list = await asUser(otherFirmCookie, '/app/approvals');
      assert.equal(list.statusCode, 200, list.body);
      assert.ok(!list.json().data.some((r: { id: string }) => r.id === mine));

      // 404 and not 403: the row is not visible in the other firm's transaction, so there is
      // nothing to distinguish "not yours" from "does not exist" — and nothing leaked by not
      // distinguishing it.
      const direct = await asUser(otherFirmCookie, `/app/approvals/${mine}`);
      assert.equal(direct.statusCode, 404, direct.body);

      const decide = await asUser(otherFirmCookie, `/app/approvals/${mine}/approve`, 'POST', {});
      assert.equal(decide.statusCode, 404, decide.body);
      assert.equal((await messageRow(tenantA, mine))?.status, 'draft', 'the other firm changed it');
    });

    it('approves, records who and when, and takes the row out of the queue', async () => {
      const id = await newDraft(tenantA, { subject: 'To approve' });

      const res = await asUser(partnerCookie, `/app/approvals/${id}/approve`, 'POST', {});
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().data.status, 'queued');

      const row = await messageRow(tenantA, id);
      assert.equal(row?.status, 'queued');
      assert.equal(row?.approvedBy, partnerId, 'approved_by must come from the session');
      assert.ok(row?.approvedAt, 'approved_at must be stamped');
      assert.equal(row?.deferredUntil, null);

      const list = await asUser(partnerCookie, '/app/approvals');
      assert.ok(!list.json().data.some((r: { id: string }) => r.id === id));
    });

    it('sends the reviewer\'s own wording when they edited it', async () => {
      const id = await newDraft(tenantA, { subject: 'To edit', body: 'The model\'s wording.' });
      const edited = 'The partner\'s wording, which is what the client will read.';

      const res = await asUser(partnerCookie, `/app/approvals/${id}/approve`, 'POST', { body: edited });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((await messageRow(tenantA, id))?.body, edited);
    });

    it('gives one queued message and one 409 when it is approved twice', async () => {
      // The re-check inside the UPDATE. Two partners clicking at the same moment must not produce
      // two of anything.
      const id = await newDraft(tenantA, { subject: 'Twice' });
      const [first, second] = await Promise.all([
        asUser(partnerCookie, `/app/approvals/${id}/approve`, 'POST', {}),
        asUser(partnerCookie, `/app/approvals/${id}/approve`, 'POST', {}),
      ]);

      const codes = [first!.statusCode, second!.statusCode].sort();
      assert.deepEqual(codes, [200, 409], `${first!.body} / ${second!.body}`);
      assert.equal((await messageRow(tenantA, id))?.status, 'queued');
    });

    it('declines one, keeping the reason and approving nothing', async () => {
      const id = await newDraft(tenantA, { subject: 'To decline' });
      const res = await asUser(partnerCookie, `/app/approvals/${id}/reject`, 'POST', {
        reason: 'needs the revised figures first',
      });
      assert.equal(res.statusCode, 200, res.body);

      const row = await messageRow(tenantA, id);
      assert.equal(row?.status, 'skipped');
      assert.match(row?.error ?? '', /needs the revised figures first/);
      // Nothing was approved, so the approval columns stay empty — that is the pairing CHECK in
      // 0008 being respected rather than worked around.
      assert.equal(row?.approvedAt, null);
      assert.equal(row?.approvedBy, null);
      // And what the *pipeline* did is untouched. This assertion is the regression: declining used
      // to overwrite draft_status with 'skipped', which contradicts the drafted_at this row has
      // and made 0005's messages_drafted_pair refuse the write — every rejection of a real drafted
      // reply came back 422 and declined nothing.
      assert.equal(row?.draftStatus, 'drafted');
      assert.ok(row?.draftedAt, 'drafted_at was cleared');

      // Still readable afterwards: a partner asked later why a client never got an answer should
      // be able to read the answer that was proposed and refused.
      const detail = await asUser(partnerCookie, `/app/approvals/${id}`);
      assert.equal(detail.statusCode, 200, detail.body);
      assert.equal(detail.json().data.status, 'skipped');
    });

    it('takes a still-drafting row out of the pipeline when it is decided', async () => {
      // The other branch of the same rule: here there is no drafted_at to contradict, and the
      // terminal draft_status is what stops a pass that comes back later — every write in
      // src/ai/draft.ts requires draft_status = 'drafting'.
      const rejected = await newDraft(tenantA, { draftStatus: 'drafting' });
      assert.equal((await asUser(partnerCookie, `/app/approvals/${rejected}/reject`, 'POST', {})).statusCode, 200);
      assert.equal((await messageRow(tenantA, rejected))?.draftStatus, 'skipped');

      const approved = await newDraft(tenantA, { draftStatus: 'pending' });
      assert.equal((await asUser(partnerCookie, `/app/approvals/${approved}/approve`, 'POST', {})).statusCode, 200);
      const row = await messageRow(tenantA, approved);
      assert.equal(row?.draftStatus, 'skipped');
      assert.match(row?.error ?? '', /the wording a CA read is what goes out/);
    });

    it('refuses a senior, for both decisions', async () => {
      const id = await newDraft(tenantA, { subject: 'Not a senior\'s call' });

      const approve = await asUser(staffCookie, `/app/approvals/${id}/approve`, 'POST', {});
      assert.equal(approve.statusCode, 403, approve.body);
      const reject = await asUser(staffCookie, `/app/approvals/${id}/reject`, 'POST', {});
      assert.equal(reject.statusCode, 403, reject.body);

      // And can still read it, because reviewing is not the same permission as deciding.
      assert.equal((await asUser(staffCookie, `/app/approvals/${id}`)).statusCode, 200);
      assert.equal((await messageRow(tenantA, id))?.status, 'draft');
    });

    it('refuses to decide something that is not awaiting a decision', async () => {
      const id = await newDraft(tenantA, { subject: 'Already queued' });
      assert.equal((await asUser(partnerCookie, `/app/approvals/${id}/approve`, 'POST', {})).statusCode, 200);

      const again = await asUser(partnerCookie, `/app/approvals/${id}/reject`, 'POST', {});
      assert.equal(again.statusCode, 409, again.body);
    });

    it('keeps a draft whose model call failed in the queue', async () => {
      // Filtering on draft_status = 'drafted' would hide exactly the messages most in need of a
      // human: the body is the fallback template, and it still has to go out or not.
      const id = await newDraft(tenantA, { subject: 'Model failed', draftStatus: 'failed' });
      const list = await asUser(partnerCookie, '/app/approvals');
      const found = list.json().data.find((r: { id: string }) => r.id === id);
      assert.ok(found, 'a failed draft fell out of the queue');
      assert.equal(found.draftStatus, 'failed');
    });

    it('rejects an id that is not a uuid before it reaches the database', async () => {
      const res = await asUser(partnerCookie, '/app/approvals/not-a-uuid');
      assert.equal(res.statusCode, 400, res.body);
    });
  });

  // -------------------------------------------------------------- users list

  describe('the firm\'s users', () => {
    it('is visible to a partner and only to a partner', async () => {
      const mine = await asUser(partnerCookie, '/app/users');
      assert.equal(mine.statusCode, 200, mine.body);
      const emails = mine.json().data.map((u: { email: string }) => u.email);
      assert.ok(emails.includes(partnerEmail) && emails.includes(staffEmail));
      // Fenced to the firm, like everything else in this scope.
      assert.ok(!emails.includes(otherFirmEmail));
      // And never the hashes.
      assert.ok(!mine.body.includes('scrypt$'));

      const theirs = await asUser(staffCookie, '/app/users');
      assert.equal(theirs.statusCode, 403, theirs.body);
    });
  });
});
