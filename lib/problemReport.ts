/**
 * "Report a problem" (Profile, developer tools) and the automatic report after
 * a crash (components/CrashAutoReporter): sends this phone's recent activity
 * log (lib/diagnosticsLog) and a health snapshot to the Near & Now team.
 * Ported from the shopkeeper app (a86b503).
 *
 * Where it goes: Sentry, as one event per report with the full log as a text
 * attachment and the last lines on the event itself. Without Sentry (no DSN,
 * or a dev client, where Sentry sends nothing) a manual report opens the
 * phone's share sheet instead, and an automatic one is not sent.
 *
 * The shopkeeper app also files a support message so the report shows in the
 * admin panel's support inbox. The backend has no delivery-partner route for
 * that (only POST /store-owner/support-messages, shopkeeper auth), and the
 * backend is frozen, so rider reports reach Sentry only for now.
 *
 * Never included: tokens, OTPs, pickup codes, phone numbers, names,
 * addresses, coordinates, order contents. The only id is the rider's internal
 * user id.
 */
import * as Sentry from "@sentry/react-native";
import { Platform } from "react-native";
import * as Location from "expo-location";
import { API_BASE } from "../constants/api";
import { APP_ENV } from "../constants/config";
import { getSession } from "../session";
import { APP_VERSION, BUILD_NUMBER } from "./appVersion";
import { BACKGROUND_LOCATION_TASK, getLastLocationServiceCheck } from "./backgroundLocationTask";
import { isCrashReportingActive } from "./crashReporting";
import { getLogEntries, health, logEvent, saveLogNow } from "./diagnosticsLog";
import {
  buildReportText,
  describeHealth,
  formatLog,
  REPORT_COOLDOWN_MS,
  type DeviceSnapshot,
} from "./diagnosticsRules";
import { getOrderAlertPermission, isOrderRinging } from "./orderRing";
import { getLastPushRegistration } from "./pushRegistration";
import { describeOrderAlertChannels } from "./offerRingAlert";

export { REPORT_COOLDOWN_MS } from "./diagnosticsRules";

/** Lines kept on the Sentry event itself (the attachment has all of them). */
const EVENT_LINES = 60;
/** Lines in the share-sheet fallback (chat apps cut very long messages). */
const SHARE_LINES = 120;
/** The longest a report waits for Sentry to send it; offline, Sentry keeps it for later. */
const FLUSH_WAIT_MS = 8_000;

let lastReportAt = 0;

/** Every read here is local and never throws: a diagnostics read must not break a report. */
async function settle<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

function deviceName(): string {
  // Platform.constants avoids adding expo-device (a native module) for one line.
  const c = Platform.constants as { Brand?: string; Model?: string; Manufacturer?: string; systemName?: string };
  return [c.Manufacturer ?? c.Brand, c.Model].filter(Boolean).join(" ") || c.systemName || Platform.OS;
}

export async function deviceSnapshot(): Promise<DeviceSnapshot> {
  const [permission, foreground, background, sharing, session, alertChannels] = await Promise.all([
    settle(() => getOrderAlertPermission(), null),
    settle(() => Location.getForegroundPermissionsAsync().then((p) => p.status as string), "unknown"),
    settle(() => Location.getBackgroundPermissionsAsync().then((p) => p.status as string), "unknown"),
    settle(() => Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK), null as boolean | null),
    settle(() => getSession(), null),
    settle(() => describeOrderAlertChannels(), "unknown"),
  ]);
  const push = getLastPushRegistration();
  const serviceCheck = getLastLocationServiceCheck();
  return {
    version: APP_VERSION,
    build: BUILD_NUMBER ?? "?",
    environment: __DEV__ ? `${APP_ENV} (dev client)` : APP_ENV,
    apiBase: API_BASE.replace(/^https?:\/\//, ""),
    os: `${Platform.OS} ${String(Platform.Version)}`,
    device: deviceName(),
    notifications: permission == null ? "unknown" : permission.granted ? "allowed" : "NOT allowed",
    pushRegistered: push ? `${push.ok ? "registered" : "NOT registered"} (${push.detail})` : "not tried in this run",
    locationPermission: `while using ${foreground}, all the time ${background}`,
    locationSharing:
      sharing == null
        ? "unknown"
        : `${sharing ? "running" : "not running"}${serviceCheck ? ` (last start: ${serviceCheck.detail})` : ""}`,
    ringing: isOrderRinging() ? "yes" : "no",
    realtime: session?.token ? (session.supabaseSession ? "Realtime session" : "polling only") : "signed out",
    // Sound or pop-up turned off on the phone, readable remotely.
    alertChannels,
  };
}

