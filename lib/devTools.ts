/**
 * Developer tools — testing and support aids.
 *
 * Every build carries them, production included (lib/devToolsRules.ts
 * DEV_TOOLS_IN_BUILD), and they start hidden on every phone. Tapping the
 * build number seven times (components/BuildVersionLabel.tsx, on Profile and
 * on the login screen) asks for the password, and the right one unlocks them
 * on this phone; the switch on the tools screen locks them again. Anything a
 * rider could reach (screens by deep link, the demo login, demo orders) checks
 * the per-phone flag (isDevToolsEnabled / devToolsUnlockedNow), never only
 * the build flag.
 *
 *  - Functional checks: lib/diagnostics.ts.
 *  - Demo order: a pretend delivery (lib/demoDelivery.ts) that the real
 *    screens run against. It is plugged into apiFetch here and never reaches
 *    the backend.
 *  - Test notification: a local notification on the order-alert channel.
 *  - Saved demo login: reuse one real OTP login instead of paying for an SMS
 *    on every re-login. The token is the one a real login stores; nothing is
 *    bypassed on the server.
 */
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Location from "expo-location";
import * as SecureStore from "expo-secure-store";
import { apiFetch, setApiInterceptor } from "../constants/api";
import { getSession, type UserSession } from "../session";
import { createDevToolsFlag, createPasswordGuard, DEV_TOOLS_IN_BUILD } from "./devToolsRules";
import { logEvent } from "./diagnosticsLog";
import {
  createDemoDelivery,
  handleDemoRequest,
  isDemoRequest,
  transformDemoResponse,
  type DemoDelivery,
  type DemoScenario,
} from "./demoDelivery";
import { DEMO_QR_IMAGE } from "./demoQrImage";
import { ensureOrdersChannel, ORDERS_CHANNEL_ID, ORDER_CHIME_SOUND } from "./orderAlertChannel";

/** Compiled into this build (always true now; see lib/devToolsRules.ts). Not the same as unlocked. */
export const DEV_TOOLS_AVAILABLE: boolean = DEV_TOOLS_IN_BUILD;

// expo-notifications is unsupported in Expo Go (SDK 53+); same conditional
// require as app/_layout.tsx, which loads it anyway, so this costs nothing.
export const IS_EXPO_GO = Constants.executionEnvironment === "storeClient";
let Notifications: typeof import("expo-notifications") | null = null;
if (DEV_TOOLS_AVAILABLE && !IS_EXPO_GO) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Notifications = require("expo-notifications");
}
/** expo-notifications for the tools and checks; null in Expo Go. */
export const DevNotifications = Notifications;

// ─── Unlocked on this phone ──────────────────────────────────────────────────

const flag = createDevToolsFlag(AsyncStorage);

/** Unlocked on this phone? One storage read per run, then memory. */
export function isDevToolsEnabled(): Promise<boolean> {
  return flag.isEnabled();
}

/**
 * Synchronous answer for code that cannot wait (the demo order's request
 * interceptor). False until the flag has been read once; app/_layout.tsx
 * reads it at start-up.
 */
export function devToolsUnlockedNow(): boolean {
  return flag.unlockedNow();
}

export function onDevToolsEnabledChange(listener: (v: boolean) => void): () => void {
  return flag.onChange(listener);
}

export async function setDevToolsEnabled(v: boolean): Promise<void> {
  logEvent("action", v ? "developer tools unlocked" : "developer tools locked");
  await flag.set(v);
}

// Locking the tools must not leave a pretend order on Home, or a scheduled
// demo alert that rings after the phone is handed back.
flag.onChange((v) => {
  if (!v) removeDemoDelivery();
});

/** Whether the tools are unlocked on this phone; follows the switch live. */
export function useDevToolsEnabled(): boolean {
  const [enabled, setEnabled] = useState(() => flag.unlockedNow());
  useEffect(() => {
    let active = true;
    void flag.isEnabled().then((v) => {
      if (active) setEnabled(v);
    });
    const off = flag.onChange(setEnabled);
    return () => {
      active = false;
      off();
    };
  }, []);
  return enabled;
}

