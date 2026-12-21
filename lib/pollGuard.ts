/**
 * The skip-while-pending rule every poll in the app uses (lib/useSmartPoll.ts,
 * lib/useRiderOrderPolling.ts). No React or React Native imports, so
 * scripts/check-poll-guard.mjs can drive it with node:test's mock timers.
 *
 * Why: polls were bare setIntervals. On a slow network each tick sent a new
 * request while older ones still waited, and together they took every
 * connection Android's HTTP client allows to one server (5), so the rider's
 * own taps (Yes, collected / Mark delivered / Accept) queued behind them and
 * timed out. Ported from the shopkeeper's useSmartPoll (8fe424c).
 */

/**
 * A tick is skipped while the previous call's promise is pending, but never
 * for longer than this: a request that never settles must not stop the poll
 * for good.
 */
export const POLL_STUCK_AFTER_MS = 60_000;

export type PollRunner = {
  /**
   * Run the poll's call now, unless the last one is still pending (then the
   * tick is remembered and run as soon as it settles). `force` runs anyway,
   * e.g. on return to the foreground.
   */
  run(force?: boolean): void;
  /** True while the last call's promise is pending. */
  isPending(): boolean;
};

export function createPollRunner({
  call,
  canCatchUp = () => true,
  stuckAfterMs = POLL_STUCK_AFTER_MS,
  now = Date.now,
}: {
  /** The poll's work. A returned promise (thenable) marks it pending until it settles. */
  call: () => unknown;
  /** Checked before a missed tick runs on settle (e.g. still mounted, enabled, in the foreground). */
  canCatchUp?: () => boolean;
  stuckAfterMs?: number;
  now?: () => number;
}): PollRunner {
  // When the pending call started, and which call it is; null when none is pending.
  let pending: { since: number; seq: number } | null = null;
  let seq = 0;
  // A tick was skipped because the last call was pending.
  let missedTick = false;

  function run(force = false): void {
    if (!force && pending && now() - pending.since < stuckAfterMs) {
      missedTick = true;
      return;
    }
    missedTick = false;
    let result: unknown;
    try {
      result = call();
    } catch {
      // A throwing poll must not stop the next tick; the call handles its own errors.
      return;
    }
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      const mine = { since: now(), seq: ++seq };
      pending = mine;
      const settle = () => {
        // A newer (forced) call took over: its own settle decides.
        if (pending?.seq !== mine.seq) return;
        pending = null;
        // An answer slower than the interval: ask again now instead of at the
        // tick after next (a 10-12 s answer on a 10 s poll skipped every other tick).
        if (missedTick && canCatchUp()) run(false);
      };
      (result as PromiseLike<unknown>).then(settle, settle);
    }
  }

  return {
    run,
    isPending: () => pending !== null,
  };
}

/**
 * A repeating send with at most one request open: while one is in flight a
 * new item only replaces the waiting one, and when it settles the newest
 * waiting item (if any) is sent once. For GPS fixes: each carries its own
 * capture time, so dropping the in-between fixes loses nothing, and the
 * newest one still goes out the moment the link recovers.
 *
 * A send pending longer than `stuckAfterMs` is let go: the next push starts
 * a fresh send instead of waiting behind it. Its own timeout can't be relied
 * on: RN pauses JS timers in the background (the abort never fires), and
 * over HTTP/1.1 a dead socket has no read timeout, so one stalled POST held
 * every later background fix until the app came back. Checked with now()
 * on push, which needs no timer.
 *
 * push() resolves once nothing is left to send (send errors are swallowed;
 * the sender handles its own failures).
 */
export function createLatestOnlySender<T>(
  send: (item: T) => Promise<unknown>,
  { stuckAfterMs = POLL_STUCK_AFTER_MS, now = Date.now }: { stuckAfterMs?: number; now?: () => number } = {}
): {
  push(item: T): Promise<void>;
  isSending(): boolean;
} {
  let next: { item: T } | null = null;
  let draining: Promise<void> | null = null;
  // Which drain is current; a let-go drain sees a newer one and stops.
  let generation = 0;
  let sendStartedAt = 0;

  async function drain(mine: number): Promise<void> {
    while (next && mine === generation) {
      const { item } = next;
      next = null;
      sendStartedAt = now();
      try {
        await send(item);
      } catch {
        // Next item (or the next push) tries again.
      }
    }
    // Synchronous with the loop's last check, so a push can't slip in between
    // and be left waiting. A let-go drain leaves the newer one's state alone.
    if (mine === generation) draining = null;
  }

  return {
    push(item) {
      next = { item };
      if (draining && now() - sendStartedAt >= stuckAfterMs) draining = null;
      if (!draining) draining = drain(++generation);
      return draining;
    },
    isSending: () => draining !== null,
  };
}
