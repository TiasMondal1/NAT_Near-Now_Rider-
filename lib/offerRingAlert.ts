/**
 * The ringing delivery-request alert, built on Notifee (Android). Ported
 * from the shopkeeper app's lib/lockScreenAlert.ts (3e99c31, a1cf6de,
 * d90c007, 172b167, 3430d25, 5e9b11a), adapted to rider offers.
 *
 * Push notifications play the order sound once and the banner peeks for a
 * few seconds (some phone makers never pop it up), so a rider with the phone
 * locked or another app open missed requests. This alert is a notification
 * on its own channel (orders_ring_v1) that:
 *   - rings in a loop and wakes the screen, like an incoming call;
 *   - has a full-screen intent pointed at the native lock-screen card
 *     (modules/device-lock OrderAlertActivity): with the phone locked or the
 *     screen off Android opens that card; with the phone unlocked and in use
 *     it pins the alert as a banner at the top until it is answered. The app
 *     itself is never shown over the lock screen;
 *   - stays pinned ("ongoing") until answered, for OFFER_RING_TIMEOUT_MS;
 *   - gets Accept / Ignore only when it knows its offer (raised by the app
 *     for a single offer). A push carries no offer id, so its ring only opens
 *     Home.
 *
 * Who raises it: Home's hand-off (lib/useOfferRingHandoff.ts) when the app
 * leaves the front with requests waiting, or a request arrives while the app
 * is alive in the background; and the background push task
 * (lib/backgroundNotifications.ts) for a data-only push.
 *
 * Everything is a no-op where Notifee's native module is missing (Expo Go,
 * web, iOS here, a build from before it was added): the push notification
 * and the in-app ring (lib/orderRing.ts) behave as before.
 */
import { AppState, Platform, type NativeEventSubscription } from "react-native";
import { requireOptionalNativeModule } from "expo";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Colors } from "../constants/theme";
import { logEvent } from "./diagnosticsLog";
import { ORDERS_CHANNEL_ID } from "./orderAlertChannel";
import {
  buildOfferRingNotification,
  IGNORED_OFFERS_KEY,
  isReplaceableOfferBanner,
  lockScreenCardTap,
  mergeIgnoredOffer,
  OFFER_RING_CHANNEL_ID,
  OFFER_RING_ID_PREFIX,
  OFFER_RING_SOUND,
  readOfferAlertPress,
  type OfferRingPayload,
  type OfferTap,
} from "./offerAlertRules";

type Notifee = typeof import("@notifee/react-native");
type NotifeeModule = Notifee["default"];

let notifeeMod: Notifee | null = null;
if (Platform.OS === "android") {
  try {
    // Resolved at runtime on purpose: the native module is absent in Expo Go.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    notifeeMod = require("@notifee/react-native") as Notifee;
    // A JS shim without the native module has no working methods.
    if (typeof notifeeMod.default?.displayNotification !== "function") notifeeMod = null;
  } catch {
    notifeeMod = null;
  }
}

/** The ringing alert works in this build (Android with Notifee's native module). */
export const LOCK_SCREEN_ALERTS_AVAILABLE: boolean = Platform.OS === "android" && !!notifeeMod;

function notifee(): NotifeeModule | null {
  return notifeeMod?.default ?? null;
}

let channelReady: Promise<void> | null = null;
function ensureRingChannel(): Promise<void> {
  const n = notifee();
  const mod = notifeeMod;
  if (!n || !mod) return Promise.resolve();
  if (!channelReady) {
    channelReady = n
      .createChannel({
        id: OFFER_RING_CHANNEL_ID,
        name: "Delivery request ring",
        description: "Rings until you accept or ignore a new delivery request",
        importance: mod.AndroidImportance.HIGH,
        visibility: mod.AndroidVisibility.PUBLIC,
        // Resource name: the expo-notifications plugin copies
        // assets/sounds/order_chime.mp3 into res/raw (kept in release builds
        // by plugins/withKeepNotificationSound.js).
        sound: OFFER_RING_SOUND,
        vibration: true,
        vibrationPattern: [300, 700, 300, 700],
        // Only works once the rider allows it in the phone's settings.
        bypassDnd: true,
      })
      .then(() => undefined)
      .catch(() => {
        channelReady = null;
      });
  }
  return channelReady;
}

let lastError: string | null = null;
/** Last failure from showOfferRingAlert, for the developer tools. */
export function getLastOfferRingError(): string | null {
  return lastError;
}

/** Post the ringing alert. Resolves to the notification id, or null when it could not be posted. */
export async function showOfferRingAlert(payload: OfferRingPayload): Promise<string | null> {
  const n = notifee();
  const mod = notifeeMod;
  if (!n || !mod) return null;
  lastError = null;
  try {
    await ensureRingChannel();
    const notification = buildOfferRingNotification(
      payload,
      {
        categoryCall: mod.AndroidCategory.CALL,
        importanceHigh: mod.AndroidImportance.HIGH,
        visibilityPublic: mod.AndroidVisibility.PUBLIC,
      },
      Colors.accent
    );
    await n.displayNotification(notification as Parameters<NotifeeModule["displayNotification"]>[0]);
    logEvent("ring", `lock-screen ring posted${payload.data?.offer_id ? "" : " (no offer id)"}`);
    return payload.id;
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
    logEvent("error", `lock-screen ring FAILED: ${lastError}`);
    return null;
  }
}