export type ReportResult =
  | { kind: "sent"; ref: string }
  | { kind: "share"; text: string }
  | { kind: "too-soon"; waitMs: number }
  | { kind: "failed"; error: string };

export type ReportOptions = {
  /** Sent by the app after a crash, not by the rider: never opens the share sheet, no cooldown. */
  auto?: boolean;
};

export async function sendProblemReport(note: string, now: number = Date.now(), opts: ReportOptions = {}): Promise<ReportResult> {
  if (!opts.auto && lastReportAt && now - lastReportAt < REPORT_COOLDOWN_MS) {
    return { kind: "too-soon", waitMs: REPORT_COOLDOWN_MS - (now - lastReportAt) };
  }
  logEvent("action", opts.auto ? "automatic report after a crash" : "problem report requested");
  await saveLogNow();
  const [snapshot, session] = await Promise.all([deviceSnapshot(), settle(() => getSession(), null)]);
  const userId = session?.user?.id ?? null;
  const base = { note, snapshot, health, entries: getLogEntries(), userId, now };

  if (!isCrashReportingActive()) {
    if (opts.auto) {
      // Nothing can leave the phone: do not say "sent".
      logEvent("action", "automatic report not sent (crash reporting is off in this build)");
      return { kind: "failed", error: "Crash reporting is off in this build" };
    }
    return { kind: "share", text: buildReportText({ ...base, lines: SHARE_LINES }) };
  }

  try {
    let eventId = "";
    Sentry.withScope((scope) => {
      scope.setLevel(opts.auto ? "error" : "warning");
      scope.setTag("report", opts.auto ? "automatic" : "problem");
      if (userId) scope.setUser({ id: userId });
      scope.setFingerprint(["rider-problem-report", opts.auto ? "automatic" : "manual"]);
      scope.setContext("problem_report", {
        note: note.trim().slice(0, 500) || "(not described)",
        ...snapshot,
        health: describeHealth(health, now).join("\n"),
        recent_activity: formatLog(getLogEntries(), EVENT_LINES),
      });
      scope.addAttachment({ filename: "rider-activity-log.txt", data: buildReportText(base), contentType: "text/plain" });
      eventId = Sentry.captureMessage(
        `Rider ${opts.auto ? "automatic" : "problem"} report: ${note.trim().slice(0, 80) || "no description"}`
      );
    });
    if (!eventId) return { kind: "failed", error: "Could not create the report. Please try again." };
    // Only the rider's own reports start the cooldown: an automatic crash
    // report must not block the note they write right after it.
    if (!opts.auto) lastReportAt = now;

    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Sentry.flush().catch(() => false),
      new Promise((resolve) => {
        flushTimer = setTimeout(() => resolve(undefined), FLUSH_WAIT_MS);
      }),
    ]);
    if (flushTimer) clearTimeout(flushTimer);

    const ref = eventId.slice(0, 8);
    logEvent("action", `${opts.auto ? "automatic report" : "problem report"} sent #${ref}`);
    return { kind: "sent", ref };
  } catch (e) {
    return { kind: "failed", error: e instanceof Error ? e.message : "Could not send the report" };
  }
}
