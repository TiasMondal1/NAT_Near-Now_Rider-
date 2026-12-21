/**
 * Plain-Node checks for lib/riderOnlineRules.ts: the Go online / Go offline
 * toggle's bounded attempts, the read-back of the real status, and the words
 * the rider reads (ported from the shopkeeper's __tests__/storeOnline.test.ts).
 *
 *   node scripts/check-rider-online.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRefusal,
  ONLINE_STATUS_CHECK_MS,
  ONLINE_TOGGLE_ATTEMPT_MS,
  ONLINE_TOGGLE_RETRY_PAUSE_MS,
  ONLINE_TOGGLE_SLOW_MS,
  onlineToggleFailureMessage,
  onlineToggleProgressText,
  runOnlineToggle,
} from "../lib/riderOnlineRules.ts";

const timeout = () => Object.assign(new Error("No answer from Near & Now."), { code: "TIMEOUT" });
const httpError = (status, error) => Object.assign(new Error(error), { status, error });

/**
 * A fake clock: delay() and the slow timer advance `now`, a send/read that
 * "times out" adds its own timeout, so the total wait can be measured.
 */
function harness({ sends = [], readValue = null } = {}) {
  const calls = { send: [], read: [], stages: [] };
  let now = 0;
  const timers = [];
  const fireDue = () => {
    for (const t of timers) {
      if (!t.fired && !t.cleared && t.at <= now) {
        t.fired = true;
        t.fn();
      }
    }
  };
  const deps = {
    send: async (target, timeoutMs) => {
      calls.send.push({ target, timeoutMs });
      const next = sends.shift() ?? "ok";
      if (next === "ok") {
        now += 300;
        fireDue();
        return { success: true };
      }
      if (next === "timeout") {
        now += timeoutMs;
        fireDue();
        throw timeout();
      }
      now += 300;
      fireDue();
      throw next;
    },
    read: async (timeoutMs) => {
      calls.read.push(timeoutMs);
      if (readValue === "timeout") {
        now += timeoutMs;
        return null;
      }
      now += 200;
      return readValue;
    },
    onProgress: (stage) => calls.stages.push(stage),
    delay: async (ms) => {
      now += ms;
      fireDue();
    },
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, fired: false, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      t.cleared = true;
    },
  };
  return { deps, calls, elapsed: () => now };
}

test("one bounded PATCH; success when the server answers", async () => {
  const h = harness();
  const res = await runOnlineToggle(true, h.deps);
  assert.deepEqual(res, { ok: true, isOnline: true });
  assert.equal(h.calls.send.length, 1);
  assert.equal(h.calls.send[0].timeoutMs, ONLINE_TOGGLE_ATTEMPT_MS);
  assert.equal(h.calls.read.length, 0, "no read-back after a clear answer");
  assert.deepEqual(h.calls.stages, [], "no progress line for a quick answer");
});

test("the PATCH is sent once more when the first gets no answer", async () => {
  const h = harness({ sends: ["timeout", "ok"] });
  const res = await runOnlineToggle(false, h.deps);
  assert.deepEqual(res, { ok: true, isOnline: false });
  assert.equal(h.calls.send.length, 2);
  assert.ok(h.calls.stages.includes("retrying"));
});

test("both attempts fail: the status is read back; a change that landed is a success", async () => {
  const h = harness({ sends: ["timeout", "timeout"], readValue: true });
  const res = await runOnlineToggle(true, h.deps);
  assert.deepEqual(res, { ok: true, isOnline: true });
  assert.deepEqual(h.calls.read, [ONLINE_STATUS_CHECK_MS]);
  assert.equal(h.calls.stages.at(-1), "checking");
});

test("read-back shows nothing changed: says the rider is still offline", async () => {
  const h = harness({ sends: [httpError(503, "Could not update the status"), "timeout"], readValue: false });
  const res = await runOnlineToggle(true, h.deps);
  assert.equal(res.ok, false);
  assert.equal(res.isOnline, false);
  assert.equal(res.refused, false);
  assert.match(res.message, /^You're still offline\./);
});

test("read-back fails too: says it can't tell", async () => {
  const h = harness({ sends: ["timeout", "timeout"], readValue: "timeout" });
  const res = await runOnlineToggle(false, h.deps);
  assert.equal(res.ok, false);
  assert.equal(res.isOnline, null);
  assert.match(res.message, /can't tell if you went offline/);
});

test("a refusal (4xx) is final: no retry, no read-back, the server's words", async () => {
  const h = harness({ sends: [httpError(403, "Your account is not yet approved by admin.")] });
  const res = await runOnlineToggle(true, h.deps);
  assert.equal(h.calls.send.length, 1);
  assert.equal(h.calls.read.length, 0);
  assert.deepEqual(res, {
    ok: false,
    refused: true,
    isOnline: false,
    message: "You're still offline. Your account is not yet approved by admin.",
  });
});

test("a 401 (login being re-checked) is not a refusal: retried and read back", async () => {
  assert.equal(isRefusal(httpError(401, "x")), false);
  assert.equal(isRefusal(httpError(429, "x")), false);
  assert.equal(isRefusal(httpError(400, "x")), true);
  assert.equal(isRefusal(timeout()), false);
  const h = harness({ sends: [httpError(401, "x"), httpError(401, "x")], readValue: null });
  const res = await runOnlineToggle(true, h.deps);
  assert.equal(h.calls.send.length, 2);
  assert.equal(h.calls.read.length, 1);
  assert.equal(res.ok, false);
});

test("a server error's own words are passed on after the read-back", async () => {
  const h = harness({ sends: [httpError(500, "Platform closed"), httpError(500, "Platform closed")], readValue: false });
  const res = await runOnlineToggle(true, h.deps);
  assert.equal(res.message, "You're still offline. Platform closed.");
});

test("'slow' after 5 s without an answer; nothing for a quick one", async () => {
  const quick = harness();
  await runOnlineToggle(true, quick.deps);
  assert.deepEqual(quick.calls.stages, []);
  const slow = harness({ sends: ["timeout", "ok"] });
  await runOnlineToggle(true, slow.deps);
  assert.equal(slow.calls.stages[0], "slow");
  assert.ok(ONLINE_TOGGLE_SLOW_MS < ONLINE_TOGGLE_ATTEMPT_MS);
});

test("finishes within about 27 s even when nothing ever answers", async () => {
  const h = harness({ sends: ["timeout", "timeout"], readValue: "timeout" });
  await runOnlineToggle(true, h.deps);
  const budget = 2 * ONLINE_TOGGLE_ATTEMPT_MS + ONLINE_TOGGLE_RETRY_PAUSE_MS + ONLINE_STATUS_CHECK_MS;
  assert.equal(h.elapsed(), budget);
  assert.ok(budget <= 27_000);
});

test("attempts: 1 (logout) sends once, then reads back", async () => {
  const h = harness({ sends: ["timeout"], readValue: false });
  const res = await runOnlineToggle(false, { ...h.deps, attempts: 1 });
  assert.equal(h.calls.send.length, 1);
  assert.deepEqual(res, { ok: true, isOnline: false });
});

test("a full stop is added to a server message only when it has none", () => {
  assert.equal(onlineToggleFailureMessage(true, false, "Nope"), "You're still offline. Nope.");
  assert.equal(onlineToggleFailureMessage(false, true, "Nope!"), "You're still online. Nope!");
  assert.match(onlineToggleFailureMessage(true, false), /didn't answer/);
});

test("every stage has a progress line", () => {
  for (const stage of ["slow", "retrying", "checking"]) {
    assert.ok(onlineToggleProgressText(stage).length > 0);
  }
});