/** True when the notification with this id is on the phone right now. */
export async function isOfferRingShown(id: string): Promise<boolean> {
  const n = notifee();
  if (!n) return false;
  try {
    const displayed = await n.getDisplayedNotifications();
    return displayed.some((d) => d.notification.id === id || d.id === id);
  } catch {
    return false;
  }
}

/** Any ringing alert on the phone now (raised by the app or by a push). */
export async function isAnyOfferRingShown(): Promise<boolean> {
  const n = notifee();
  if (!n) return false;
  try {
    const displayed = await n.getDisplayedNotifications();
    return displayed.some((d) => d.notification.android?.channelId === OFFER_RING_CHANNEL_ID);
  } catch {
    return false;
  }
}

async function cancelDisplayedRings(): Promise<void> {
  const n = notifee();
  if (!n) return;
  try {
    const displayed = await n.getDisplayedNotifications();
    await Promise.all(
      displayed
        .filter((d) => d.notification.android?.channelId === OFFER_RING_CHANNEL_ID || d.notification.id?.startsWith(OFFER_RING_ID_PREFIX))
        .map((d) => n.cancelNotification((d.notification.id ?? d.id) as string).catch(() => undefined))
    );
  } catch {
    // best effort
  }
}

/**
 * Remove the plain new_order_offer banners (expo-notifications), which also
 * stops the 15 s sound the system plays for them: next to the ring it played
 * over it. Only ever after the ring is confirmed on screen.
 */
export async function dismissOfferBanners(includeDemo: boolean): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Notifications = require("expo-notifications") as typeof import("expo-notifications");
    const presented = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      presented
        .filter((p) => isReplaceableOfferBanner(p.request.content.data, includeDemo))
        .map((p) => Notifications.dismissNotificationAsync(p.request.identifier))
    );
  } catch {
    // best effort
  }
}

// Bumped by every raise and cancel: a raise still waiting on Notifee when the
// rider came back (or the offer went) must not post a ring afterwards, which
// would then loop with nothing left to stop it.
let ringGeneration = 0;
// A function, not an inline read: the state changes across the awaits below.
const appActive = (): boolean => AppState.currentState === "active";

/**
 * Replace every ring with this one, posted only if the app is still not on
 * screen. Called by Home's hand-off. Resolves to whether it is on screen.
 */
export async function raiseOfferRing(payload: OfferRingPayload | null): Promise<boolean> {
  if (!payload || !LOCK_SCREEN_ALERTS_AVAILABLE) return false;
  const generation = ++ringGeneration;
  await cancelDisplayedRings();
  if (generation !== ringGeneration || appActive()) return false;
  const id = await showOfferRingAlert(payload);
  if (!id) return false;
  if (generation !== ringGeneration || appActive()) {
    // Superseded while posting: take it down again.
    await notifee()?.cancelNotification(id).catch(() => undefined);
    return false;
  }
  const shown = await isOfferRingShown(id);
  logEvent("ring", shown ? "lock-screen ring on screen" : "lock-screen ring NOT on screen; banner kept");
  if (shown) await dismissOfferBanners(true);
  return shown;
}

/** Silence and remove every ring (in-app ring took over, offers gone, offline, logout). */
export async function cancelAllOfferRings(): Promise<void> {
  if (!LOCK_SCREEN_ALERTS_AVAILABLE) return;
  ringGeneration += 1;
  await cancelDisplayedRings();
}

const IMPORTANCE_WORDS: Record<number, string> = { 0: "none", 1: "min", 2: "low", 3: "default", 4: "high", 5: "max" };

/**
 * What Android has actually set for the order channels, for the developer
 * tools and problem reports. Phone makers (and the rider, in the system
 * settings) can turn a channel's sound or pop-up off after the app created
 * it, and the app cannot change that back: alerts that "sound but don't
 * show" were phone settings, not app bugs.
 */
export async function describeOrderAlertChannels(): Promise<string> {
  const n = notifee();
  if (!n) return "unavailable";
  const one = async (id: string, label: string): Promise<string> => {
    const c = await n.getChannel(id).catch(() => null);
    if (!c) return `${label}: not created yet`;
    const importance = IMPORTANCE_WORDS[Number(c.importance)] ?? String(c.importance);
    return `${label}: ${c.blocked ? "BLOCKED" : "on"}, sound ${c.sound ? c.sound : "OFF"}, ${importance}`;
  };
  const parts = await Promise.all([one(ORDERS_CHANNEL_ID, "Order push"), one(OFFER_RING_CHANNEL_ID, "Ring")]);
  return parts.join(" · ");
}

// ─── A press on the ring → applied by Home to that exact offer ───────────────

let pending: OfferTap | null = null;
const pendingListeners = new Set<() => void>();

/** The last press, once (Home expires and applies it: lib/offerAlertRules resolveOfferTap). */
export function takePendingOfferTap(): OfferTap | null {
  const p = pending;
  pending = null;
  return p;
}

