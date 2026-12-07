// GitHub API quota per installation (spec RF9, decision 28; plan 003, RQ-4). Every response
// updates the known quota; 304 responses do not consume it. Rate-limit errors are retried after
// Retry-After / reset, or with exponential backoff, at most MAX_RETRIES times.

export interface Quota {
  limit: number;
  remaining: number;
  /** Epoch ms when the window resets. */
  resetAt: number;
  updatedAt: number;
}

export const MAX_RETRIES = 3;
/** Never wait longer than this for one retry (the job fails and runs again on its schedule). */
export const MAX_WAIT_MS = 60_000;

export class RateLimits {
  readonly #byScope = new Map<string, Quota>();

  record(scope: string, headers: Headers, nowMs: number = Date.now()): void {
    const limit = Number(headers.get('x-ratelimit-limit'));
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (!Number.isFinite(limit) || !Number.isFinite(remaining) || headers.get('x-ratelimit-remaining') === null) return;
    this.#byScope.set(scope, { limit, remaining, resetAt: Number.isFinite(reset) ? reset * 1000 : nowMs, updatedAt: nowMs });
  }

  get(scope: string): Quota | undefined {
    return this.#byScope.get(scope);
  }

  all(): Record<string, Quota> {
    return Object.fromEntries(this.#byScope);
  }
}

/**
 * How long to wait before retrying a response, or undefined if it is not a rate-limit response.
 * GitHub signals limits with 429, or 403 plus Retry-After / remaining 0 / a "secondary rate limit" message.
 */
export function rateLimitWait(
  status: number,
  headers: Headers,
  body: string,
  attempt: number,
  nowMs: number = Date.now(),
): number | undefined {
  const retryAfter = headers.get('retry-after');
  const remaining = headers.get('x-ratelimit-remaining');
  const isLimit =
    status === 429 ||
    (status === 403 && (retryAfter !== null || remaining === '0' || /secondary rate limit|rate limit exceeded/i.test(body)));
  if (!isLimit) return undefined;
  if (retryAfter !== null && Number.isFinite(Number(retryAfter))) return Math.min(Number(retryAfter) * 1000, MAX_WAIT_MS);
  if (remaining === '0') {
    const reset = Number(headers.get('x-ratelimit-reset')) * 1000;
    if (Number.isFinite(reset)) return Math.min(Math.max(reset - nowMs, 1000), MAX_WAIT_MS);
  }
  return Math.min(1000 * 2 ** attempt, MAX_WAIT_MS);
}
