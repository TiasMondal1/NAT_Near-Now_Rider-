import { apiFetch } from "../constants/api";
import { createLatestOnlySender } from "./pollGuard";

export type LocationFix = {
  latitude: number;
  longitude: number;
  heading: number | null;
  speed: number | null;
  accuracy: number | null;
  /**
   * The GPS fix's own capture time (ms since epoch), not when it is sent:
   * lets the backend reject a stale fix (deliveryPartner.controller.ts's
   * updateLocation).
   */
  timestamp: number | null;
};

/**
 * Under the 10 s watch interval, so a stalled send is let go before the next
 * fix is due; never retried (the next fix is the retry).
 */
export const LOCATION_SEND_TIMEOUT_MS = 10_000;

type Pending = { token: string; fix: LocationFix };

// One per JS context: Home and the background task (its own headless context
// when the app was killed) each get their own, which still keeps each from
// stacking POSTs. Before, every watch callback and the 60 s heartbeat sent
// their own POST with no guard, so on a stall about two location POSTs were
// always open next to the polls.
// A send still pending after twice its timeout is let go (the abort timer
// does not run while the app is in the background), so a stalled POST
// can't hold every later fix with the screen locked.
const sender = createLatestOnlySender<Pending>(
  ({ token, fix }) =>
    apiFetch(
      "/delivery-partner/location",
      { method: "POST", body: fix, timeoutMs: LOCATION_SEND_TIMEOUT_MS, retryOnTimeout: false },
      token,
      0
    ),
  { stuckAfterMs: 2 * LOCATION_SEND_TIMEOUT_MS }
);

/**
 * Send this rider's position. At most one request is open: while one waits a
 * newer fix replaces the queued one, and the newest goes out when it settles.
 * Resolves when nothing is left to send; never rejects.
 */
export function sendRiderLocation(token: string, fix: LocationFix): Promise<void> {
  return sender.push({ token, fix });
}
