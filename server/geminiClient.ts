import crypto from 'crypto';
import type { GoogleGenAI } from '@google/genai';

/**
 * Verified model priority order probed live against the configured Gemini API.
 * `gemini-helium` has a tight 20 req/day Free Tier quota, so it is placed last
 * and automatically cooled down on HTTP 429 to prevent agent unavailability.
 */
export const REASONING_MODEL_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-helium',
] as const;

export const SEARCH_GROUNDING_MODEL_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-helium',
] as const;

interface CooldownEntry {
  untilMs: number;
  reason: string;
}

const modelCooldowns = new Map<string, CooldownEntry>();

export function createRequestId(prefix = 'req'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function logAgentEvent(fields: {
  requestId: string;
  event: string;
  model?: string;
  durationMs?: number;
  status?: number | string;
  attempt?: number;
  tool?: string;
  toolStatus?: string;
  errorCode?: string;
  detail?: string;
}) {
  // Structured log strictly excluding API keys, tokens, passwords, and private user prompts
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      scope: 'nova-agent',
      ...fields,
    })
  );
}

export function extractErrorStatus(err: unknown): number {
  if (!err || typeof err !== 'object') return 0;
  const anyErr = err as { status?: number; statusCode?: number; code?: number; message?: string };
  if (typeof anyErr.status === 'number') return anyErr.status;
  if (typeof anyErr.statusCode === 'number') return anyErr.statusCode;
  if (typeof anyErr.code === 'number' && anyErr.code >= 400 && anyErr.code <= 599) return anyErr.code;
  const msg = String(anyErr.message || '');
  const match = msg.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
  return match ? Number(match[1]) : 0;
}

function isNonRetryableAuthOrClientError(status: number, message: string): boolean {
  if (status === 401 || status === 403 || status === 400) return true;
  const lower = message.toLowerCase();
  return lower.includes('api_key_invalid') || lower.includes('permission_denied') || lower.includes('invalid_argument');
}

function isTransientError(status: number, message: string): boolean {
  if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('socket hang up') ||
    lower.includes('overloaded') ||
    lower.includes('unavailable')
  );
}

function isRateLimitOrQuotaError(status: number, message: string): boolean {
  if (status === 429) return true;
  const lower = message.toLowerCase();
  return lower.includes('resource_exhausted') || lower.includes('rate limit') || lower.includes('quota');
}

function isModelUnavailableError(status: number, message: string): boolean {
  if (status === 404) return true;
  const lower = message.toLowerCase();
  return lower.includes('not found') || lower.includes('no longer available');
}

function setModelCooldown(model: string, status: number, message: string) {
  const lower = message.toLowerCase();
  let durationMs = 2 * 60_000;
  if (status === 404) {
    durationMs = 60 * 60_000; // 1 hour for deprecated/missing model
  } else if (lower.includes('per day') || lower.includes('daily')) {
    durationMs = 30 * 60_000; // 30 min cooldown for daily quota caps
  } else if (status === 429) {
    durationMs = 60_000; // 1 min cooldown for short-term rate limits
  }
  modelCooldowns.set(model, { untilMs: Date.now() + durationMs, reason: `HTTP ${status || 429}` });
}

export function getAvailableModels(chain: readonly string[]): string[] {
  const now = Date.now();
  const ready = chain.filter((m) => {
    const cd = modelCooldowns.get(m);
    if (!cd) return true;
    if (cd.untilMs <= now) {
      modelCooldowns.delete(m);
      return true;
    }
    return false;
  });
  // Always keep at least the first model if every model is currently cooling down
  return ready.length > 0 ? ready : [...chain];
}