export function onPendingOfferTap(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

/**
 * Notifee foreground and background events and the cold-start press. Stops
 * the pressed ring, hides an ignored offer on this phone, and parks the tap
 * for Home. Async so the background handler can wait for the storage write.
 */
export async function handleOfferAlertEvent(
  type: number,
  detail: { notification?: { id?: string; data?: Record<string, unknown> }; pressAction?: { id?: string } }
): Promise<void> {
  const mod = notifeeMod;
  if (!mod) return;
  if (type !== mod.EventType.PRESS && type !== mod.EventType.ACTION_PRESS) return;
  const press = readOfferAlertPress(detail);
  if (!press) {
    // Android opened the lock-screen card by itself: nobody answered yet.
    logEvent("ring", "request card shown over the lock screen");
    return;
  }
  if (press.notificationId) await notifee()?.cancelNotification(press.notificationId).catch(() => undefined);
  const { tap } = press;
  logEvent("ring", `ring ${tap.action === "open" ? "tapped" : tap.action}${tap.offerId ? "" : " (no offer id)"}`);
  if (tap.action === "ignore" && tap.offerId) {
    // Read and merge, not overwrite: Home may have written its own list meanwhile.
    try {
      const raw = await AsyncStorage.getItem(IGNORED_OFFERS_KEY);
      await AsyncStorage.setItem(IGNORED_OFFERS_KEY, mergeIgnoredOffer(raw, tap.offerId));
    } catch {
      // Worst case the offer shows again on Home.
    }
  }
  parkTap(tap);
}

function parkTap(tap: OfferTap): void {
  pending = tap;
  pendingListeners.forEach((l) => {
    try {
      l();
    } catch {
      // A listener must not break the alert handling.
    }
  });
}

// modules/device-lock: absent in Expo Go, on iOS and in builds from before
// it; takeOpenRequest is absent in builds from before it was added.
const deviceLock =
  Platform.OS === "android"
    ? requireOptionalNativeModule<{ takeOpenRequest?: () => boolean }>("NearNowDeviceLock")
    : null;

/**
 * "Open request" on the lock-screen card opens the app with no Notifee press,
 * so a warm app would stay on whatever screen was last open while the ring
 * goes on. Park the same "open" tap a notification tap gives: Home pulls it
 * and comes forward.
 */
function takeLockScreenCardOpen(): void {
  let requested = false;
  try {
    requested = typeof deviceLock?.takeOpenRequest === "function" && deviceLock.takeOpenRequest() === true;
  } catch {
    requested = false;
  }
  if (!requested) return;
  logEvent("ring", "lock-screen card: Open request");
  parkTap(lockScreenCardTap());
}

let foregroundSub: (() => void) | null = null;
let appStateSub: NativeEventSubscription | null = null;
// The launch press is handled once per run: a second pass could send an
// Accept again.
let initialChecked = false;

/** Call once signed in (app/_layout.tsx). Safe to call again. */
export async function setupOfferAlertHandling(): Promise<void> {
  const n = notifee();
  const mod = notifeeMod;
  if (!n || !mod) return;
  try {
    if (!foregroundSub) {
      foregroundSub = n.onForegroundEvent(({ type, detail }) => void handleOfferAlertEvent(type, detail));
    }
    if (!appStateSub) {
      appStateSub = AppState.addEventListener("change", (state) => {
        if (state === "active") takeLockScreenCardOpen();
      });
    }
    // Already in front (a cold start from the card): no "change" comes.
    if (appActive()) takeLockScreenCardOpen();
    if (initialChecked) return;
    initialChecked = true;
    // Cold start from the ring: the press happened before any JS existed.
    const initial = await n.getInitialNotification();
    if (initial) {
      await handleOfferAlertEvent(mod.EventType.PRESS, {
        notification: initial.notification as { id?: string; data?: Record<string, unknown> },
        pressAction: initial.pressAction,
      });
    }
  } catch {
    // best effort
  }
}

// ─── Phone settings the ring depends on (lib/alertSetup.ts) ──────────────────

/** Null where it cannot be read. */
export async function isBatteryOptimized(): Promise<boolean | null> {
  const n = notifee();
  if (!n) return null;
  try {
    return await n.isBatteryOptimizationEnabled();
  } catch {
    return null;
  }
}

/** The phone maker's own power manager page (Xiaomi, Vivo, Oppo…), if this phone has one. */
export async function hasPowerManagerPage(): Promise<boolean> {
  const n = notifee();
  if (!n) return false;
  try {
    const info = await n.getPowerManagerInfo();
    return !!info?.activity;
  } catch {
    return false;
  }
}

/** The system list where the app can be set to "Unrestricted" / "Don't optimise". Needs no permission. */
export async function openBatteryOptimizationSettings(): Promise<boolean> {
  const n = notifee();
  if (!n) return false;
  await n.openBatteryOptimizationSettings();
  return true;
}

export async function openPowerManagerSettings(): Promise<boolean> {
  const n = notifee();
  if (!n) return false;
  await n.openPowerManagerSettings();
  return true;
}
