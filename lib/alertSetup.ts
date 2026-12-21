/**
 * "Order alert setup": every phone setting a rider needs for delivery
 * requests to ring reliably, checked live where Android allows it, each with
 * a link to the exact system page. Ported from the shopkeeper app's
 * lib/alertSetup.ts (3e99c31, a1cf6de) and trimmed for the rider.
 *
 *   notifications - permission to post notifications at all; checked live.
 *   channel       - the order channel still pops up with sound. Samsung and
 *                   others let the user (or a "clear data") turn the pop-up
 *                   off, and then a request sounds with no banner; checked live.
 *   fullScreen    - Android 14+: "full screen notifications" for the
 *                   lock-screen card and the pinned banner. Off by default
 *                   for apps that are not calling or alarm apps; checked live
 *                   through modules/device-lock (the shopkeeper had to ask
 *                   for a tick by hand).
 *   battery       - the app is not battery-optimised, so Android does not
 *                   pause it while online; checked live. Opens the system
 *                   list (no REQUEST_IGNORE_BATTERY_OPTIMIZATIONS permission,
 *                   which Play would ask a justification for).
 *   autostart     - the phone maker's own power manager (Xiaomi, Vivo, Oppo,
 *                   Realme, OnePlus), only where the phone has one; cannot be
 *                   read, so the rider ticks it once done.
 *
 * Left out on purpose: the shopkeeper's exact-alarm row (the rider never
 * schedules exact alarms) and "Allow all the time" location (asked through
 * Home's own disclosure, which Play requires before that request).
 *
 * iOS and builds without the ringing alert only get the notifications row.
 */