export function getModelHealthSnapshot(): Array<{ model: string; status: 'ready' | 'cooldown'; cooldownRemainingSec: number }> {
  const now = Date.now();
  return REASONING_MODEL_CHAIN.map((model) => {
    const cd = modelCooldowns.get(model);
    if (!cd || cd.untilMs <= now) {
      return { model, status: 'ready', cooldownRemainingSec: 0 };
    }
    return { model, status: 'cooldown', cooldownRemainingSec: Math.ceil((cd.untilMs - now) / 1000) };
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Cancelled by user.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled by user.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface InteractionCallResult {
  interaction: {
    id?: string;
    output_text?: string;
    steps?: Array<Record<string, unknown>>;
  };
  modelUsed: string;
  durationMs: number;
  attempts: number;
}

export async function callInteractionWithRecovery(
  ai: GoogleGenAI,
  payloadBuilder: (model: string) => Record<string, unknown>,
  options: {
    requestId: string;
    modelChain?: readonly string[];
    maxRetriesPerModel?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    label?: string;
  }
): Promise<InteractionCallResult> {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const chain = getAvailableModels(options.modelChain ?? REASONING_MODEL_CHAIN);
  const maxRetries = options.maxRetriesPerModel ?? 1;
  const timeoutMs = options.timeoutMs ?? 25_000;
  let totalAttempts = 0;
  let lastError: unknown;

  for (const model of chain) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (options.signal?.aborted) {
        throw new Error('Cancelled by user.');
      }

      totalAttempts += 1;
      const startedMs = Date.now();
      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(new Error('Gemini request timed out.')), timeoutMs);

      const onExternalAbort = () => timeoutController.abort(new Error('Cancelled by user.'));
      options.signal?.addEventListener('abort', onExternalAbort, { once: true });

      try {
        const reqPayload = payloadBuilder(model);
        const rawInteraction = await Promise.race([
          ai.interactions.create(reqPayload as Parameters<typeof ai.interactions.create>[0]),
          new Promise<never>((_, reject) => {
            timeoutController.signal.addEventListener(
              'abort',
              () => reject(timeoutController.signal.reason || new Error('Request aborted.')),
              { once: true }
            );
          }),
        ]);

        const durationMs = Date.now() - startedMs;
        logAgentEvent({
          requestId: options.requestId,
          event: options.label || 'interaction_ok',
          model,
          durationMs,
          status: 200,
          attempt: totalAttempts,
        });

        return {
          interaction: rawInteraction as InteractionCallResult['interaction'],
          modelUsed: model,
          durationMs,
          attempts: totalAttempts,
        };
      } catch (err) {
        const durationMs = Date.now() - startedMs;
        const message = err instanceof Error ? err.message : String(err);
        const status = extractErrorStatus(err);
        lastError = err;

        logAgentEvent({
          requestId: options.requestId,
          event: options.label || 'interaction_err',
          model,
          durationMs,
          status: status || 'ERR',
          attempt: totalAttempts,
          errorCode: status === 429 ? 'RATE_LIMIT' : status === 404 ? 'MODEL_UNAVAILABLE' : message.slice(0, 80),
        });

        if (options.signal?.aborted) {
          throw new Error('Cancelled by user.');
        }

        // Never retry auth or invalid request errors endlessly
        if (isNonRetryableAuthOrClientError(status, message)) {
          throw err;
        }

        // Quota/rate-limit or missing model -> cool down and switch model immediately
        if (isRateLimitOrQuotaError(status, message) || isModelUnavailableError(status, message)) {
          setModelCooldown(model, status || 429, message);
          break;
        }

        // Transient error -> exponential backoff with jitter
        if (isTransientError(status, message) && attempt < maxRetries) {
          const delayMs = Math.min(2500, 450 * 2 ** attempt) + Math.floor(Math.random() * 180);
          await sleep(delayMs, options.signal);
          continue;
        }

        // Exhausted retries for this model -> move to fallback model
        break;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('All configured Gemini reasoning models are currently unavailable.');
}

export function getFriendlyAgentError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const status = extractErrorStatus(err);
  const lower = raw.toLowerCase();

  if (lower.includes('cancelled by user')) {
    return 'Request stopped by user.';
  }
  if (!process.env.GEMINI_API_KEY) {
    return 'Server API key is missing. Please configure GEMINI_API_KEY in Settings > Secrets.';
  }
  if (status === 401 || status === 403 || lower.includes('api_key_invalid') || lower.includes('permission_denied')) {
    return 'Gemini authentication failed. Please check GEMINI_API_KEY in Settings > Secrets.';
  }
  if (status === 429 || lower.includes('quota') || lower.includes('rate limit')) {
    return 'Gemini API rate limit reached on the current key. Please wait a moment or check your API plan.';
  }
  if (lower.includes('timed out') || status === 408) {
    return 'The AI request timed out. Please try again.';
  }
  if (status === 400 || lower.includes('invalid_argument')) {
    return 'The request format was rejected by the AI service. Please rephrase and try again.';
  }
  return 'A temporary connection issue interrupted the AI response. Please try again.';
}
