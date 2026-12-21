/**
 * Headless (background / killed-app) notification handling. Imported from
 * index.ts BEFORE expo-router's entry, so the task and Notifee's background
 * handler are registered in the global scope as both libraries require.
 * Ported from the shopkeeper app (a1cf6de, d90c007).
 *
 *  - expo-notifications background task: on Android it runs for a push
 *    received while the app is not on screen only when the push is
 *    data-only. The backend's rider offer push has a title and body today,
 *    so Android shows it as a plain banner and this task does not run for
 *    it: the ring then comes from the app itself while it is alive (Home's
 *    hand-off). If the backend adds a data-only copy of the offer push, this
 *    rings even with the app closed. The decision (lib/offerAlertRules.ts
 *    handleBackgroundOfferPush) keeps the plain banner unless the ring is
 *    confirmed on screen.
 *  - Notifee background event: Accept / Ignore / a tap on the ring while the
 *    app is not on screen (lib/offerRingAlert.ts handleOfferAlertEvent).
 *
 * Everything is wrapped so a runtime without these native modules (Expo Go,
 * web, iOS here) simply skips it.
 */
import { AppState, Platform } from "react-native";
import { findPushType, handleBackgroundOfferPush, OFFER_BACKGROUND_TASK } from "./offerAlertRules";
import {
  dismissOfferBanners,
  handleOfferAlertEvent,
  isAnyOfferRingShown,
  isOfferRingShown,
  LOCK_SCREEN_ALERTS_AVAILABLE,
  showOfferRingAlert,
} from "./offerRingAlert";
import { hydrateLog, logEvent, notePush, saveLogNow } from "./diagnosticsLog";

if (Platform.OS === "android") {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const TaskManager = require("expo-task-manager") as typeof import("expo-task-manager");
    TaskManager.defineTask(OFFER_BACKGROUND_TASK, async ({ data, error }) => {
      // Note the push in the on-phone log, so "the request never came" can be
      // told apart from "it came but nothing rang". A tap is not a push, and an
      // open app logs it from its own listener. Load the saved log first: with
      // the app closed this is a fresh JS run, and saving its empty log would
      // wipe the old one.
      const isPush = !!data && typeof data === "object" && !("actionIdentifier" in data);
      if (!error && isPush && AppState.currentState !== "active") {
        try {
          await hydrateLog();
          notePush(findPushType(data), true);
          await saveLogNow();
        } catch {
          // Logging must never stop the alert.
        }
      }
      if (error) return;
      try {
        const outcome = await handleBackgroundOfferPush(data, {
          available: LOCK_SCREEN_ALERTS_AVAILABLE,
          appState: () => AppState.currentState,
          ringAlreadyUp: isAnyOfferRingShown,
          showRing: showOfferRingAlert,
          isShown: isOfferRingShown,
          dismissOfferBanners: () => dismissOfferBanners(false),
          log: (message) => logEvent("ring", message),
        });
        if (outcome !== "skipped") await saveLogNow();
      } catch {
        // The plain banner is still there.
      }
    });
  } catch {
    // expo-task-manager unavailable
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const notifee = (require("@notifee/react-native") as typeof import("@notifee/react-native")).default;
    if (typeof notifee?.onBackgroundEvent === "function") {
      notifee.onBackgroundEvent(async ({ type, detail }) => {
        await handleOfferAlertEvent(type, detail);
      });
    }
  } catch {
    // Notifee unavailable
  }
}
