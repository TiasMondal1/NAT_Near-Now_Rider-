/**
 * Plain-Node checks for lib/otpVerify.ts: verify is sent once more with the
 * same code after a try that got no answer, never after an HTTP answer; the
 * words, box clearing and Resend for each failure; send-otp's words; and the
 * "new user" registration check (ported from the shopkeeper's
 * __tests__/authFixes.test.tsx OTP cases).
 *
 *   node scripts/check-otp-verify.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import "./ts-resolve-hooks.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

// Loaded after the resolve hook: lib/otpVerify.ts imports ./requestPolicy without an extension.
const {
  CODE_USED_ERROR,
  describeVerifyFailure,
  registrationCheckFromError,
  RETRY_CODE_USED_ERROR,
  sendOtpErrorMessage,
  SERVER_ERROR,
  TIMEOUT_ERROR,
  VERIFY_ATTEMPT_TIMEOUTS_MS,
  VerifyAttemptsFailed,
  verifyOtpWithRetry,
  WRONG_CODE_ERROR,
} = await import("../lib/otpVerify.ts");
const { NETWORK_MESSAGE, TIMEOUT_MESSAGE } = await import("../lib/requestPolicy.ts");

const timeout = () => Object.assign(new Error(TIMEOUT_MESSAGE), { code: "TIMEOUT" });
const network = () => Object.assign(new Error(NETWORK_MESSAGE), { code: "NETWORK" });
const http = (status, body = {}) => Object.assign(new Error(body.error ?? "Request failed"), { ...body, status });

async function failureOf(promise) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof VerifyAttemptsFailed);
    return err;
  }
  assert.fail("expected the verify to fail");
}

test("verify that gets no answer is sent once more, with the same code, and signs in", async () => {
  const waits = [];
  const out = await verifyOtpWithRetry(async (timeoutMs) => {
    waits.push(timeoutMs);
    if (waits.length === 1) throw timeout();
    return { token: "t" };
  });
  assert.deepEqual(out, { res: { token: "t" }, retried: true });
  assert.deepEqual(waits, [...VERIFY_ATTEMPT_TIMEOUTS_MS], "12 s, then 15 s");
});

test("an HTTP answer (wrong code) is never sent again", async () => {
  let sends = 0;
  const err = await failureOf(
    verifyOtpWithRetry(async () => {
      sends++;
      throw http(400, { error: "Invalid OTP", status: "pending" });
    })
  );
  assert.equal(sends, 1);
  assert.equal(err.retried, false);
  assert.deepEqual(describeVerifyFailure(err.error, err.retried), {
    message: WRONG_CODE_ERROR,
    clearDigits: true,
    enableResend: false,
  });
});

test("gives up with the timeout message only after both tries get no answer; the code is kept", async () => {
  let sends = 0;
  const err = await failureOf(
    verifyOtpWithRetry(async () => {
      sends++;
      throw timeout();
    })
  );
  assert.equal(sends, 2);
  assert.equal(err.retried, true);
  assert.deepEqual(describeVerifyFailure(err.error, err.retried), {
    message: TIMEOUT_ERROR,
    clearDigits: false,
    enableResend: true,
  });
});

test("a used-up code (Twilio 20404 / 60202) says so and enables Resend", async () => {
  for (const code of ["20404", "60202"]) {
    const f = describeVerifyFailure(http(404, { error: "Could not verify the OTP", code }), false);
    assert.deepEqual(f, { message: CODE_USED_ERROR, clearDigits: true, enableResend: true });
  }
});

test("a code used up by a first try that got no answer points to Resend", async () => {
  let sends = 0;
  const err = await failureOf(
    verifyOtpWithRetry(async () => {
      sends++;
      if (sends === 1) throw network();
      throw http(404, { code: "20404" });
    })
  );
  assert.equal(err.retried, true);
  assert.equal(describeVerifyFailure(err.error, err.retried).message, RETRY_CODE_USED_ERROR);
});

test("a 5xx keeps the code and enables Resend; a 403 shows the server's sentence", () => {
  assert.deepEqual(describeVerifyFailure(http(500, { error: "Could not complete login" }), false), {
    message: SERVER_ERROR,
    clearDigits: false,
    enableResend: true,
  });
  assert.deepEqual(describeVerifyFailure(http(403, { error: "This account has been suspended." }), false), {
    message: "This account has been suspended.",
    clearDigits: false,
    enableResend: false,
  });
});

test("no connection on the first try only: plain words, Resend not forced", () => {
  assert.deepEqual(describeVerifyFailure(network(), false), {
    message: NETWORK_MESSAGE,
    clearDigits: false,
    enableResend: false,
  });
  assert.equal(describeVerifyFailure(network(), true).enableResend, true);
});

test("send-otp failure words", () => {
  assert.equal(sendOtpErrorMessage(timeout()), TIMEOUT_MESSAGE);
  assert.equal(sendOtpErrorMessage(http(400, { error: "Phone number is required" })), "Phone number is required");
  assert.match(sendOtpErrorMessage(http(503, { error: "OTP service not configured" })), /right now/);
});

test("the new-user registration check: unknown never opens signup", () => {
  assert.equal(registrationCheckFromError(timeout()), "unknown");
  assert.equal(registrationCheckFromError(network()), "unknown");
  assert.equal(registrationCheckFromError(http(502)), "unknown");
  assert.equal(registrationCheckFromError(http(401, { error: "Invalid or expired token" })), "not_registered");
});
