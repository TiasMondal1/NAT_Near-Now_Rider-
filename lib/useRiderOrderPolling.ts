import { useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { createPollRunner, type PollRunner } from "./pollGuard";

/**
 * Active-order poll cadence: online with an order (catches a cancellation or completion quickly), online with
 * no order, and deliberately offline. Online without an order was 6 s too, which was most of an idle rider's
 * ~25 requests a minute; accepting an offer fetches the order at once, so an assignment found by the poll is
 * an admin's manual one, and 15 s (the offers cadence) is soon enough (O8, near-and-now docs/bug-register-2026-12.md).
 */
export const ACTIVE_ORDER_POLL_ONLINE_MS = 6000;
export const ACTIVE_ORDER_POLL_IDLE_MS = 15000;
export const ACTIVE_ORDER_POLL_OFFLINE_MS = 45000;
/** Offers fallback poll; home.tsx's Realtime subscription delivers new offers instantly. */
export const OFFERS_POLL_MS = 15000;

export interface RiderOrderPollingOptions {
  token: string;
  isOnline: boolean;
  /** Only whether there is one matters here (see below). */
  activeOrder: unknown;
  fetchActiveOrder: () => unknown;
  fetchOffers: () => unknown;
  clearOffers: () => void;
  offersPollRef: MutableRefObject<ReturnType<typeof setInterval> | null>;
}

export interface RiderOrderPolling {
  /**
   * Fetch offers now through the offers poll's guard: if a fetch is already
   * pending, no second one goes out; the poll asks again once it settles.
   * For home.tsx's return-to-foreground refresh, which used to send its own
   * request next to the poll's.
   */
  refreshOffers: () => void;
  /** The same guard for the active order (developer tools' Refresh). */
  refreshActiveOrder: () => void;
}

/**
 * The home tab's active-order and offers polling, moved out of
 * app/(tabs)/home.tsx so scripts/check-order-polling.mjs can exercise it.
 *
 * These effects depend on whether there IS an active order, never on the
 * order object. fetchActiveOrder stores a fresh object on every poll, and the
 * single effect this replaces listed that object as a dependency, so every
 * poll response re-ran it, and re-running it fetched again at once: a request
 * loop at network speed for the whole delivery (the tab stays mounted under
 * the delivery screen). Measured with the check script: 142 active-order
 * fetches during mount instead of 1.
 *
 * The immediate fetch now happens once per session token. A change of
 * isOnline only re-arms the interval at the new rate: on mount isOnline is set
 * by the profile request right after the token, and the old effect fetched a
 * second time then; going online through the toggle already fetches in
 * handleToggle.
 *
 * Each poll keeps at most one request waiting (lib/pollGuard.ts): a tick that
 * comes while the last fetch is still pending is skipped and run as soon as
 * it settles. On a slow link the 6 s active-order poll used to stack a new
 * request every tick behind a 15 s timeout and take the connections the
 * rider's own taps needed.
 */
export function useRiderOrderPolling({
  token,
  isOnline,
  activeOrder,
  fetchActiveOrder,
  fetchOffers,
  clearOffers,
  offersPollRef,
}: RiderOrderPollingOptions): RiderOrderPolling {
  const hasActiveOrder = !!activeOrder;

  // The runners call the latest fetchers, so a new session's fetcher is used
  // without re-creating them (and losing what is pending).
  const fetchActiveRef = useRef(fetchActiveOrder);
  const fetchOffersRef = useRef(fetchOffers);
  // Whether each poll is still wanted: a fetch that settles after its poll
  // stopped must not start a catch-up run.
  const activeLiveRef = useRef(false);
  const offersLiveRef = useRef(false);
  const activeRunnerRef = useRef<PollRunner | null>(null);
  const offersRunnerRef = useRef<PollRunner | null>(null);
  useEffect(() => {
    fetchActiveRef.current = fetchActiveOrder;
    fetchOffersRef.current = fetchOffers;
  });
  const activeRunner = () =>
    (activeRunnerRef.current ??= createPollRunner({
      call: () => fetchActiveRef.current(),
      canCatchUp: () => activeLiveRef.current,
    }));
  const offersRunner = () =>
    (offersRunnerRef.current ??= createPollRunner({
      call: () => fetchOffersRef.current(),
      canCatchUp: () => offersLiveRef.current,
    }));

  // One immediate active-order fetch per session.
  useEffect(() => {
    if (!token) return;
    fetchActiveRef.current = fetchActiveOrder;
    // Forced: a new session must not wait for the previous session's request.
    activeRunner().run(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, fetchActiveOrder]);

  // Active orders must always be polled — a simulation or manual dispatch can
  // assign an order even when the driver is marked offline in the app. But a
  // rider deliberately offline doesn't need that caught within 6s — a manual
  // dispatch onto an offline driver is a rare admin action, not something
  // needing near-instant detection — so slow way down (45s) rather than
  // draining battery/network at the same cadence as an actively-online rider.
  useEffect(() => {
    if (!token) return;
    activeLiveRef.current = true;
    const runner = activeRunner();
    const interval = setInterval(
      () => runner.run(),
      !isOnline ? ACTIVE_ORDER_POLL_OFFLINE_MS : hasActiveOrder ? ACTIVE_ORDER_POLL_ONLINE_MS : ACTIVE_ORDER_POLL_IDLE_MS
    );
    return () => {
      activeLiveRef.current = false;
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, isOnline, hasActiveOrder, fetchActiveOrder]);

  useEffect(() => {
    if (!token) return;

    if (!isOnline) {
      if (offersPollRef.current) clearInterval(offersPollRef.current);
      offersPollRef.current = null;
      clearOffers();
      return;
    }

    // Offer cards only ever render while there is no active order (see
    // visibleOffers usages in home.tsx) — polling/subscribing for offers
    // during an active delivery burns battery/network on data that can never
    // display, right when GPS tracking is already running hardest.
    if (hasActiveOrder) {
      clearOffers();
      if (offersPollRef.current) clearInterval(offersPollRef.current);
      offersPollRef.current = null;
      return;
    }

    fetchOffersRef.current = fetchOffers;
    offersLiveRef.current = true;
    const runner = offersRunner();
    runner.run();
    offersPollRef.current = setInterval(() => runner.run(), OFFERS_POLL_MS);

    return () => {
      offersLiveRef.current = false;
      if (offersPollRef.current) clearInterval(offersPollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, isOnline, hasActiveOrder, fetchOffers, clearOffers, offersPollRef]);

  // Made once: the runners live in refs, so the first render's functions stay
  // right, and a caller can list them as effect dependencies without
  // re-subscribing on every render.
  const [refreshers] = useState<RiderOrderPolling>(() => ({
    refreshOffers: () => offersRunner().run(),
    refreshActiveOrder: () => activeRunner().run(),
  }));
  return refreshers;
}
