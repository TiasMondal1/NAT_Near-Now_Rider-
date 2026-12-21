/**
 * "Reduce motion" (the phone's accessibility setting). When it is on, every
 * entrance, press and tab animation in the app is skipped: content simply
 * appears. One listener for the whole app; components read the current value.
 * Ported from the shopkeeper app's lib/motionPrefs.ts.
 */
import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";

let reduce = false;
let started = false;
const listeners = new Set<() => void>();

function start(): void {
  if (started) return;
  started = true;
  const apply = (v: boolean) => {
    if (v === reduce) return;
    reduce = v;
    listeners.forEach((l) => l());
  };
  AccessibilityInfo.isReduceMotionEnabled?.()
    .then(apply)
    .catch(() => {});
  AccessibilityInfo.addEventListener?.("reduceMotionChanged", apply);
}

/** The current setting, without subscribing (for one-off animations). */
export function reduceMotionEnabled(): boolean {
  start();
  return reduce;
}

/** The current setting; re-renders when the user changes it. */
export function useReduceMotion(): boolean {
  start();
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => reduce,
    () => false
  );
}
