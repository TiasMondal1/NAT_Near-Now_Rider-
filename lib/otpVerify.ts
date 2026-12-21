/**
 * OTP verify and send rules for app/otp.tsx and app/phone.tsx. No React
 * Native imports, so scripts/check-otp-verify.mjs tests it in plain Node.
 *
 * Ported from the shopkeeper's app/otp.tsx (near-now-store_owner 8fe424c).
 * First-login verify hung: a connection went quiet while the rider waited for
 * the SMS, the one 15 s verify try failed on it, and the code was cleared
 * even when it was still good. Now a try that gets no answer is sent once
 * more with the same code (the OkHttp plugin puts it on a fresh connection).
 * The server checks the code every time, so login is no weaker.
 */
import { errorCode, isUnsureFailure, NETWORK_MESSAGE, type RequestOptions } from "./requestPolicy";

/** Wait for each verify try: a quick first try, then a longer second one. */
export const VERIFY_ATTEMPT_TIMEOUTS_MS: readonly number[] = [12_000, 15_000];
/** Send-otp is never re-sent on its own (SMS cost, rate limit), so it gets one longer wait. */
export const SEND_OTP_TIMEOUT_MS = 20_000;
/**
 * Bounded reads right after login (registration check, verification route):
 * one quick retry on a fast failure only. Each used to be a default GET
 * (about 47 s worst case), one after the other: a 2 min spinner after the
 * code was already accepted.
 */
export const POST_LOGIN_REQUEST: Readonly<RequestOptions> = Object.freeze({
  timeoutMs: 12_000,
  retries: 1,
  retryOnTimeout: false,
});

export const WRONG_CODE_ERROR = "That code didn't work. Check it and try again.";
// The server may have used up the code before the app stopped waiting, so
// these also point to a new code (Resend is enabled at once).
export const TIMEOUT_ERROR = "The server took too long to respond. Try again. If it still fails, tap Resend code for a new one.";
export const SERVER_ERROR = "Something went wrong. Try again. If it still fails, tap Resend code for a new one.";
export const CODE_USED_ERROR = "This code has expired or was already used. Tap Resend code to get a new one.";
/** After a first try that got no answer: that try may have used the code up. */
export const RETRY_CODE_USED_ERROR = "The connection dropped while checking your code. Tap Resend code to get a new one.";
export const GENERIC_ERROR = "Something went wrong. Try again.";
export const STILL_UNREACHABLE = "Still can't reach Near & Now. Check your internet and try again.";

/**
 * Twilio Verify codes the backend passes on in `code` (utils/httpError.ts):
 * 20404 = no such check any more (used or expired), 60202 = too many checks.
 * The older string codes are kept for a backend that sends them.
 */
const CODE_USED_UP = new Set(["20404", "60202", "OTP_EXPIRED", "MAX_ATTEMPTS_EXCEEDED"]);

// Plain fields, not constructor parameter properties: Node's type stripping
// (scripts/check-otp-verify.mjs) cannot run those.
export class VerifyAttemptsFailed extends Error {
  /** The last attempt's error (apiFetch's, with status / code / error). */
  readonly error: unknown;
  /** A repeat with the same code was sent after a try got no answer. */
  readonly retried: boolean;
  constructor(error: unknown, retried: boolean) {
    super((error as { message?: string } | null)?.message ?? "Verify failed");
    this.name = "VerifyAttemptsFailed";
    this.error = error;
    this.retried = retried;
  }
}

/**
 * Send the verify request (`send(timeoutMs)`, no automatic retries inside)
 * up to once per entry in `timeouts`. Only a try that got no answer
 * (TIMEOUT / NETWORK) is repeated; an HTTP answer ends it at once. Throws
 * VerifyAttemptsFailed with the last error and whether a repeat was sent.
 */
