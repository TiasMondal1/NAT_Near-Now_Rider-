import { useEffect, useRef } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { createPollRunner, type PollRunner } from "./pollGuard";

export { POLL_STUCK_AFTER_MS } from "./pollGuard";

export type SmartPollOptions = {
  intervalMs: number;
  /** false pauses the poll completely (no session, screen not shown, nothing to wait for). */
  enabled?: boolean;
  /** Also run once as soon as the poll starts (mount, or enabled turning true). */
  immediate?: boolean;
  /**
   * Run at once when the app returns to the foreground (default true). Pass
   * false when the screen already re-checks on foreground itself.
   */
  refreshOnForeground?: boolean;
};

/**
 * AppState-aware polling hook (ported from the shopkeeper app, 8fe424c).
 *
 *  - Polls every `intervalMs` while the app is in the foreground and stops
 *    while it is in the background (battery, data; Android may also cut a
 *    backgrounded app's network).
 *  - Returning to the foreground runs the callback at once (forced) and
 *    restarts the interval, unless refreshOnForeground is false.
 *  - When the callback returns a promise, a tick is skipped while it is still
 *    pending (up to POLL_STUCK_AFTER_MS) and runs as soon as it settles
 *    (lib/pollGuard.ts), so a poll never has more than one request waiting.
 *  - The latest callback is always used, without restarting the interval.
 */
export function useSmartPoll(callback: () => unknown, options: SmartPollOptions): void {
  const { intervalMs, enabled = true, immediate = false, refreshOnForeground = true } = options;

  const callbackRef = useRef(callback);
  const enabledRef = useRef(enabled);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  // True while an effect below is live: a call that settles after unmount
  // (or after the poll was disabled) must not start a catch-up run.
  const liveRef = useRef(false);
  const runnerRef = useRef<PollRunner | null>(null);
  const wasEnabledRef = useRef(false);

  useEffect(() => {
    callbackRef.current = callback;
    enabledRef.current = enabled;
  });

  useEffect(() => {
    if (!runnerRef.current) {
      runnerRef.current = createPollRunner({
        call: () => callbackRef.current(),
        canCatchUp: () => liveRef.current && enabledRef.current && appStateRef.current === "active",
      });
    }
    const runner = runnerRef.current;
    enabledRef.current = enabled;

    if (!enabled) {
      wasEnabledRef.current = false;
      return;
    }
    liveRef.current = true;
    let interval: ReturnType<typeof setInterval> | null = null;

    const clear = () => {
      if (interval !== null) clearInterval(interval);
      interval = null;
    };
    const start = () => {
      clear();
      // Re-read the source of truth: the ref is only kept current while this
      // effect's listener is attached.
      appStateRef.current = AppState.currentState;
      if (appStateRef.current !== "active") return;
      interval = setInterval(() => {
        if (appStateRef.current === "active" && enabledRef.current) runner.run(false);
      }, intervalMs);
    };

    // Only a real start (mount / enabled turning true) runs at once, not an
    // interval change.
    if (immediate && !wasEnabledRef.current && AppState.currentState === "active") runner.run(false);
    wasEnabledRef.current = true;
    start();

    const sub = AppState.addEventListener("change", (next: AppStateStatus) => {
      const prev = appStateRef.current;
      appStateRef.current = next;
      if (next === "active" && prev !== "active") {
        // Forced: anything still pending was asked before the app went to the
        // background, and the rider needs the current state at once.
        if (refreshOnForeground && enabledRef.current) runner.run(true);
        start();
      } else if (next !== "active") {
        clear();
      }
    });

    return () => {
      liveRef.current = false;
      sub.remove();
      clear();
    };
  }, [enabled, intervalMs, immediate, refreshOnForeground]);
}

/**
 * Run `callback` each time the app comes back to the foreground while
 * `enabled` (e.g. the screen is focused). For screens that refresh on focus
 * only: a tab left open overnight showed yesterday's data on return, because
 * returning to the app does not re-focus the screen.
 */
export function useOnForeground(callback: () => unknown, enabled = true): void {
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  });
  useEffect(() => {
    if (!enabled) return;
    let prev = AppState.currentState;
    const sub = AppState.addEventListener("change", (next: AppStateStatus) => {
      if (next === "active" && prev !== "active") callbackRef.current();
      prev = next;
    });
    return () => sub.remove();
  }, [enabled]);
}
