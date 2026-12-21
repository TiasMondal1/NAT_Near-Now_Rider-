import { API_CONFIG } from "./config";
import { clearSession, getSession, peekSessionToken } from "../session";
import { reportRequestFailure } from "../lib/reportHandled";
import { noteRequest } from "../lib/diagnosticsLog";
import {
  AUTH_CHECK_MESSAGE,
  bodySaysExpired,
  createSlowLinkTracker,
  errorCode,
  makeRequestId,
  resolveRetryPolicy,
  retryDelayMs,
  shouldRetry,
  slowLinkKey,
  timeoutError,
  toRequestError,
  type RequestOptions,
} from "../lib/requestPolicy";
import {
  createSessionRechecker,
  SESSION_RECHECK_TIMEOUT_MS,
  type ProbeResult,
  type SignedOutReason,
} from "../lib/sessionRecheck";

const API_BASE = API_CONFIG.BASE_URL;

export { API_BASE };
export {
  ANSWER_REQUEST,
  AUTH_CHECK_MESSAGE,
  DEFAULT_TIMEOUT_MS,
  isUnsureFailure,
  NETWORK_MESSAGE,
  plainErrorMessage,
  POLL_REQUEST,
  TIMEOUT_MESSAGE,
  withTimeout,
  type RequestOptions,
} from "../lib/requestPolicy";
export type { SignedOutReason } from "../lib/sessionRecheck";

/**
 * method / body / headers as before, plus the optional per-call RequestOptions
 * (timeoutMs, retries, retryOnTimeout, slowLinkTimeoutMs). Spread a preset
 * into it: `apiFetch(path, { ...POLL_REQUEST }, token)`.
 */
type FetchOptions = RequestOptions & {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

// Emits a global event so _layout.tsx can redirect to /phone on session
// expiry, with the reason (login expired / used on another phone).
let onSessionExpired: ((reason: SignedOutReason) => void) | null = null;
export function setSessionExpiredHandler(handler: (reason: SignedOutReason) => void) {
  onSessionExpired = handler;
}

export type ApiRequestInfo = { method: string; path: string; body?: unknown };

/**
 * Developer tools only (lib/devTools.ts): lets the demo order answer its own
 * requests and show up in the real offer / active-order lists. Nothing sets
 * it in a production build, where apiFetch behaves exactly as before.
 */
export type ApiInterceptor = {
  /** Answer the request locally (or throw). Return undefined to send it to the network. */
  handle?: (req: ApiRequestInfo) => unknown;
  /** Rewrite a successful network response. */
  transform?: (req: ApiRequestInfo, data: unknown) => unknown;
};
let interceptor: ApiInterceptor | null = null;
export function setApiInterceptor(next: ApiInterceptor | null) {
  interceptor = next;
}

async function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * fetch with an abort after `timeoutMs`. Without one a hung socket never
 * resolves. A timeout throws TIMEOUT_MESSAGE with code "TIMEOUT"; no
 * connection throws NETWORK_MESSAGE with code "NETWORK" (lib/requestPolicy.ts),
 * so a rider never reads "Request timed out" / "Network request failed".
 * Exported for the raw multipart upload (lib/riderVerificationDocuments.ts).
 */
export async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err: unknown) {
    throw toRequestError(err);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * fetchWithTimeout plus reading the body, under the same abort timer. The
 * timer used to stop once the headers came, so a body that stalled after them
 * (seen on web; slow mobile links) left the caller's spinner with no limit.
 */
async function fetchTextWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number
): Promise<{ res: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(input, { ...init, signal: controller.signal });
    const text = await res.text();
    return { res, text };
  } catch (err: unknown) {
    throw toRequestError(err);
  } finally {
    clearTimeout(timer);
  }
}

// "METHOD /path" whose last request timed out (slow-link mode). In memory:
// resets on app restart, which is fine.
const slowLinks = createSlowLinkTracker();

