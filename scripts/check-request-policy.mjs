/**
 * Plain-Node checks for the network core behind constants/api.ts:
 * lib/requestPolicy.ts (timeouts, retries, slow-link mode, plain messages),
 * lib/sessionRecheck.ts (a 401 is re-checked before signing out) and
 * lib/sharedRequest.ts (concurrent profile / verification reads share one
 * request). Cases follow the shopkeeper's api-client tests (8fe424c, a2b63d1).
 *
 *   node scripts/check-request-policy.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import "./ts-resolve-hooks.mjs";
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const policy = await import("../lib/requestPolicy.ts");
const { createSessionRechecker, SESSION_RECHECK_DELAYS_MS, NEAR_EXPIRY_MS } = await import("../lib/sessionRecheck.ts");
const { createSharedRequest } = await import("../lib/sharedRequest.ts");
const {
  ANSWER_REQUEST,
  AUTH_CHECK_MESSAGE,
  DEFAULT_TIMEOUT_MS,
  NETWORK_MESSAGE,
  POLL_REQUEST,
  TIMEOUT_MESSAGE,
  bodySaysExpired,
  createSlowLinkTracker,
  isAnswerUnknown,
  isUnsureFailure,
  makeRequestId,
  plainErrorMessage,
  resolveRetryPolicy,
  retryDelayMs,
  shouldRetry,
  slowLinkKey,
  timeoutError,
  toRequestError,
  withTimeout,
} = policy;

// ── requestPolicy ────────────────────────────────────────────────────────────

test("defaults stay backwards compatible: GET 2 retries, mutations 0, 15 s per attempt", () => {
  assert.deepEqual(resolveRetryPolicy("GET"), { maxRetries: 2, retryOnTimeout: false, timeoutMs: DEFAULT_TIMEOUT_MS });
  assert.deepEqual(resolveRetryPolicy("post"), { maxRetries: 0, retryOnTimeout: true, timeoutMs: 15_000 });
  // The old positional `retries` argument still wins.
  assert.equal(resolveRetryPolicy("GET", {}, 0).maxRetries, 0);
  assert.equal(resolveRetryPolicy("GET", POLL_REQUEST, 0).maxRetries, 0);
  assert.equal(resolveRetryPolicy("GET", POLL_REQUEST).maxRetries, 1);
  assert.equal(resolveRetryPolicy("POST", ANSWER_REQUEST).maxRetries, 0);
});

test("a plain GET waits once after a timeout (not 47 s), but still retries a fast failure", () => {
  const { maxRetries, retryOnTimeout } = resolveRetryPolicy("GET");
  assert.equal(shouldRetry(timeoutError(), { attempt: 0, maxRetries, retryOnTimeout }), false);
  assert.equal(shouldRetry(Object.assign(new Error("x"), { status: 503 }), { attempt: 0, maxRetries, retryOnTimeout }), true);
  assert.equal(shouldRetry(toRequestError(new TypeError("Network request failed")), { attempt: 1, maxRetries, retryOnTimeout }), true);
  assert.equal(shouldRetry(Object.assign(new Error("x"), { status: 503 }), { attempt: 2, maxRetries, retryOnTimeout }), false, "budget used");
});

test("never retries a 4xx, a POST by default, or once the session token changed", () => {
  assert.equal(shouldRetry(Object.assign(new Error("x"), { status: 409 }), { attempt: 0, maxRetries: 2, retryOnTimeout: true }), false);
  const post = resolveRetryPolicy("POST");
  assert.equal(shouldRetry(Object.assign(new Error("x"), { status: 503 }), { attempt: 0, ...post }), false);
  assert.equal(shouldRetry(Object.assign(new Error("x"), { status: 503 }), { attempt: 0, maxRetries: 2, retryOnTimeout: true, tokenChanged: true }), false);
});

test("backoff: 500 ms then 1500 ms", () => {
  assert.equal(retryDelayMs(1), 500);
  assert.equal(retryDelayMs(2), 1500);
});

test("POLL_REQUEST: 12 s, one quick retry, no retry after a timeout, 30 s slow-link", () => {
  assert.deepEqual({ ...POLL_REQUEST }, { timeoutMs: 12_000, retries: 1, retryOnTimeout: false, slowLinkTimeoutMs: 30_000 });
  assert.ok(Object.isFrozen(POLL_REQUEST) && Object.isFrozen(ANSWER_REQUEST), "presets can't be changed by a caller");
});

test("slow-link mode: after a timeout the endpoint waits 30 s until an answer comes within 12 s again", () => {
  const t = createSlowLinkTracker();
  const key = slowLinkKey("get", "/delivery-partner/available-orders?x=1");
  assert.equal(key, "GET /delivery-partner/available-orders");
  assert.equal(t.attemptTimeout(key, 12_000, 30_000), 12_000);
  t.noteTimeout(key, 30_000);
  assert.equal(t.attemptTimeout(key, 12_000, 30_000), 30_000);
  // A slow answer (15 s) keeps the long wait: clearing it made every other poll time out.
  t.noteAnswer(key, 12_000, 15_000);
  assert.equal(t.attemptTimeout(key, 12_000, 30_000), 30_000);
  t.noteAnswer(key, 12_000, 800);
  assert.equal(t.attemptTimeout(key, 12_000, 30_000), 12_000);
  // A call without slowLinkTimeoutMs neither enters nor uses the mode.
  t.noteTimeout(key, undefined);
  assert.equal(t.has(key), false);
  t.noteTimeout(key, 30_000);
  assert.equal(t.attemptTimeout(key, 12_000, undefined), 12_000);
});

test("plain words with TIMEOUT / NETWORK codes instead of 'Aborted' / 'Network request failed'", () => {
  const abort = Object.assign(new Error("Aborted"), { name: "AbortError" });
  const timeout = toRequestError(abort);
  assert.equal(timeout.message, TIMEOUT_MESSAGE);
  assert.equal(timeout.code, "TIMEOUT");
  const offline = toRequestError(new TypeError("Network request failed"));
  assert.equal(offline.message, NETWORK_MESSAGE);
  assert.equal(offline.code, "NETWORK");
  assert.ok(isUnsureFailure(timeout) && isUnsureFailure(offline));
  // An HTTP answer keeps the server's words and is not "unsure".
  const http = Object.assign(new Error("Order must be picked up first"), { status: 400 });
  assert.equal(toRequestError(http), http);
  assert.equal(isUnsureFailure(http), false);
  assert.equal(plainErrorMessage(new TypeError("Network request failed"), "x"), NETWORK_MESSAGE);
  assert.equal(plainErrorMessage({ error: "Bad UPI" }, "x"), "Bad UPI");
  assert.equal(plainErrorMessage(null, "fallback"), "fallback");
  assert.match(TIMEOUT_MESSAGE, /Near & Now/);
});

test("a verification read: network, timeout, 5xx and 401 are unknown; other 4xx are real answers", () => {
  assert.equal(isAnswerUnknown(toRequestError(new TypeError("Network request failed"))), true);
  assert.equal(isAnswerUnknown(Object.assign(new Error("Aborted"), { name: "AbortError" })), true);
  assert.equal(isAnswerUnknown(Object.assign(new Error("Bad gateway"), { status: 502 })), true);
  // One 401 is re-checked, not a sign-out: the gate must not read it as "not verified".
  assert.equal(isAnswerUnknown(Object.assign(new Error(AUTH_CHECK_MESSAGE), { status: 401 })), true);
  assert.equal(isAnswerUnknown(Object.assign(new Error("Not found"), { status: 404 })), false);
  assert.equal(isAnswerUnknown(Object.assign(new Error("Forbidden"), { status: 403 })), false);
  assert.equal(isAnswerUnknown(null), true);
});

test("request ids are short, random and URL-safe", () => {
  const a = makeRequestId();
  const b = makeRequestId();
  assert.match(a, /^[a-z0-9]{10,16}$/);
  assert.notEqual(a, b);
});

test("only the backend's 'Session expired' wording counts as a final 401", () => {
  assert.equal(bodySaysExpired({ error: "Session expired — please log in again" }), true);
  assert.equal(bodySaysExpired({ error: "Invalid or expired token" }), false);
  assert.equal(bodySaysExpired(null), false);
});

test("withTimeout: rejects with a TIMEOUT error and aborts; a quick answer clears the timer", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let aborted = false;
    const slow = withTimeout(new Promise(() => {}), 1000, { message: "No answer", onTimeout: () => { aborted = true; } });
    mock.timers.tick(1000);
    await assert.rejects(slow, (e) => e.code === "TIMEOUT" && e.message === "No answer");
    assert.equal(aborted, true);
    assert.equal(await withTimeout(Promise.resolve(7), 1000), 7);
  } finally {
    mock.timers.reset();
  }
});

// ── sessionRecheck ───────────────────────────────────────────────────────────

function rechecker({ probes = [], current = "t1", expiresAt = Date.now() + 10 * NEAR_EXPIRY_MS } = {}) {
  const state = { current, ended: [], probed: 0, waits: [] };
  let clock = 1_000;
  const r = createSessionRechecker({
    currentToken: () => state.current,
    probe: async () => {
      state.probed++;
      return probes.shift() ?? { status: null, body: null };
    },
    expiresAt: async () => expiresAt,
    endSession: async (reason) => {
      state.ended.push(reason);
      state.current = null;
    },
    bodySaysExpired,
    delay: async (ms) => {
      state.waits.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  return { r, state };
}

test("a 401 for a token that is no longer the active login is ignored", async () => {
  const { r, state } = rechecker({ current: "new-login" });
  assert.equal(await r.onUnauthorized("old-login", { error: "Invalid or expired token" }), "ignored");
  const none = rechecker({ current: null });
  assert.equal(await none.r.onUnauthorized("t1", {}), "ignored", "no session at all (phone/OTP screens)");
  assert.deepEqual(state.ended, []);
});

test("'Session expired' signs out at once with reason expired", async () => {
  const { r, state } = rechecker();
  assert.equal(await r.onUnauthorized("t1", { error: "Session expired — please log in again" }), "ended");
  assert.deepEqual(state.ended, ["expired"]);
  assert.equal(state.probed, 0);
});

test("any other 401 is re-checked after 3 s and 12 s; signs out only if both answers are 401", async () => {
  const { r, state } = rechecker({ probes: [{ status: 401, body: {} }, { status: 401, body: {} }] });
  assert.equal(await r.onUnauthorized("t1", { error: "Invalid or expired token" }), "checking");
  await r.pending();
  assert.deepEqual(state.waits, SESSION_RECHECK_DELAYS_MS);
  assert.equal(state.probed, 2);
  assert.deepEqual(state.ended, ["elsewhere"]);
});

test("a database blip (one 401, then 200 / 5xx / no answer) keeps the session", async () => {
  for (const second of [{ status: 200, body: {} }, { status: 503, body: {} }, { status: null, body: null }]) {
    const { r, state } = rechecker({ probes: [{ status: 401, body: {} }, second] });
    await r.onUnauthorized("t1", {});
    await r.pending();
    assert.deepEqual(state.ended, [], `kept after ${second.status}`);
  }
  const first200 = rechecker({ probes: [{ status: 200, body: {} }] });
  await first200.r.onUnauthorized("t1", {});
  await first200.r.pending();
  assert.equal(first200.state.probed, 1, "stops after the first good answer");
  assert.deepEqual(first200.state.ended, []);
});

test("a 2xx for the same token while the check runs keeps the session", async () => {
  const { r, state } = rechecker({ probes: [{ status: 401, body: {} }, { status: 401, body: {} }] });
  await r.onUnauthorized("t1", {});
  r.noteAuthOk("t1");
  await r.pending();
  assert.deepEqual(state.ended, []);
});

test("several 401s share one check; a probe saying 'Session expired' or a near expiry reports expired", async () => {
  const { r, state } = rechecker({ probes: [{ status: 401, body: { error: "Session expired" } }] });
  await r.onUnauthorized("t1", {});
  await r.onUnauthorized("t1", {});
  await r.pending();
  assert.equal(state.probed, 1);
  assert.deepEqual(state.ended, ["expired"]);

  const near = rechecker({ probes: [{ status: 401, body: {} }, { status: 401, body: {} }], expiresAt: 1_000 + 60_000 });
  await near.r.onUnauthorized("t1", {});
  await near.r.pending();
  assert.deepEqual(near.state.ended, ["expired"]);
});

test("signing in as someone else during the check cancels it", async () => {
  const { r, state } = rechecker({ probes: [{ status: 401, body: {} }, { status: 401, body: {} }] });
  await r.onUnauthorized("t1", {});
  state.current = "t2";
  await r.pending();
  assert.deepEqual(state.ended, []);
  assert.ok(state.probed <= 1, "no probe after the switch");
  assert.match(AUTH_CHECK_MESSAGE, /Couldn't confirm your login/);
});

// ── sharedRequest ────────────────────────────────────────────────────────────

function deferredFetcher() {
  const calls = [];
  const fetcher = (key) =>
    new Promise((resolve, reject) => {
      calls.push({ key, resolve, reject });
    });
  return { calls, fetcher };
}

test("concurrent callers with the same token share one request; another token gets its own", async () => {
  const { calls, fetcher } = deferredFetcher();
  const shared = createSharedRequest(fetcher);
  const a = shared.get("t1");
  const b = shared.get("t1");
  const c = shared.get("t2");
  assert.equal(calls.length, 2);
  calls[0].resolve("p1");
  calls[1].resolve("p2");
  assert.deepEqual(await Promise.all([a, b, c]), ["p1", "p1", "p2"]);
});

test("short reuse of the last answer; startedAfter never reuses an answer sent before a change", async () => {
  let clock = 0;
  const { calls, fetcher } = deferredFetcher();
  const shared = createSharedRequest(fetcher, { reuseMs: 5_000, now: () => clock });
  const first = shared.get("t1");
  calls[0].resolve("old");
  await first;
  clock = 2_000;
  assert.equal(await shared.get("t1"), "old", "reused within 5 s");
  assert.equal(calls.length, 1);
  const fresh = shared.get("t1", { startedAfter: clock });
  assert.equal(calls.length, 2, "a forced read asks again");
  calls[1].resolve("new");
  assert.equal(await fresh, "new");
  clock = 8_000;
  void shared.get("t1");
  assert.equal(calls.length, 3, "expired reuse asks again");
});

test("a failed request is not cached and the next caller asks again", async () => {
  const { calls, fetcher } = deferredFetcher();
  const shared = createSharedRequest(fetcher, { reuseMs: 5_000 });
  const p = shared.get("t1");
  calls[0].reject(new Error("offline"));
  await assert.rejects(p);
  void shared.get("t1");
  assert.equal(calls.length, 2);
});
