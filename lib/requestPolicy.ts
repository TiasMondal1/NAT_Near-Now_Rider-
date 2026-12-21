/**
 * Request rules used by constants/api.ts: how long one attempt may wait,
 * when to try again, the words a rider sees when the network fails, and the
 * per-endpoint "slow link" memory. No React Native imports, so
 * scripts/check-request-policy.mjs can test it in plain Node.
 *
 * Ported from the shopkeeper app's lib/api-client.ts (near-now-store_owner,
 * 8fe424c / a1cf6de), adapted to the rider's apiFetch, which throws instead
 * of returning { success: false }.
 */

/** Per-call request options. Every field is optional; apiFetch keeps its old defaults. */
export type RequestOptions = {
  /** How long one attempt waits for an answer. Default DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Extra attempts after a fast failure (5xx, no connection). Default: GET 2, others 0. */
  retries?: number;
  /**
   * Try again after an attempt got no answer in time. Default false for GET:
   * a screen load that waited 15 s shows Try again instead of waiting 15 s
   * twice more (the old 47 s spinner). Polls pass false too: their next tick
   * is the retry. Default true for a mutation that opted into retries.
   */
  retryOnTimeout?: boolean;
  /**
   * Used instead of `timeoutMs` once this endpoint's request timed out, until
   * an answer comes within `timeoutMs` again. A stalled connection is let go
   * after the short wait, yet a link that answers every 15 s still gets its
   * answers: with only the short wait every offers poll gave up first and the
   * rider never saw an offer.
   */
  slowLinkTimeoutMs?: number;
};

/**
 * Default wait per attempt. Shorter than the shopkeeper's 30 s: a rider is
 * usually on mobile data mid-ride, and slow-link mode covers slow links.
 */
export const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * For requests a poll repeats anyway: 12 s, and 30 s after a timeout until
 * answers come within 12 s again. A fast failure gets one quick retry; a
 * timeout none (the next tick asks again). useSmartPoll / lib/pollGuard.ts
 * keep a poll from sending a new request while its last one still waits.
 */
export const POLL_REQUEST: Readonly<RequestOptions> = Object.freeze({
  timeoutMs: 12_000,
  retries: 1,
  retryOnTimeout: false,
  slowLinkTimeoutMs: 30_000,
});

/**
 * For a rider's tap that changes something (accept, mark delivered, codes,
 * COD): one attempt, never re-sent (the server may already have acted), with
 * slow-link mode so a steadily slow link still gets its answer.
 */
export const ANSWER_REQUEST: Readonly<RequestOptions> = Object.freeze({
  timeoutMs: 15_000,
  retries: 0,
  retryOnTimeout: false,
  slowLinkTimeoutMs: 30_000,
});

/** Shown when the server did not answer in time. */
export const TIMEOUT_MESSAGE = "No answer from Near & Now. Check your internet and try again.";
/** Shown when the phone could not connect at all. */
export const NETWORK_MESSAGE = "Can't connect to Near & Now. Check your internet and try again.";
/**
 * Shown for a 401 while the app checks whether the login really ended. The
 * backend's requireRider also answers 401 when its own database read fails.
 */
export const AUTH_CHECK_MESSAGE = "Couldn't confirm your login with Near & Now. Try again in a moment.";

export type RequestErrorCode = "TIMEOUT" | "NETWORK";

export type RetryPolicy = { maxRetries: number; retryOnTimeout: boolean; timeoutMs: number };

/**
 * The attempt budget for one apiFetch call. `positionalRetries` is apiFetch's
 * old 4th argument; it still wins so the existing call sites keep working.
 */
