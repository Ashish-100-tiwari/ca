/**
 * Environment loading. Deliberately split into narrow loaders instead of one big
 * config object, so a unit test that only exercises the crypto does not need a
 * database URL, and the API process fails at boot if the master key is missing rather
 * than at the first send.
 */
import { z } from 'zod';

function load<T>(schema: z.ZodType<T>, source: unknown, what: string): T {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`invalid ${what} configuration:\n${lines.join('\n')}`);
  }
  return parsed.data;
}

const dbSchema = z.object({
  /** Connects as ca_app: RLS applies. This is the one used for tenant work. */
  DATABASE_URL: z.string().min(1),
  /** Connects as ca_admin (BYPASSRLS). Provisioning and the importer only. */
  DATABASE_ADMIN_URL: z.string().min(1).optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_SSL: z.enum(['off', 'require', 'no-verify']).default('off'),
});

export type DbConfig = z.infer<typeof dbSchema>;
export const loadDbConfig = (env: NodeJS.ProcessEnv = process.env): DbConfig =>
  load(dbSchema, env, 'database');

const vaultSchema = z.object({
  /** 32 raw bytes, base64. Generate with `npm run keygen`. Never commit it. */
  CA_MASTER_KEY: z.string().refine((v) => {
    try {
      return Buffer.from(v, 'base64').length === 32;
    } catch {
      return false;
    }
  }, 'must be exactly 32 bytes, base64-encoded (see `npm run keygen`)'),
});

export const loadMasterKey = (env: NodeJS.ProcessEnv = process.env): Buffer =>
  Buffer.from(load(vaultSchema, env, 'vault').CA_MASTER_KEY, 'base64');

const apiSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /**
   * Shared secret for the internal API. Phase 1 has no end-user auth — nothing but our
   * own processes talks to this — so a single high-entropy token is the right weight.
   * Per-user auth arrives with the dashboard in Phase 5.
   */
  INTERNAL_API_TOKEN: z.string().min(32, 'must be at least 32 characters'),
  /**
   * Origins the `/app/*` scope will accept an unsafe method from, comma-separated.
   *
   * Empty is the correct value for the intended deployment and is therefore the default: the
   * dashboard's server calls this API from the same host and sends no `Origin` header at all, so
   * nothing needs to be listed. Adding one is for the case where a browser talks to this port
   * directly — a developer running the web tier on :3001 against this on :3000.
   *
   * Not a general CORS policy. Nothing here sends `Access-Control-Allow-Origin`; this list only
   * decides whether a request that *arrived* with an Origin is honoured. See src/api/appAuth.ts.
   */
  APP_ORIGINS: z.string().default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

export type ApiConfig = z.infer<typeof apiSchema>;
export const loadApiConfig = (env: NodeJS.ProcessEnv = process.env): ApiConfig =>
  load(apiSchema, env, 'api');

/**
 * The drafting model.
 *
 * Every default here is Phase 0's configuration verbatim — Groq's OpenAI-compatible endpoint,
 * `llama-3.3-70b-versatile`, temperature 0.4 — because the plan is explicit that the port
 * changes one thing at a time and prompt or model tuning comes after parity, not with it.
 *
 * The base URL is configurable for the constraint that matters more than any of them: nothing
 * may be bought. Three ways to satisfy that, all of them this same client —
 *
 *   * Groq's free tier (the default), with the firm's own key in the vault;
 *   * a firm that already has an OpenAI-compatible key, ditto;
 *   * Ollama on the same VPS: AI_BASE_URL=http://localhost:11434/v1, no key at all.
 *
 * A key is optional for exactly that third case. A tenant with no key and a remote base URL is
 * not an error either: drafting reports that it has no credentials and the templates go out.
 */
const aiSchema = z.object({
  AI_BASE_URL: z.url().default('https://api.groq.com/openai/v1'),
  AI_MODEL: z.string().min(1).default('llama-3.3-70b-versatile'),
  /** Fallback for tenants with no `ai_key` credential of their own. */
  AI_API_KEY: z.string().min(1).optional(),
  AI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.4),
  /**
   * Bounded, and short. The drafting pass holds a message for ten minutes; a client hanging
   * for longer than this has already cost the firm more than the improved wording is worth,
   * and the template is sitting in the row ready to go.
   */
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  /** A body of four to six lines. Generous, and it stops a looping model burning the budget. */
  AI_MAX_TOKENS: z.coerce.number().int().min(64).max(4_096).default(500),
});

export type AiConfig = z.infer<typeof aiSchema>;
export const loadAiConfig = (env: NodeJS.ProcessEnv = process.env): AiConfig =>
  load(aiSchema, env, 'ai');
