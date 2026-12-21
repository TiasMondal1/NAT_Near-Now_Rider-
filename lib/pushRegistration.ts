import { Platform } from "react-native";
import Constants from "expo-constants";
import { apiFetch } from "../constants/api";
import { getSession } from "../session";
import { logEvent } from "./diagnosticsLog";
import { ensureGeneralChannel, ensureOrdersChannel } from "./orderAlertChannel";
import { OFFER_BACKGROUND_TASK } from "./offerAlertRules";
import { LOCK_SCREEN_ALERTS_AVAILABLE } from "./offerRingAlert";

// expo-notifications is unsupported in Expo Go (SDK 53+).
const isExpoGo = Constants.executionEnvironment === "storeClient";

export type PushRegistration = { at: number; ok: boolean; detail: string };
let lastRegistration: PushRegistration | null = null;

/** The last registration attempt in this run, for problem reports and the developer tools. */
export function getLastPushRegistration(): PushRegistration | null {
  return lastRegistration;
}

function noteRegistration(ok: boolean, detail: string): boolean {
  lastRegistration = { at: Date.now(), ok, detail };
  logEvent(ok ? "push" : "error", `push registration: ${detail}`);
  return ok;
}

/**
 * Make this phone able to receive order pushes: notification permission,
 * the order-alert channel, and the push token saved on the server.
 *
 * Called after login (app/_layout.tsx) and again from Home when the rider
 * turns notifications on later. Before that second call existed, a rider who
 * refused the first prompt and allowed notifications afterwards still got no
 * pushes until the next login, because the token was only ever sent once.
 *
 * `prompt: false` never shows the system dialog; it only registers if
 * permission is already there. Returns whether the token reached the server.
 */
export async function registerForOrderPushes({ prompt }: { prompt: boolean }): Promise<boolean> {
  if (isExpoGo || Platform.OS === "web") return false;
  try {
    return await registerOnce(prompt);
  } catch (err) {
    // Logged (message only) and rethrown: callers decide what the rider sees.
    noteRegistration(false, `failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

async function registerOnce(prompt: boolean): Promise<boolean> {
  // Conditional require, not a static import: see app/_layout.tsx.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Notifications = require("expo-notifications") as typeof import("expo-notifications");

  const { status: existing } = await Notifications.getPermissionsAsync();
  let finalStatus = existing;
  if (existing !== "granted" && prompt) {
    const { status } = await Notifications.requestPermissionsAsync();
    finalStatus = status;
  }
  if (finalStatus !== "granted") return noteRegistration(false, `notification permission ${finalStatus}`);

  if (Platform.OS === "android") {
    // The "orders_v2" channel with the order sound — defined once in
    // lib/orderAlertChannel.ts (see there for why the id is _v2).
    await ensureOrdersChannel(Notifications);
    await ensureGeneralChannel(Notifications).catch(() => {});
    // The background push task (lib/backgroundNotifications.ts): rings for a
    // data-only offer push even with the app closed. Only where the ring
    // exists; harmless until the backend sends such a push.
    if (LOCK_SCREEN_ALERTS_AVAILABLE) {
      try {
        await Notifications.registerTaskAsync(OFFER_BACKGROUND_TASK);
      } catch (err) {
        logEvent("error", `background push task not registered: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Explicit projectId, not just implicit auto-resolution — this app had no
  // EAS project linked at all until 2026-08-25 (see app.config.js's
  // easProjectId comment), so getExpoPushTokenAsync() with no args had
  // nothing to resolve and silently failed for every install. Passing it
  // explicitly fails loudly (the caller logs it) instead of depending on
  // Constants auto-population working in every build environment.
  const projectId = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
  const tokenData = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
  const session = await getSession();
  if (!session?.token) return noteRegistration(false, "not signed in");
  await apiFetch(
    "/delivery-partner/push-token",
    { method: "PATCH", body: { expo_push_token: tokenData.data } },
    session.token
  );
  // The token itself is never logged.
  return noteRegistration(true, "token saved on the server");
}