export function resolveRetryPolicy(
  method: string,
  options: RequestOptions = {},
  positionalRetries?: number
): RetryPolicy {
  const isGet = method.toUpperCase() === "GET";
  return {
    // Never auto-retry a mutation by default: a POST whose answer was lost may
    // already have been applied (offer accepted, delivery marked done).
    maxRetries: Math.max(0, positionalRetries ?? options.retries ?? (isGet ? 2 : 0)),
    retryOnTimeout: options.retryOnTimeout ?? !isGet,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

/** Wait before attempt `attempt` (1-based retries): 500 ms, 1500 ms, 3500 ms… */
export function retryDelayMs(attempt: number): number {
  return 500 * (2 ** attempt - 1);
}

/** Whether a failed attempt is worth repeating. */
export function shouldRetry(
  err: unknown,
  ctx: { attempt: number; maxRetries: number; retryOnTimeout: boolean; tokenChanged?: boolean }
): boolean {
  if (ctx.attempt >= ctx.maxRetries) return false;
  const status = (err as { status?: unknown } | null)?.status;
  // 4xx is the server's real answer (wrong code, not allowed, session check).
  if (typeof status === "number" && status >= 400 && status < 500) return false;
  if (!ctx.retryOnTimeout && errorCode(err) === "TIMEOUT") return false;
  // Signed out, or another rider signed in, while this waited: a retry would
  // only replay a dead token.
  if (ctx.tokenChanged) return false;
  return true;
}

/** "METHOD /path" without the query, the key slow-link mode remembers. */
export function slowLinkKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path.split(/[?#]/)[0]}`;
}

export type SlowLinkTracker = {
  /** The timeout this endpoint's next attempt gets. */
  attemptTimeout(key: string, timeoutMs: number, slowLinkTimeoutMs?: number): number;
  /** An answer came after `elapsedMs`. */
  noteAnswer(key: string, timeoutMs: number, elapsedMs: number): void;
  /** The request ended without an answer in time. */
  noteTimeout(key: string, slowLinkTimeoutMs?: number): void;
  has(key: string): boolean;
};

export function createSlowLinkTracker(): SlowLinkTracker {
  const timedOut = new Set<string>();
  return {
    attemptTimeout(key, timeoutMs, slowLinkTimeoutMs) {
      return slowLinkTimeoutMs && timedOut.has(key) ? Math.max(slowLinkTimeoutMs, timeoutMs) : timeoutMs;
    },
    noteAnswer(key, timeoutMs, elapsedMs) {
      // Leave slow-link mode only for an answer that would have fitted in the
      // short wait. Clearing it on any answer made a steadily slow link flip
      // back and forth on the shopkeeper app: every other poll timed out.
      if (elapsedMs < timeoutMs) timedOut.delete(key);
    },
    noteTimeout(key, slowLinkTimeoutMs) {
      if (slowLinkTimeoutMs) timedOut.add(key);
    },
    has(key) {
      return timedOut.has(key);
    },
  };
}

/** The TIMEOUT / NETWORK code apiFetch and the upload helpers put on their errors. */
export function errorCode(err: unknown): RequestErrorCode | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "TIMEOUT" || code === "NETWORK" ? code : undefined;
}

/**
 * True when no answer came (timeout or no connection): the server may or may
 * not have acted, so a "did it go through?" handler should re-read the state
 * instead of reporting a failure.
 */
export function isUnsureFailure(err: unknown): boolean {
  return errorCode(err) !== undefined;
}

/**
 * True when a read failed without a real answer about the data: no answer
 * (network, timeout), a 5xx, or a 401. Any other 4xx is a real answer (e.g.
 * "no such profile"). A 401 counts as unknown because one 401 no longer signs
 * out: apiFetch keeps the session and re-checks it (reportUnauthorized), and
 * that re-check owns the real sign-out. Read as "not verified", a momentary
 * backend auth blip bounced a verified rider to /documents or /signup with no
 * automatic way back.
 */
export function isAnswerUnknown(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500 || status === 401;
}

function codedError(message: string, code: RequestErrorCode): Error & { code: RequestErrorCode } {
  return Object.assign(new Error(message), { code });
}

export function timeoutError(message = TIMEOUT_MESSAGE): Error & { code: RequestErrorCode } {
  return codedError(message, "TIMEOUT");
}

export function networkError(message = NETWORK_MESSAGE): Error & { code: RequestErrorCode } {
  return codedError(message, "NETWORK");
}

/** fetch's own wording when there is no connection (RN, Chrome, Safari, Firefox). */
const NO_CONNECTION_RE = /network request failed|failed to fetch|load failed|networkerror/i;

/**
 * Turn a raw fetch failure into one a rider can read: an abort becomes
 * TIMEOUT_MESSAGE (code TIMEOUT), "Network request failed" becomes
 * NETWORK_MESSAGE (code NETWORK). Anything else (an HTTP error with a status,
 * an already coded error) is returned unchanged.
 */
export function toRequestError(err: unknown): unknown {
  if (errorCode(err)) return err;
  const e = err as { name?: unknown; message?: unknown; status?: unknown } | null;
  if (e?.name === "AbortError") return timeoutError();
  if (typeof e?.status !== "number" && typeof e?.message === "string" && NO_CONNECTION_RE.test(e.message)) {
    return networkError();
  }
  return err;
}

/** A message for an error from a raw fetch / upload, never fetch's technical wording. */
export function plainErrorMessage(err: unknown, fallback: string): string {
  const mapped = toRequestError(err) as { message?: unknown; error?: unknown } | null;
  if (typeof mapped?.error === "string" && mapped.error) return mapped.error;
  if (typeof mapped?.message === "string" && mapped.message) return mapped.message;
  return fallback;
}

/** Short random id sent as X-Request-Id (the backend logs and echoes it), the same on every retry. */
export function makeRequestId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** The backend's words for a login past its 30 days (requireRider). That answer is final. */
const SESSION_EXPIRED_RE = /session expired/i;

export function bodySaysExpired(body: unknown): boolean {
  const b = body as { error?: unknown; message?: unknown } | null;
  const msg = b?.error ?? b?.message;
  return typeof msg === "string" && SESSION_EXPIRED_RE.test(msg);
}

/**
 * Race `promise` against `ms`. On timeout it rejects with a TIMEOUT error
 * (`message` if given) and calls `onTimeout` (e.g. to abort the request).
 * The timer is always cleared, so nothing is left running.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, opts: { message?: string; onTimeout?: () => void } = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        opts.onTimeout?.();
      } catch {
        // Aborting is best effort.
      }
      reject(timeoutError(opts.message));
    }, ms);
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
