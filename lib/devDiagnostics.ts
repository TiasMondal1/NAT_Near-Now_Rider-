/**
 * Developer tools: "fix a stuck app" actions (components/dev/DiagnosticsPanel),
 * ported from the shopkeeper app (a86b503) and adapted to the rider. Each
 * runs only when tapped; nothing here polls or adds a request on its own, and
 * a button makes a request only when its label says so. Every action is noted
 * in the activity log.
 */
import * as TaskManager from "expo-task-manager";
import { API_BASE } from "../constants/api";
import { BACKGROUND_LOCATION_TASK, stopBackgroundLocationTracking } from "./backgroundLocationTask";
import { DevNotifications, refreshOrderListsNow } from "./devTools";
import { logEvent } from "./diagnosticsLog";
import { stopOrderRing } from "./orderRing";
import { getLastPushRegistration, registerForOrderPushes } from "./pushRegistration";
import { invalidateRiderProfileShared } from "./riderVerification";
import { invalidateUnreadNotificationsCache } from "./unreadNotificationsCache";

/** Home refetches its offers and active order now (through its own polls' fetchers). */
export function refreshOrdersNow(): void {
  logEvent("action", "refresh orders now");
  refreshOrderListsNow();
}

/**
 * Silence a ring that will not stop and clear the notification tray. Home
 * starts the ring again only when its offers change.
 */
export async function stopAllAlerts(): Promise<void> {
  logEvent("action", "stop ringing and clear alerts");
  stopOrderRing();
  await DevNotifications?.dismissAllNotificationsAsync().catch(() => {});
}

/**
 * Reset background location sharing. Android can kill the service while the
 * task stays registered, and then the next start returns early because it
 * looks running; stopping clears that, and Home starts it again the next time
 * the app goes to the background while the rider is online. It is never
 * started from here: going online is Home's job.
 */
export async function resetLocationSharing(): Promise<"reset" | "not-running"> {
  const registered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK).catch(() => false);
  if (!registered) return "not-running";
  logEvent("action", "reset location sharing");
  await stopBackgroundLocationTracking();
  return "reset";
}

/**
 * Fetch the push token and send it to the server again, waiting for the
 * server's answer (the server upserts, so a second send is harmless). Never
 * shows the permission prompt.
 */
export async function reRegisterPush(): Promise<{ ok: true } | { ok: false; reason: string }> {
  logEvent("action", "re-register push token");
  try {
    if (await registerForOrderPushes({ prompt: false })) return { ok: true };
    return { ok: false, reason: getLastPushRegistration()?.detail ?? "not available in this build" };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : "failed" };
  }
}

/** Drop the in-memory answers screens reuse (not the login), then refetch orders. */
export function clearCachedData(): void {
  logEvent("action", "clear cached data");
  invalidateUnreadNotificationsCache();
  invalidateRiderProfileShared();
  refreshOrderListsNow();
}

export type PingResult = { ok: boolean; ms: number; detail: string };

/** One GET to the server's /health, timed. */
export async function pingServer(timeoutMs = 10_000): Promise<PingResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: controller.signal });
    const ms = Date.now() - started;
    const body: { uptimeSeconds?: unknown } | null = await res.json().catch(() => null);
    const detail = res.ok
      ? `HTTP ${res.status}${typeof body?.uptimeSeconds === "number" ? `, server up ${Math.round(body.uptimeSeconds / 60)} min` : ""}`
      : `HTTP ${res.status}`;
    logEvent("action", `ping server: ${detail} in ${ms} ms`);
    return { ok: res.ok, ms, detail };
  } catch (e) {
    const ms = Date.now() - started;
    const detail = controller.signal.aborted ? `no answer in ${Math.round(timeoutMs / 1000)} s` : e instanceof Error ? e.message : "failed";
    logEvent("action", `ping server failed: ${detail}`);
    return { ok: false, ms, detail };
  } finally {
    clearTimeout(timer);
  }
}