// ─── Password ────────────────────────────────────────────────────────────────

/**
 * The unlock prompt's wrong-try count and lock (lib/devToolsRules.ts): 5
 * wrong in a row lock it for 60 s, and closing the app does not reset that.
 * Loaded when this module loads, well before 7 taps are done.
 */
const passwordGuard = createPasswordGuard(AsyncStorage);
void passwordGuard.load();

export const loadPasswordLock = (): Promise<void> => passwordGuard.load();
export const passwordLockRemainingMs = (): number => passwordGuard.remainingMs();
export function tryDevToolsPassword(input: string): "ok" | "wrong" | "locked" {
  const result = passwordGuard.attempt(input);
  // The result only, never what was typed.
  if (result !== "ok") logEvent("action", `developer tools password ${result}`);
  return result;
}

// ─── Saved demo login ────────────────────────────────────────────────────────

const DEMO_SESSION_KEY = "dev_demo_session_v1";

export async function saveDemoSession(session: UserSession): Promise<void> {
  if (!(await isDevToolsEnabled())) return;
  // The Realtime bridge tokens are left out: the refresh token is single-use
  // and rotates while the app runs, so a saved copy would be stale (and the
  // pair would not fit in one SecureStore entry). After a demo login the app
  // runs on polling; do a real OTP login to test Realtime.
  const copy: UserSession = { token: session.token, expiresAt: session.expiresAt, user: session.user };
  await SecureStore.setItemAsync(DEMO_SESSION_KEY, JSON.stringify(copy));
}