export async function verifyOtpWithRetry<T>(
  send: (timeoutMs: number) => Promise<T>,
  timeouts: readonly number[] = VERIFY_ATTEMPT_TIMEOUTS_MS
): Promise<{ res: T; retried: boolean }> {
  let retried = false;
  for (let attempt = 0; attempt < timeouts.length; attempt++) {
    try {
      return { res: await send(timeouts[attempt]), retried };
    } catch (err) {
      if (!isUnsureFailure(err) || attempt === timeouts.length - 1) throw new VerifyAttemptsFailed(err, retried);
      retried = true;
    }
  }
  throw new VerifyAttemptsFailed(new Error("No verify attempts"), retried);
}

export type VerifyFailure = {
  message: string;
  /** The code itself was rejected: clear the boxes for a retype. */
  clearDigits: boolean;
  /** A new code is needed (or may be): end the Resend countdown now. */
  enableResend: boolean;
};

function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
}

function serverText(err: unknown): string | undefined {
  const e = err as { error?: unknown; message?: unknown } | null;
  if (typeof e?.error === "string" && e.error.trim()) return e.error;
  if (typeof e?.message === "string" && e.message.trim()) return e.message;
  return undefined;
}

/** What the rider reads after verify failed, and what happens to the boxes and Resend. */
export function describeVerifyFailure(err: unknown, retried: boolean): VerifyFailure {
  const e = err as { code?: unknown; error?: unknown } | null;
  const code = e?.code !== undefined ? String(e.code) : "";
  if (CODE_USED_UP.has(code) || (typeof e?.error === "string" && CODE_USED_UP.has(e.error))) {
    return { message: retried ? RETRY_CODE_USED_ERROR : CODE_USED_ERROR, clearDigits: true, enableResend: true };
  }
  // No answer: the code may still be good, so keep it for another tap.
  const noAnswer = errorCode(err);
  if (noAnswer === "TIMEOUT") return { message: TIMEOUT_ERROR, clearDigits: false, enableResend: true };
  if (noAnswer === "NETWORK") {
    // A first try that timed out may have used the code; then say so.
    return retried
      ? { message: `${NETWORK_MESSAGE} If it still fails, tap Resend code for a new one.`, clearDigits: false, enableResend: true }
      : { message: NETWORK_MESSAGE, clearDigits: false, enableResend: false };
  }
  const status = statusOf(err);
  if (status === 400 || status === 401 || e?.error === "INVALID_OTP") {
    return { message: WRONG_CODE_ERROR, clearDigits: true, enableResend: false };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    // Suspended account, rate limit…: the server's own sentence.
    return { message: serverText(err) ?? GENERIC_ERROR, clearDigits: false, enableResend: false };
  }
  if (status !== undefined && status >= 500) return { message: SERVER_ERROR, clearDigits: false, enableResend: true };
  return { message: GENERIC_ERROR, clearDigits: false, enableResend: false };
}

/** Send-otp failure text: plain words for no answer and for 5xx, the server's sentence for a 4xx. */
export function sendOtpErrorMessage(err: unknown): string {
  if (isUnsureFailure(err)) return serverText(err) ?? NETWORK_MESSAGE;
  const status = statusOf(err);
  if (status !== undefined && status >= 400 && status < 500) return serverText(err) ?? "Couldn't send the code. Try again.";
  return "Couldn't send the code right now. Try again in a moment.";
}

export type RegistrationCheck = "registered" | "not_registered" | "unknown";

/**
 * The "new user" flow's check after verify: does this token belong to a
 * registered rider? A clean answer decides. No answer or a 5xx is unknown,
 * and must not open signup for a rider who is already registered (a dead
 * end). A 401 is a real answer here: the token was issued a moment ago, and
 * requireRider answers 401 when no rider row carries it, i.e. the account
 * was never finished, so signup is the way on.
 */
export function registrationCheckFromError(err: unknown): RegistrationCheck {
  const status = statusOf(err);
  if (status === 401) return "not_registered";
  if (status !== undefined && status >= 400 && status < 500) return "not_registered";
  return "unknown";
}