import { useCallback, useEffect, useState } from "react";
import { AppState, Linking, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { useFocusEffect } from "expo-router";
import { ORDERS_CHANNEL_ID } from "./orderAlertChannel";
import { getOrderAlertPermission, requestOrderAlertPermission } from "./orderRing";
import { registerForOrderPushes } from "./pushRegistration";
import {
  hasPowerManagerPage,
  isBatteryOptimized,
  LOCK_SCREEN_ALERTS_AVAILABLE,
  openBatteryOptimizationSettings,
  openPowerManagerSettings,
} from "./offerRingAlert";
import { logEvent } from "./diagnosticsLog";

type DeviceLockModule = {
  canUseFullScreenIntent(): boolean;
  openFullScreenIntentSettings(): boolean;
};
// modules/device-lock: absent in Expo Go, on iOS and in builds from before it.
const deviceLock =
  Platform.OS === "android" ? requireOptionalNativeModule<DeviceLockModule>("NearNowDeviceLock") : null;

const PACKAGE = Constants.expoConfig?.android?.package ?? "com.nearandnow.rider";
const API = typeof Platform.Version === "number" ? Platform.Version : 0;

export type RequirementKey = "notifications" | "channel" | "fullScreen" | "battery" | "autostart";
export type RequirementState = "ok" | "missing" | "confirm";

export type Requirement = {
  key: RequirementKey;
  title: string;
  description: string;
  actionLabel: string;
  state: RequirementState;
  /** False: the phone cannot tell the app, so the rider ticks it once done. */
  detectable: boolean;
};

const CONFIRMED_KEY = "rider_alert_setup_confirmed_v1";
const CARD_DISMISSED_KEY = "rider_alert_setup_card_dismissed_v1";

async function loadConfirmed(): Promise<Set<RequirementKey>> {
  try {
    const raw = await AsyncStorage.getItem(CONFIRMED_KEY);
    const arr = raw ? (JSON.parse(raw) as RequirementKey[]) : [];
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

/** Tick (or untick) a setting the phone cannot report. */
export async function confirmRequirement(key: RequirementKey, done: boolean): Promise<void> {
  const set = await loadConfirmed();
  if (done) set.add(key);
  else set.delete(key);
  await AsyncStorage.setItem(CONFIRMED_KEY, JSON.stringify([...set])).catch(() => {});
}

/** The full-screen permission: true/false where it can be read, null where not. */
export function canUseFullScreenIntent(): boolean | null {
  if (Platform.OS !== "android") return null;
  if (API < 34) return true;
  try {
    return deviceLock ? deviceLock.canUseFullScreenIntent() : null;
  } catch {
    return null;
  }
}

type NotificationsModule = typeof import("expo-notifications");
function notificationsModule(): NotificationsModule | null {
  if (Constants.executionEnvironment === "storeClient" || Platform.OS === "web") return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("expo-notifications") as NotificationsModule;
}

/** Null where it cannot be read or the channel does not exist yet (created after login). */
async function orderChannelPopsUp(): Promise<boolean | null> {
  const Notifications = notificationsModule();
  if (!Notifications || Platform.OS !== "android") return null;
  try {
    const channel = await Notifications.getNotificationChannelAsync(ORDERS_CHANNEL_ID);
    if (!channel) return null;
    return channel.importance >= Notifications.AndroidImportance.HIGH && !!channel.sound;
  } catch {
    return null;
  }
}

/** Every requirement that applies to this phone. */
export async function checkRequirements(): Promise<Requirement[]> {
  const out: Requirement[] = [];
  const permission = await getOrderAlertPermission();
  out.push({
    key: "notifications",
    title: "Notifications",
    description: "Lets the app alert you about delivery requests at all.",
    actionLabel: "Allow",
    state: permission == null || permission.granted ? "ok" : "missing",
    detectable: true,
  });
  if (Platform.OS !== "android" || !LOCK_SCREEN_ALERTS_AVAILABLE) return out;

  const confirmed = await loadConfirmed();

  const channelOk = await orderChannelPopsUp();
  if (channelOk === false) {
    out.push({
      key: "channel",
      title: "Pop-up and sound for order alerts",
      description:
        'On the next page set "Order Alerts" to Alert (or Sound and pop up) and turn on "Pop on screen". Some phones turn this off by themselves.',
      actionLabel: "Open setting",
      state: "missing",
      detectable: true,
    });
  }

  if (API >= 34) {
    const fullScreen = canUseFullScreenIntent();
    out.push({
      key: "fullScreen",
      title: "Full-screen alerts on the lock screen",
      description:
        fullScreen == null
          ? 'On the next page turn on "Allow full screen notifications", then tick here. Without it a request is only a normal notification on the lock screen.'
          : 'On the next page turn on "Allow full screen notifications". Without it a request is only a normal notification on the lock screen.',
      actionLabel: "Open setting",
      state: fullScreen == null ? (confirmed.has("fullScreen") ? "ok" : "confirm") : fullScreen ? "ok" : "missing",
      detectable: fullScreen != null,
    });
  }

  const optimized = await isBatteryOptimized();
  if (optimized != null) {
    out.push({
      key: "battery",
      title: "Battery: let the app run in the background",
      description:
        'Stops Android pausing the app while you are online. On the next page find Near & Now Delivery Partner and choose "Don\'t optimise" (or "Unrestricted").',
      actionLabel: "Open setting",
      state: optimized ? "missing" : "ok",
      detectable: true,
    });
  }

  if (await hasPowerManagerPage()) {
    out.push({
      key: "autostart",
      title: "Autostart / background activity",
      description:
        "This phone has its own power manager. Allow autostart or background activity for Near & Now Delivery Partner there, then tick here.",
      actionLabel: "Open setting",
      state: confirmed.has("autostart") ? "ok" : "confirm",
      detectable: false,
    });
  }
  return out;
}

export function allSatisfied(reqs: readonly Requirement[]): boolean {
  return reqs.every((r) => r.state === "ok");
}

/** Open the system page (or dialog) for a requirement. */
export async function openRequirement(key: RequirementKey): Promise<void> {
  logEvent("action", `alert setup: open ${key}`);
  try {
    switch (key) {
      case "notifications": {
        const current = await getOrderAlertPermission();
        const result = current?.canAskAgain ? await requestOrderAlertPermission() : null;
        if (result?.granted) {
          // The token was never sent for this login while notifications were off.
          registerForOrderPushes({ prompt: false }).catch(() => {});
          return;
        }
        await Linking.openSettings();
        return;
      }
      case "channel":
        await Linking.sendIntent("android.settings.CHANNEL_NOTIFICATION_SETTINGS", [
          { key: "android.provider.extra.APP_PACKAGE", value: PACKAGE },
          { key: "android.provider.extra.CHANNEL_ID", value: ORDERS_CHANNEL_ID },
        ]);
        return;
      case "fullScreen":
        if (deviceLock?.openFullScreenIntentSettings()) return;
        await Linking.openSettings();
        return;
      case "battery":
        if (!(await openBatteryOptimizationSettings())) await Linking.openSettings();
        return;
      case "autostart":
        if (!(await openPowerManagerSettings())) await Linking.openSettings();
        return;
    }
  } catch {
    await Linking.openSettings().catch(() => {});
  }
}

/** The requirement list, re-checked on focus and when the app returns from a settings page. */
export function useAlertSetup() {
  const [requirements, setRequirements] = useState<Requirement[] | null>(null);
  const refresh = useCallback(async () => {
    const reqs = await checkRequirements().catch(() => [] as Requirement[]);
    setRequirements(reqs);
    return reqs;
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh])
  );

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  const complete = requirements ? allSatisfied(requirements) : true;
  const missingCount = requirements ? requirements.filter((r) => r.state !== "ok").length : 0;
  return { requirements, refresh, complete, missingCount };
}

/**
 * Home's "Set up order alerts" card: shown while a setting the ring needs is
 * missing, until the rider closes it. Notifications alone have their own
 * banner on Home, so they do not count here.
 */
export function useAlertSetupCard(): { show: boolean; missing: number; dismiss: () => void } {
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const [missing, setMissing] = useState(0);

  const refresh = useCallback(async () => {
    if (Platform.OS !== "android" || !LOCK_SCREEN_ALERTS_AVAILABLE) return;
    const reqs = await checkRequirements().catch(() => [] as Requirement[]);
    setMissing(reqs.filter((r) => r.key !== "notifications" && r.state !== "ok").length);
  }, []);

  // On focus too: coming back from the setup screen is not an app state change.
  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh])
  );

  useEffect(() => {
    AsyncStorage.getItem(CARD_DISMISSED_KEY)
      .then((v) => setDismissed(v === "1"))
      .catch(() => setDismissed(false));
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  const dismiss = useCallback(() => {
    setDismissed(true);
    AsyncStorage.setItem(CARD_DISMISSED_KEY, "1").catch(() => {});
  }, []);

  return { show: dismissed === false && missing > 0, missing, dismiss };
}
