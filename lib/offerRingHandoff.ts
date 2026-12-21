/**
 * Which ring plays for the waiting delivery requests: the in-app ring
 * (lib/orderRing.ts) while the app is on screen, the ringing notification
 * (lib/offerRingAlert.ts) while it is not. Ported from the shopkeeper's
 * IncomingOrderAlertHost hand-off (a1cf6de, 172b167, c24f847) as a plain
 * controller with no React Native in it, so scripts/check-offer-alerts.mjs
 * can drive it with a fake app state and fake timers.
 * lib/useOfferRingHandoff.ts wires it to Home.
 *
 * The rules:
 *  - Leaving the front with requests waiting stops the in-app ring (it
 *    cannot be heard reliably from the background) and raises ONE ring
 *    notification for all of them.
 *  - Back in front, the swap waits FRONT_SETTLE_MS: a locked phone can bring
 *    the app forward for a split second and send it back, and swapping then
 *    removed the notification and played half a second of the in-app ring.
 *  - A request that arrives in the background (the app kept alive by the
 *    location service) replaces the ring, so it covers every waiting one.
 *  - A request that goes (answered, taken, ignored) is dropped from the ring;
 *    the ring is removed once none of its requests is waiting. It cannot be
 *    swiped away, so it used to ring on for a gone request.
 *  - The two rings never play together.
 *  - If the ring does not reach the screen (notifications denied, the ring
 *    channel turned off or blocked, Notifee failing), the in-app ring takes
 *    over in the background as it did before the ringing notification
 *    existed (lib/orderRing.ts waits out the push sound, then loops), until
 *    the app changes state or nothing is waiting. Without this a rider who
 *    had blocked the channel heard nothing at all.
 *
 * Without the ringing notification (iOS, Expo Go, an older build) the in-app
 * ring simply runs whenever requests are waiting; lib/orderRing.ts then
 * covers the background itself, as before.
 */

/** How long the app must stay in front before the in-app ring replaces the notification. */
export const FRONT_SETTLE_MS = 1_500;

export type HandoffDeps<O extends { offer_id: string }> = {
  /** The ringing notification exists in this build. */
  lockScreen: boolean;
  appState: () => string;
  startInApp: () => void;
  stopInApp: () => void;
  /**
   * Replace every ring with one for these offers (posted only if still not in
   * front). Resolves to whether the ring is on screen.
   */
  raise: (offers: O[]) => Promise<boolean> | boolean;
  /** Remove every ring, including one raised from a push. */
  cancel: () => void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  settleMs?: number;
};

export type OfferRingHandoff<O extends { offer_id: string }> = {
  /** The offers that should ring now (empty when nothing should: offline, busy, accepting). */
  update: (offers: O[]) => void;
  appStateChanged: (state: string) => void;
  dispose: () => void;
  /** Offer ids the ring notification is up for, or null (tests and logging). */
  ringCovers: () => string[] | null;
};

export function createOfferRingHandoff<O extends { offer_id: string }>(deps: HandoffDeps<O>): OfferRingHandoff<O> {
  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const settleMs = deps.settleMs ?? FRONT_SETTLE_MS;

  let offers: O[] = [];
  let covers: Set<string> | null = null;
  let inApp = false;
  let settle: unknown = null;
  // Bumped by every raise and cancel, so only the latest raise's outcome counts.
  let raiseSeq = 0;
  // The ring failed to show and the in-app ring covers the background instead.
  let fellBack = false;

  const startInApp = () => {
    if (inApp) return;
    inApp = true;
    deps.startInApp();
  };
  const stopInApp = () => {
    if (!inApp) return;
    inApp = false;
    deps.stopInApp();
  };
  const clearSettle = () => {
    if (settle != null) clearTimer(settle);
    settle = null;
  };
  /** The ring did not reach the screen: ring in-app, unless something moved on meanwhile. */
  const raiseFailed = (seq: number) => {
    if (seq !== raiseSeq || !covers || offers.length === 0 || deps.appState() === "active") return;
    // Take down a ring that was posted but not seen, so the two never play together.
    raiseSeq += 1;
    covers = null;
    deps.cancel();
    fellBack = true;
    startInApp();
  };
  const raiseFor = (list: O[]) => {
    covers = new Set(list.map((o) => o.offer_id));
    const seq = ++raiseSeq;
    let result: Promise<boolean> | boolean;
    try {
      result = deps.raise(list);
    } catch {
      result = false;
    }
    Promise.resolve(result).then(
      (shown) => {
        if (!shown) raiseFailed(seq);
      },
      () => raiseFailed(seq)
    );
  };
  const cancelRing = () => {
    raiseSeq += 1;
    covers = null;
    deps.cancel();
  };
  /** Drop offers that are no longer waiting; remove the ring once it covers none. */
  const dropGone = (current: O[]) => {
    if (!covers) return;
    const ids = new Set(current.map((o) => o.offer_id));
    covers.forEach((id) => {
      if (!ids.has(id)) covers!.delete(id);
    });
    if (covers.size === 0) cancelRing();
  };
  const sameAsRing = (list: O[]) => !!covers && covers.size === list.length && list.every((o) => covers!.has(o.offer_id));
  /** The swap to the in-app ring, once the app is (still) in front. */
  const toInApp = () => {
    // Every ring goes, a push-raised one included (`covers` does not know it).
    fellBack = false;
    cancelRing();
    startInApp();
  };

  return {
    update(next) {
      offers = next;
      if (!deps.lockScreen) {
        if (next.length > 0) startInApp();
        else stopInApp();
        return;
      }
      if (next.length === 0) {
        clearSettle();
        fellBack = false;
        stopInApp();
        if (covers) cancelRing();
        return;
      }
      if (deps.appState() === "active") {
        // Just back in front: wait to see if it stays (the settle timer swaps).
        if (settle != null) {
          dropGone(next);
          return;
        }
        if (!inApp) toInApp();
        return;
      }
      // The in-app ring already rings for every waiting offer; another raise
      // would most likely fail the same way and only restart its wait.
      if (fellBack && inApp) return;
      stopInApp();
      if (next.some((o) => !covers?.has(o.offer_id))) raiseFor(next);
      else dropGone(next);
    },

    appStateChanged(state) {
      clearSettle();
      if (!deps.lockScreen) return;
      // A new state gets a fresh try at the ring (the rider may have fixed the settings).
      fellBack = false;
      if (state !== "active") {
        stopInApp();
        if (offers.length > 0 && !sameAsRing(offers)) raiseFor(offers);
        return;
      }
      if (offers.length === 0) {
        // Back with nothing waiting: a ring left from a push has nothing to answer.
        cancelRing();
        return;
      }
      settle = setTimer(() => {
        settle = null;
        if (deps.appState() !== "active" || offers.length === 0) return;
        toInApp();
      }, settleMs);
    },

    dispose() {
      clearSettle();
      offers = [];
      fellBack = false;
      stopInApp();
      if (deps.lockScreen) cancelRing();
    },

    ringCovers: () => (covers ? [...covers] : null),
  };
}
