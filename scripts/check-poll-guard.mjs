/**
 * Plain-Node checks for lib/pollGuard.ts: the skip-while-pending rule every
 * poll uses (lib/useSmartPoll.ts, lib/useRiderOrderPolling.ts), and the
 * newest-wins sender for location fixes (lib/locationSender.ts). Cases follow
 * the shopkeeper's useSmartPoll tests (8fe424c, a2b63d1).
 *
 *   node scripts/check-poll-guard.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPollRunner, createLatestOnlySender, POLL_STUCK_AFTER_MS } from "../lib/pollGuard.ts";

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** A poll call that stays pending until released. */
function pendingCalls() {
  const calls = [];
  const call = () =>
    new Promise((resolve, reject) => {
      calls.push({ resolve, reject });
    });
  return { calls, call };
}

test("a tick while the last call is pending is skipped, then run once as soon as it settles", async () => {
  const { calls, call } = pendingCalls();
  const runner = createPollRunner({ call });
  runner.run();
  runner.run();
  runner.run();
  assert.equal(calls.length, 1, "one request waiting at most");
  assert.equal(runner.isPending(), true);
  calls[0].resolve();
  await flush();
  assert.equal(calls.length, 2, "one catch-up run, not two");
  calls[1].resolve();
  await flush();
  assert.equal(calls.length, 2, "nothing more without a tick");
  assert.equal(runner.isPending(), false);
});

test("a failed call releases the poll too", async () => {
  const { calls, call } = pendingCalls();
  const runner = createPollRunner({ call });
  runner.run();
  runner.run();
  calls[0].reject(new Error("timeout"));
  await flush();
  assert.equal(calls.length, 2);
});

test("a call stuck for 60 s no longer blocks the poll", async () => {
  let clock = 0;
  const { calls, call } = pendingCalls();
  const runner = createPollRunner({ call, now: () => clock });
  runner.run();
  clock = POLL_STUCK_AFTER_MS - 1;
  runner.run();
  assert.equal(calls.length, 1);
  clock = POLL_STUCK_AFTER_MS;
  runner.run();
  assert.equal(calls.length, 2, "stuck call is passed over");
  // The old call settling late must not clear the newer call's pending state.
  calls[0].resolve();
  await flush();
  assert.equal(runner.isPending(), true);
  assert.equal(POLL_STUCK_AFTER_MS, 60_000);
});

test("force runs even while a call is pending (return to the foreground)", () => {
  const { calls, call } = pendingCalls();
  const runner = createPollRunner({ call });
  runner.run();
  runner.run(true);
  assert.equal(calls.length, 2);
});

test("no catch-up run once the poll stopped (unmounted, disabled, background)", async () => {
  let live = true;
  const { calls, call } = pendingCalls();
  const runner = createPollRunner({ call, canCatchUp: () => live });
  runner.run();
  runner.run();
  live = false;
  calls[0].resolve();
  await flush();
  assert.equal(calls.length, 1);
});

test("a synchronous callback (no promise) runs on every tick, and a throwing one does not stop the poll", () => {
  let n = 0;
  const runner = createPollRunner({ call: () => { n++; } });
  runner.run();
  runner.run();
  assert.equal(n, 2);
  let thrown = 0;
  const throwing = createPollRunner({ call: () => { thrown++; throw new Error("boom"); } });
  throwing.run();
  throwing.run();
  assert.equal(thrown, 2);
});

test("location sender: one POST open at a time, the newest waiting fix goes next, in-between fixes are dropped", async () => {
  const sent = [];
  const waiting = [];
  const sender = createLatestOnlySender((fix) => {
    sent.push(fix);
    return new Promise((resolve) => waiting.push(resolve));
  });
  const first = sender.push(1);
  void sender.push(2);
  void sender.push(3);
  assert.deepEqual(sent, [1], "only one request open");
  assert.equal(sender.isSending(), true);
  waiting.shift()();
  await flush();
  assert.deepEqual(sent, [1, 3], "fix 2 was replaced by the newer fix 3");
  waiting.shift()();
  await first;
  assert.equal(sender.isSending(), false);
  void sender.push(4);
  assert.deepEqual(sent, [1, 3, 4], "idle again: the next fix goes at once");
  waiting.shift()();
  await flush();
});

test("location sender: a failed send does not stop the next one, and push never rejects", async () => {
  const sent = [];
  let fail = true;
  const sender = createLatestOnlySender(async (fix) => {
    sent.push(fix);
    if (fail) throw new Error("offline");
  });
  await sender.push("a");
  fail = false;
  await sender.push("b");
  assert.deepEqual(sent, ["a", "b"]);
});

test("location sender: a send stuck past stuckAfterMs is let go, the next fix goes at once, and the late answer sends nothing twice", async () => {
  let clock = 0;
  const sent = [];
  const waiting = [];
  const sender = createLatestOnlySender(
    (fix) => {
      sent.push(fix);
      return new Promise((resolve) => waiting.push(resolve));
    },
    { stuckAfterMs: 20_000, now: () => clock }
  );
  void sender.push(1);
  clock = 19_999;
  void sender.push(2);
  assert.deepEqual(sent, [1], "not stuck yet: fix 2 waits");
  clock = 20_000;
  const fresh = sender.push(3);
  assert.deepEqual(sent, [1, 3], "stuck: the newest fix goes without waiting for fix 1");
  waiting[0](); // the stuck send finally settles
  await flush();
  assert.deepEqual(sent, [1, 3], "the let-go drain does not send again");
  assert.equal(sender.isSending(), true, "fix 3 is still open");
  waiting[1]();
  await fresh;
  assert.equal(sender.isSending(), false);
});
