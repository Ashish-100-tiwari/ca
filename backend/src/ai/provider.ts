/**
 * The model, behind an interface.
 *
 * `Completer` is the whole seam. Everything above it — the prompts, the guards, the drafting
 * pass, the classifier — is exercised in the unit and integration tests against a fake that
 * returns a fixed string, which is the only way to have tests that assert what a *bad* model
 * does to the system: an empty completion, a fenced JSON blob, an invented due date, a timeout
 * mid-pass. Those are the cases that decide whether Phase 4 is safe, and none of them can be
 * provoked reliably by asking a real model nicely.
 *
 * The implementation is the OpenAI chat-completions shape over `fetch`, which is not a
 * concession to any one vendor: it is the format Groq, Ollama, together.ai, vLLM, llama.cpp's
 * server and OpenAI itself all speak. One client, and the "nothing may be purchased"
 * constraint becomes a base URL rather than a code fork — Groq's free tier today, Ollama on
 * the same VPS if a firm would rather spend disk than tokens.
 *
 * No SDK dependency for the same reason `transport.ts` keeps Nodemailer at arm's length: the
 * request is thirty lines, and a dependency here would be one more thing to audit for a
 * package that sends a firm's client data to a third party.
 */
import type { Tx } from '../db/client.ts';
import type { AiConfig } from '../config.ts';
import { getCredential } from '../vault/vault.ts';

export type ChatRole = 'system' | 'user' | 'assistant';

export type ChatMessage = { role: ChatRole; content: string };

export type CompletionRequest = {
  messages: ChatMessage[];
  /** Overrides the configured default. The classifier wants 0 where drafting wants 0.4. */
  temperature?: number;
  maxTokens?: number;
};

export type CompletionResult = {
  text: string;
  model: string;
  /** null when the provider does not report usage. Ollama does not, Groq does. */
  promptTokens: number | null;
  completionTokens: number | null;
};

export interface Completer {
  complete(req: CompletionRequest): Promise<CompletionResult>;
  /** What to stamp on the row. The configured name, or whatever the response reported. */
  readonly model: string;
}

/**
 * A model failure, classified the same way `quota.ts` classifies an SMTP failure and for the
 * same three uses: retry, refund, and what to write down.
 *
 * The division is cleaner here than it is for SMTP, because a completion request either
 * produced tokens or it did not and there is no ambiguous middle: nothing is delivered to
 * anybody, so a request we are unsure about costs at most a duplicate charge, never a
 * duplicate email. That is why this file may retry where send.ts must not.
 */
export class AiError extends Error {
  readonly status: number | null;
  /** Worth trying again in a few minutes: a rate limit, a 5xx, a timeout, a dead socket. */
  readonly retryable: boolean;
  /** Provably no tokens were generated, so the reserved call can be handed back. */
  readonly refundable: boolean;

  constructor(
    message: string,
    opts: { status?: number | null; retryable: boolean; refundable: boolean },
  ) {
    super(message);
    this.name = 'AiError';
    this.status = opts.status ?? null;
    this.retryable = opts.retryable;
    this.refundable = opts.refundable;
  }
}

const classifyStatus = (status: number): { retryable: boolean; refundable: boolean } => {
  // 429 is the one the free tiers hand out all day. Retryable, and it provably did no work.
  if (status === 429) return { retryable: true, refundable: true };
  // 401/403 is a wrong or revoked key; 400/404/422 is a request this build will never get
  // right by repeating it. Both are settled facts, and retrying an auth failure every five
  // minutes is how a key ends up locked.
  if (status >= 400 && status < 500) return { retryable: false, refundable: true };
  return { retryable: true, refundable: true };
};

export type CompleterOptions = {
  baseUrl: string;
  apiKey: string | null;
  model: string;
  temperature: number;
  timeoutMs: number;
  maxTokens: number;
  /** Injected in tests. Defaults to the global. */
  fetchImpl?: typeof fetch;
};