/** One plain GET of the profile with `token`. Plain fetch, so its 401 can't start another check. */
async function probeSession(token: string): Promise<ProbeResult> {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE}/delivery-partner/profile`,
      {
        method: "GET",
        headers: { "Content-Type": "application/json", "X-Request-Id": makeRequestId(), Authorization: `Bearer ${token}` },
      },
      SESSION_RECHECK_TIMEOUT_MS
    );
    let body: unknown = null;
    try {
      const text = await res.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch {
    return { status: null, body: null };
  }
}

/** Clear the session and tell _layout.tsx (it stops location and opens /phone). */
async function endSession(reason: SignedOutReason): Promise<void> {
  await clearSession();
  onSessionExpired?.(reason);
}

const sessionRecheck = createSessionRechecker({
  currentToken: () => peekSessionToken() ?? null,
  probe: probeSession,
  expiresAt: async () => (await getSession())?.expiresAt,
  endSession,
  bodySaysExpired,
});

/**
 * Sign out now, without a re-check. Kept for callers that already know the
 * login is gone; a 401 from a request should go through reportUnauthorized.
 */
export async function handleUnauthorized(reason: SignedOutReason = "expired"): Promise<void> {
  await endSession(reason);
}

/**
 * Handle a 401 for a request made with `token`, including ones NOT made
 * through apiFetch (the multipart document upload). Ignores a 401 for a
 * token that is no longer the active login; signs out at once when the
 * server says the session expired; otherwise re-checks the login in the
 * background (3 s, then 12 s) and signs out only if it keeps saying 401.
 * Returns the message to show the rider.
 */
export async function reportUnauthorized(token: string, body: unknown): Promise<string> {
  // The session may not be read into memory yet (cold start): read it, so a
  // 401 for the current login is not mistaken for a stale one.
  if (peekSessionToken() === undefined) await getSession().catch(() => null);
  const outcome = await sessionRecheck.onUnauthorized(token, body);
  if (outcome === "checking") return AUTH_CHECK_MESSAGE;
  if (outcome === "ended") return "Session expired";
  const b = body as { error?: unknown; message?: unknown } | null;
  return typeof b?.error === "string" ? b.error : typeof b?.message === "string" ? b.message : "Session expired";
}

export async function apiFetch<T = unknown>(
  path: string,
  options: FetchOptions = {},
  token?: string,
  // Default: retry idempotent GETs on 5xx/network failure (not after a
  // timeout, see lib/requestPolicy.ts); never auto-retry a mutating request.
  // A POST whose response was lost may already have been applied server-side
  // (OTP sent, offer accepted, delivery marked done), and re-sending it burns
  // rate limits / surfaces a false failure. Callers that know a mutation is
  // safe to repeat can pass `retries` explicitly (here or in options).
  retries?: number
): Promise<T> {
  const method = (options.method || "GET").toUpperCase();
  const { maxRetries, retryOnTimeout, timeoutMs } = resolveRetryPolicy(method, options, retries);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...options.headers,
  };

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const endpoint = `${API_BASE}${normalizedPath}`;

  const requestInfo: ApiRequestInfo = { method, path: normalizedPath, body: options.body };
  if (interceptor?.handle) {
    const local = await interceptor.handle(requestInfo);
    if (local !== undefined) return local as T;
  }

  // One id per call, the same on its retries: the backend logs it
  // (middleware/requestContext.ts), so one failure can be found again.
  const requestId = makeRequestId();
  headers["X-Request-Id"] = headers["X-Request-Id"] ?? requestId;
  const slowKey = slowLinkKey(method, normalizedPath);
  const attemptTimeout = slowLinks.attemptTimeout(slowKey, timeoutMs, options.slowLinkTimeoutMs);
  // The activity log (lib/diagnosticsLog.ts) gets one note per call, after
  // its retries, never one per attempt. Demo-order requests answered above
  // are not counted. A successful GET is only counted there, not logged.
  const callStartedAt = Date.now();
  const sentId = headers["X-Request-Id"];

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      await sleep(retryDelayMs(attempt));
    }

    const attemptStartedAt = Date.now();
    try {
      const { res, text } = await fetchTextWithTimeout(
        endpoint,
        {
          method,
          headers,
          body: options.body ? JSON.stringify(options.body) : undefined,
        },
        attemptTimeout
      );
      // Any answer that would have fitted in the short wait ends slow-link mode.
      slowLinks.noteAnswer(slowKey, timeoutMs, Date.now() - attemptStartedAt);

      let data: unknown = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { message: text };
        }
      }

      // Session check — but only when this request actually carried our
      // session token. Unauthenticated endpoints (send-otp / verify-otp) may
      // legitimately answer 401 for a wrong code, and that must not wipe
      // whatever session exists or fire the global logout handler.
      if (res.status === 401 && token) {
        const message = await reportUnauthorized(token, data);
        const err: any = new Error(message);
        err.status = 401;
        throw err;
      }

      if (!res.ok) {
        const errorPayload =
          typeof data === "object" && data !== null
            ? data
            : { message: "Request failed" };
        // Spread the body first, then set `status` so a body field named
        // "status" (common in API payloads) can't clobber the HTTP status the
        // retry logic below depends on.
        const err: any = Object.assign(
          new Error((errorPayload as any).error || (errorPayload as any).message || "Request failed"),
          { ...errorPayload, status: res.status }
        );
        // express-rate-limit always sends this on a 429 — exact seconds until
        // the window resets, so callers (e.g. the pickup-code/delivery-OTP
        // rate-limit UI) can show a real countdown instead of a static
        // "wait 3 minutes" the rider has no way to act on.
        if (res.status === 429) {
          const retryAfter = res.headers.get("Retry-After");
          if (retryAfter) err.retryAfterSeconds = Number(retryAfter);
        }
        // Failures the screens handle quietly → Sentry (once per endpoint +
        // status per 10 min, so a retried 5xx or a poller reports once). A
        // 401 here means a wrong OTP (no token sent); not a bug.
        if (res.status !== 401) {
          const payload = errorPayload as { code?: unknown; error_code?: unknown; requestId?: unknown };
          const code = payload.error_code ?? payload.code;
          reportRequestFailure({
            source: "api",
            method,
            url: normalizedPath,
            status: res.status,
            code: typeof code === "string" ? code : undefined,
            message: err.message,
            requestId: typeof payload.requestId === "string" ? payload.requestId : requestId,
          });
        }
        throw err;
      }

      if (token) sessionRecheck.noteAuthOk(token);
      noteRequest({ method, url: normalizedPath, status: res.status, ok: true, ms: Date.now() - callStartedAt, requestId: sentId });
      return (interceptor?.transform ? interceptor.transform(requestInfo, data) : data) as T;
    } catch (err: unknown) {
      lastError = err;
      const current = peekSessionToken();
      const tokenChanged = !!token && current !== undefined && current !== token;
      if (!shouldRetry(err, { attempt, maxRetries, retryOnTimeout, tokenChanged })) break;
    }
  }

  if (errorCode(lastError) === "TIMEOUT") slowLinks.noteTimeout(slowKey, options.slowLinkTimeoutMs);
  const failure = lastError as { status?: unknown; message?: unknown } | undefined;
  noteRequest({
    method,
    url: normalizedPath,
    status: typeof failure?.status === "number" ? failure.status : null,
    ok: false,
    ms: Date.now() - callStartedAt,
    error: typeof failure?.message === "string" ? failure.message : undefined,
    requestId: sentId,
  });
  throw lastError ?? timeoutError();
}
