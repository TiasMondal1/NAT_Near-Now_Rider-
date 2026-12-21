import { useSyncExternalStore } from "react";

/**
 * How many delivery requests are ringing, for the Home tab's badge. Home
 * stays mounted under the other tabs and keeps ringing there, and nothing
 * on Orders, Earnings or Profile said a request was waiting or where.
 * Home sets it; the tab bar (app/(tabs)/_layout.tsx) reads it.
 */
let count = 0;
const listeners = new Set<() => void>();

export function setOfferCount(next: number): void {
  const value = Math.max(0, Math.floor(next) || 0);
  if (value === count) return;
  count = value;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => count;

export function useOfferCount(): number {
  return useSyncExternalStore(subscribe, read, read);
}