export function openAiCompatibleCompleter(opts: CompleterOptions): Completer {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return {
    model: opts.model,

    async complete(req: CompletionRequest): Promise<CompletionResult> {
      let response: Response;
      try {
        response = await doFetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Absent for a local Ollama, which has no notion of a key and rejects nothing.
            ...(opts.apiKey === null ? {} : { authorization: `Bearer ${opts.apiKey}` }),
          },
          body: JSON.stringify({
            model: opts.model,
            temperature: req.temperature ?? opts.temperature,
            max_tokens: req.maxTokens ?? opts.maxTokens,
            messages: req.messages,
            // No streaming. There is no user watching a token appear; there is a row to update.
            stream: false,
          }),
          // AbortSignal.timeout rather than a hand-rolled race: it aborts the socket too, so a
          // hung provider cannot leave the process holding a connection after the pass moves on.
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const timedOut = err instanceof Error
          && (err.name === 'TimeoutError' || err.name === 'AbortError');
        throw new AiError(
          timedOut ? `model timed out after ${opts.timeoutMs}ms` : `model unreachable: ${detail}`,
          { retryable: true, refundable: true },
        );
      }

      if (!response.ok) {
        // The body carries the provider's own explanation — "rate limit reached, retry in 4s",
        // "model decommissioned" — and that sentence is the difference between a five-minute
        // fix and an afternoon. Truncated because it is going into a text column somebody reads.
        const body = (await response.text().catch(() => '')).slice(0, 500);
        throw new AiError(
          `model returned ${response.status}${body ? `: ${body}` : ''}`,
          { status: response.status, ...classifyStatus(response.status) },
        );
      }

      const payload = await response.json().catch(() => null) as {
        choices?: { message?: { content?: unknown } }[];
        model?: unknown;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      } | null;

      const content = payload?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        // A 200 with no usable content. Not retryable: the request was accepted and answered,
        // and asking again in five minutes will produce the same shape. Not refundable either
        // — tokens were generated, we simply cannot use them.
        throw new AiError('model returned no message content', {
          status: response.status, retryable: false, refundable: false,
        });
      }

      const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
      return {
        text: content,
        model: typeof payload?.model === 'string' ? payload.model : opts.model,
        promptTokens: num(payload?.usage?.prompt_tokens),
        completionTokens: num(payload?.usage?.completion_tokens),
      };
    },
  };
}

// ------------------------------------------------------------------ per-tenant wiring

/**
 * The non-secret half of an `ai_key` credential.
 *
 * Both fields are overrides, and they exist so one firm can be moved to a different model or a
 * self-hosted endpoint without an environment change that would move everybody. `meta` is
 * plaintext jsonb and `assertSafeMeta` refuses anything that looks like a secret, so a model
 * name and a URL are exactly what belongs here.
 */
export type AiMeta = { model?: string; baseUrl?: string };

export type CompleterResolution =
  | { completer: Completer; source: 'tenant_key' | 'env_key' | 'no_key_needed' }
  | { completer: null; reason: string };

/**
 * An endpoint that needs no key at all: Ollama or llama.cpp on this machine.
 *
 * Exported because two places have to reach the same verdict about whether a tenant has a usable
 * model, and they must not drift: this file, which builds the completer, and
 * draftHoldForTenant(), which decides at enqueue time whether to hold a reminder back for one.
 * If those two disagreed the failure would be silent — every message held for ten minutes and
 * then sent as its template, or a firm's model never used at all.
 */
export const isLoopback = (baseUrl: string): boolean => {
  try {
    const host = new URL(baseUrl).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
};

/**
 * The completer for one tenant, or a sentence explaining why there is none.
 *
 * Not an exception, because "this firm has not given us a key" is an ordinary state and not a
 * fault: it is what every firm looks like between signing up and onboarding finishing, and
 * what a firm that declines the AI entirely looks like forever. Both get Phase 3's behaviour,
 * and the reason is reported per tenant rather than stopping the pass.
 *
 * Precedence is tenant key, then the environment key, then no key at all for a local endpoint.
 * The tenant's own key first because that is the arrangement that keeps the operator out of the
 * cost path entirely — the firm's key, the firm's quota, the firm's bill, and nothing to
 * reconcile.
 */
export async function completerForTenant(
  tx: Tx,
  tenantId: string,
  masterKey: Buffer,
  cfg: AiConfig,
  fetchImpl?: typeof fetch,
): Promise<CompleterResolution> {
  const loaded = await getCredential(tx, tenantId, 'ai_key', masterKey);
  const meta = (loaded?.meta ?? {}) as AiMeta;
  const baseUrl = typeof meta.baseUrl === 'string' && meta.baseUrl !== ''
    ? meta.baseUrl
    : cfg.AI_BASE_URL;
  const model = typeof meta.model === 'string' && meta.model !== '' ? meta.model : cfg.AI_MODEL;

  const key = loaded?.secret.expose() ?? cfg.AI_API_KEY ?? null;
  if (key === null && !isLoopback(baseUrl)) {
    return {
      completer: null,
      reason: `no ai_key credential for this tenant and no AI_API_KEY, and ${baseUrl} is not a `
        + 'local endpoint; messages will go out with their template wording',
    };
  }

  const source = loaded ? 'tenant_key' : (cfg.AI_API_KEY ? 'env_key' : 'no_key_needed');
  return {
    completer: openAiCompatibleCompleter({
      baseUrl,
      apiKey: key,
      model,
      temperature: cfg.AI_TEMPERATURE,
      timeoutMs: cfg.AI_TIMEOUT_MS,
      maxTokens: cfg.AI_MAX_TOKENS,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    }),
    source,
  };
}