export async function loadDemoSession(): Promise<UserSession | null> {
  if (!(await isDevToolsEnabled())) return null;
  try {
    const raw = await SecureStore.getItemAsync(DEMO_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UserSession;
    if (!parsed?.token || !parsed?.user?.id) return null;
    if (parsed.expiresAt && parsed.expiresAt < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function clearDemoSession(): Promise<void> {
  await SecureStore.deleteItemAsync(DEMO_SESSION_KEY).catch(() => {});
}

// ─── Local notifications ─────────────────────────────────────────────────────

type Scheduled = { ok: true; id: string } | { ok: false; reason: string };

/** `seconds` 0 shows it straight away, on the same channel. */
async function scheduleLocalNotification(
  title: string,
  body: string,
  seconds: number,
  data: Record<string, unknown>
): Promise<Scheduled> {
  if (!Notifications) {
    return { ok: false, reason: IS_EXPO_GO ? "Notifications need a dev or preview build, not Expo Go." : "Not available in this build." };
  }
  try {
    const { status } = await Notifications.getPermissionsAsync();
    if (status !== "granted") return { ok: false, reason: "Notification permission is not granted." };
    if (Platform.OS === "android") await ensureOrdersChannel(Notifications);
    const id = await Notifications.scheduleNotificationAsync({
      content: { title, body, sound: ORDER_CHIME_SOUND, data },
      trigger:
        seconds <= 0
          ? { channelId: ORDERS_CHANNEL_ID }
          : {
              type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
              seconds: Math.max(1, Math.round(seconds)),
              channelId: ORDERS_CHANNEL_ID,
            },
    });
    return { ok: true, id };
  } catch (e: any) {
    return { ok: false, reason: e?.message || "Couldn't schedule the notification." };
  }
}

/** A local notification on the order-alert channel, with the order chime. */
export async function sendTestNotification(delaySeconds = 5): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!(await isDevToolsEnabled())) return { ok: false, reason: "Developer tools are locked." };
  logEvent("action", "test notification");
  const res = await scheduleLocalNotification(
    "Test notification",
    "If you can see and hear this, order alerts work on this phone.",
    delaySeconds,
    { type: "dev_test" }
  );
  return res.ok ? { ok: true } : res;
}

// ─── Demo order ──────────────────────────────────────────────────────────────

/** Delay between tapping "Simulate" and the offer arriving. */
export const DEMO_ORDER_DELAY_MS = 10_000;
/**
 * The scheduled notification is only the back-up for an app that is not
 * running when the offer is due: it is due this long after the offer, and
 * cancelled when the app is alive to show the offer itself (mirrors the
 * shopkeeper fix c24f847, where Android 14 delayed scheduled alerts).
 */
const DEMO_BACKUP_ALERT_MS = 3_000;

let demo: DemoDelivery | null = null;
let demoTimer: ReturnType<typeof setTimeout> | null = null;
let demoNotificationId: string | null = null;
let interceptorInstalled = false;
/**
 * "demo": the demo order changed; only an intercepted demo request answers.
 * "refresh": the tools' Refresh, which sends real requests, so Home routes it
 * through its polls' guards instead of fetching next to a pending poll.
 */
export type OrderListsChange = "demo" | "refresh";
const demoListeners = new Set<(change: OrderListsChange) => void>();

function emitDemoOrdersChanged(change: OrderListsChange = "demo"): void {
  demoListeners.forEach((listener) => {
    try {
      listener(change);
    } catch {
      // A screen's refresh failing is not the tools' problem.
    }
  });
}

/**
 * Called whenever the demo order appears in, or leaves, the offers or the
 * active orders, and by the developer tools' "Refresh orders". Home listens
 * so it refetches at once: a demo order has no Realtime row to announce it.
 * Subscribing is free; it fires only from the unlocked tools.
 */
export function onDemoOrdersChanged(listener: (change: OrderListsChange) => void): () => void {
  demoListeners.add(listener);
  return () => {
    demoListeners.delete(listener);
  };
}

export function getDemoDelivery(): DemoDelivery | null {
  return demo;
}

/** Developer tools "Refresh orders": Home refetches its offers and active order now. */
export function refreshOrderListsNow(): void {
  if (!devToolsUnlockedNow()) return;
  emitDemoOrdersChanged("refresh");
}

function installInterceptor(): void {
  if (interceptorInstalled) return;
  interceptorInstalled = true;
  setApiInterceptor({
    handle: (req) => {
      if (!isDemoRequest(req.path)) return undefined;
      const before = demo?.stage;
      try {
        // Locked: a demo id gets the "gone" answer and never the network.
        return handleDemoRequest(devToolsUnlockedNow() ? demo : null, req, Date.now());
      } finally {
        // Accepted, taken or delivered: the lists on Home just changed. Off
        // the request's own call stack, so the caller finishes first.
        if (demo?.stage !== before) setTimeout(() => emitDemoOrdersChanged("demo"), 0);
      }
    },
    transform: (req, data) => transformDemoResponse(devToolsUnlockedNow() ? demo : null, req, data, Date.now()),
  });
}

function stopDemoTimers(): void {
  if (demoTimer) {
    clearTimeout(demoTimer);
    demoTimer = null;
  }
  if (demoNotificationId && Notifications) {
    void Notifications.cancelScheduledNotificationAsync(demoNotificationId).catch(() => {});
  }
  demoNotificationId = null;
}

function removeDemoDelivery(): void {
  stopDemoTimers();
  if (!demo) return;
  demo = null;
  emitDemoOrdersChanged();
}

/**
 * The offer is due: alert the way a real offer push does. The notification
 * goes up now on the order channel (a real push's system notification; in the
 * foreground its sound is muted by app/_layout.tsx and its arrival tells Home
 * to fetch), and Home is told to refetch, so the offer shows and the in-app
 * ring (lib/orderRing.ts) takes over exactly as for a real order. With the
 * app in the background Home's hand-off (lib/useOfferRingHandoff.ts) raises
 * the ringing lock-screen alert for it instead, and removes this banner once
 * that is on screen, the same as for a real request's push.
 */
function demoOfferDue(created: DemoDelivery): void {
  demoTimer = null;
  if (demo !== created || !devToolsUnlockedNow()) return;
  if (demoNotificationId && Notifications) {
    void Notifications.cancelScheduledNotificationAsync(demoNotificationId).catch(() => {});
  }
  demoNotificationId = null;
  logEvent("order", `demo offer due (${AppState.currentState})`);
  void scheduleLocalNotification(
    "New order request",
    `Demo order #${created.orderCode} · ${created.stops.length} stores`,
    0,
    { type: "new_order_offer", demo: true }
  );
  emitDemoOrdersChanged();
}

let demoStarting: Promise<{ ok: true; notification: string | null } | { ok: false; reason: string }> | null = null;

/**
 * Raise a pretend order. The offer appears on Home after `delayMs` (the rider
 * has to be online to see offers) together with a real local notification,
 * so leaving the app or locking the phone tests the alert too. A second call
 * while one is starting gets the same answer (double tap).
 */
export function startDemoDelivery(
  scenario: DemoScenario,
  delayMs: number = DEMO_ORDER_DELAY_MS
): Promise<{ ok: true; notification: string | null } | { ok: false; reason: string }> {
  if (!demoStarting) {
    demoStarting = startDemoDeliveryOnce(scenario, delayMs).finally(() => {
      demoStarting = null;
    });
  }
  return demoStarting;
}

async function startDemoDeliveryOnce(
  scenario: DemoScenario,
  delayMs: number
): Promise<{ ok: true; notification: string | null } | { ok: false; reason: string }> {
  if (!(await isDevToolsEnabled())) return { ok: false, reason: "Developer tools are locked." };
  const session = await getSession();
  if (!session?.token || session.needsSignupCompletion) return { ok: false, reason: "Log in first." };

  removeDemoDelivery();

  // A demo order must never sit in front of real work.
  try {
    const res = await apiFetch<{ orders?: unknown[] }>("/delivery-partner/orders?status=active", {}, session.token, 0);
    if ((res.orders?.length ?? 0) > 0) {
      return { ok: false, reason: "You have a real delivery in progress. Finish it before starting a demo order." };
    }
  } catch {
    return {
      ok: false,
      reason: "Couldn't reach the server. The demo order is shown inside the app's real lists, so it needs a working connection.",
    };
  }

  let near: { lat: number; lng: number } | null = null;
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    const loc = status === "granted" ? await Location.getLastKnownPositionAsync() : null;
    if (loc) near = { lat: loc.coords.latitude, lng: loc.coords.longitude };
  } catch {
    // No fix: the demo uses a default location.
  }

  // Locked while the checks above were waiting.
  if (!devToolsUnlockedNow()) return { ok: false, reason: "Developer tools are locked." };

  const created = createDemoDelivery({ now: Date.now(), delayMs, scenario, near, qrImageUrl: DEMO_QR_IMAGE });
  demo = created;
  installInterceptor();
  logEvent("order", `demo order started (${scenario})`);
  demoTimer = setTimeout(() => demoOfferDue(created), delayMs + 50);

  // Back-up only: for an app that is not running when the offer is due.
  const scheduled = await scheduleLocalNotification(
    "New order request",
    `Demo order #${created.orderCode} · ${created.stops.length} stores`,
    (delayMs + DEMO_BACKUP_ALERT_MS) / 1000,
    { type: "new_order_offer", demo: true }
  );
  // Cancelled, replaced, locked or already shown while it was being scheduled.
  if (demo !== created || !demoTimer) {
    if (scheduled.ok && Notifications) void Notifications.cancelScheduledNotificationAsync(scheduled.id).catch(() => {});
    if (demo !== created) return { ok: false, reason: "The demo order was cancelled." };
    return { ok: true, notification: null };
  }
  demoNotificationId = scheduled.ok ? scheduled.id : null;
  return { ok: true, notification: scheduled.ok ? null : scheduled.reason };
}

/**
 * End the demo order. Before it is accepted it simply disappears. Once
 * accepted it turns into a cancelled order, so the delivery screen's "order
 * was cancelled" path runs on its next refresh.
 */
export function cancelDemoDelivery(): void {
  logEvent("order", "demo order cancelled");
  stopDemoTimers();
  if (!demo) return;
  if (demo.stage === "accepted") demo.stage = "cancelled";
  else demo = null;
  emitDemoOrdersChanged();
}
