import { useEffect, useRef } from "react";
import { AppState } from "react-native";
import { createOfferRingHandoff, type OfferRingHandoff } from "./offerRingHandoff";
import { offerRingFor, type RingOffer } from "./offerAlertRules";
import { cancelAllOfferRings, LOCK_SCREEN_ALERTS_AVAILABLE, raiseOfferRing } from "./offerRingAlert";
import { startOrderRing, stopOrderRing } from "./orderRing";

/**
 * Home's order ring: the in-app ring while the app is on screen, the ringing
 * notification while it is not (rules in lib/offerRingHandoff.ts).
 *
 * `offers`: the requests that should ring now, already empty when nothing
 * should (offline, a delivery in progress, an Accept being sent).
 */
export function useOfferRingHandoff(offers: readonly RingOffer[]): void {
  const handoffRef = useRef<OfferRingHandoff<RingOffer> | null>(null);
  if (!handoffRef.current) {
    handoffRef.current = createOfferRingHandoff<RingOffer>({
      lockScreen: LOCK_SCREEN_ALERTS_AVAILABLE,
      appState: () => AppState.currentState,
      startInApp: startOrderRing,
      stopInApp: stopOrderRing,
      // The outcome matters: a ring that never shows hands back to the in-app ring.
      raise: (list) => raiseOfferRing(offerRingFor(list)),
      cancel: () => void cancelAllOfferRings(),
    });
  }

  useEffect(() => {
    const handoff = handoffRef.current!;
    const sub = AppState.addEventListener("change", (state) => handoff.appStateChanged(state));
    return () => {
      sub.remove();
      // Leaving Home (logout, session expiry): nothing may keep ringing.
      handoff.dispose();
    };
  }, []);

  // Keyed on the ids, not the array, which every poll replaces.
  const key = offers.map((o) => o.offer_id).join(",");
  const offersRef = useRef(offers);
  offersRef.current = offers;
  useEffect(() => {
    handoffRef.current!.update([...offersRef.current]);
  }, [key]);
}
