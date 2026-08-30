/**
 * The internal API.
 *
 * Route scoping is the security-relevant part. Fastify plugins encapsulate hooks, so
 * /v1/* routes are registered inside a scope carrying both the token check and the
 * tenant-header check, and /internal/* inside a scope carrying only the token check.
 * A new tenant route physically cannot be added without the tenant hook, which is a
 * better guarantee than remembering to add it.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { loadApiConfig, loadDbConfig, loadMasterKey, type ApiConfig } from '../config.ts';
import { appDb, closePools, verifyIsolation } from '../db/client.ts';
import { makeAuthHook, requireTenant } from './auth.ts';
import { makeSessionHook } from './appAuth.ts';
import { LoginThrottle } from '../auth/throttle.ts';
import { mapPgError } from './pgErrors.ts';
import { registerAdminRoutes } from './routes/admin.ts';
import { registerAppRoutes, registerAppSessionRoutes } from './routes/app.ts';
import { registerAppTableRoutes } from './routes/appTables.ts';
import { registerEntityRoutes } from './routes/entities.ts';
import { registerJobRunRoutes } from './routes/jobRuns.ts';
import { registerTenantRoutes } from './routes/tenant.ts';

export function buildServer(config: ApiConfig, masterKey: Buffer): FastifyInstance {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // The bearer token and the tenant header would otherwise appear on every line.
      redact: ['req.headers.authorization', 'req.headers["x-tenant-id"]'],
    },
    // Generous enough for an inbound email body, tight enough to bound memory.
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: true,
  });

  const requireToken = makeAuthHook(config.INTERNAL_API_TOKEN);

  app.setErrorHandler((raw, req, reply) => {
    const err = raw as Error & { statusCode?: number; code?: string };
    const mapped = mapPgError(err);
    if (mapped) {
      req.log.warn({ code: err.code }, 'constraint rejected a write');
      return reply.code(mapped.status).send(mapped.body);
    }
    if (typeof err.statusCode === 'number' && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    // Log the detail, return none of it: messages here can contain row values.
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal error' });
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'no such route' }));

  // Liveness: no auth, no database. Answers "is the process up".
  app.get('/health', async () => ({ ok: true }));

  // Readiness: no auth, touches the database. Answers "should traffic come here".
  app.get('/readyz', async (_req, reply) => {
    try {
      await appDb().execute(sql`select 1`);
      return reply.send({ ok: true });
    } catch (err) {
      return reply.code(503).send({ ok: false, error: (err as Error).message });
    }
  });

  app.register(async (scope) => {
    scope.addHook('onRequest', requireToken);
    registerAdminRoutes(scope, masterKey);
  });

  app.register(async (scope) => {
    scope.addHook('onRequest', requireToken);
    scope.addHook('onRequest', requireTenant);
    registerTenantRoutes(scope, masterKey);
    registerEntityRoutes(scope);
    registerJobRunRoutes(scope);
  });

  /**
   * The dashboard, Phase 5. Two sibling scopes rather than one with an exception in it:
   * `/app/login` and `/app/logout` must work without a valid session, and everything else must
   * not. A hook with a carve-out is a hook the next person adds a second carve-out to.
   *
   * One throttle for the process, shared by both scopes' login route — it is the state that makes
   * a failed-login counter mean anything, so it must not be per-request. See auth/throttle.ts for
   * why in-process is honest today and what has to change if a second instance is ever started.
   */
  const throttle = new LoginThrottle();
  const requireSession = makeSessionHook(config.APP_ORIGINS);

  app.register(async (scope) => {
    registerAppRoutes(scope, throttle);
  });

  app.register(async (scope) => {
    scope.addHook('onRequest', requireSession);
    registerAppSessionRoutes(scope);
    registerAppTableRoutes(scope);
  });

  return app;
}

async function main(): Promise<void> {
  const config = loadApiConfig();
  const masterKey = loadMasterKey();

  // Fail to boot rather than serve one tenant's data to another. See verifyIsolation().
  const isolation = await verifyIsolation();
  if (!isolation.ok) {
    console.error(
      'refusing to start — tenant isolation is not enforced:\n%s\n\nconnected as: %s',
      isolation.problems.map((p) => `  - ${p}`).join('\n'),
      isolation.role,
    );
    await closePools();
    process.exit(1);
  }

  const app = buildServer(config, masterKey);
  app.log.info({ role: isolation.role }, 'tenant isolation verified');

  // Said at boot rather than discovered as a 500 on the login form. Login is the one cross-tenant
  // read in the product — an email address arrives with no tenant — so without the admin role the
  // dashboard cannot sign anybody in. Not fatal: an instance serving only /v1 to our own
  // infrastructure is a legitimate deployment, and it should not refuse to start over this.
  if (!loadDbConfig().DATABASE_ADMIN_URL) {
    app.log.warn(
      'DATABASE_ADMIN_URL is not set — dashboard sign-in cannot resolve an email address to a '
      + 'tenant and will fail. Tenant provisioning and the importer are unavailable too.',
    );
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await closePools();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

if (import.meta.filename === process.argv[1]) {
  await main();
}
