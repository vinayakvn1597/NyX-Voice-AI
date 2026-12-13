// STAGE 2 — RETRIES
// Model APIs fail in boring ways: rate limits (429), overloads (5xx), dropped
// connections. Most of these succeed a moment later. Others never will (bad key,
// bad request) and retrying only wastes time. So: retry the first kind only.

export function isRetryable(e: any): boolean {
  if (e?.streamed) return false; // text already reached the user/speaker: retrying would repeat it
  const s = e?.status;
  if (typeof s === "number") return s === 408 || s === 409 || s === 429 || s >= 500;
  return e instanceof TypeError; // fetch() network failures surface as TypeError
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    retries?: number;
    baseMs?: number;
    sleep?: (ms: number) => Promise<void>; // injectable so tests run instantly
    onRetry?: (e: any, attempt: number, delayMs: number) => void;
  } = {},
): Promise<T> {
  const { retries = 3, baseMs = 500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onRetry } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      if (attempt >= retries || !isRetryable(e)) throw e;
      // Exponential backoff (0.5s, 1s, 2s…) plus jitter so many clients don't retry in lockstep.
      const delay = baseMs * 2 ** attempt + Math.random() * baseMs;
      onRetry?.(e, attempt + 1, Math.round(delay));
      await sleep(delay);
    }
  }
}
