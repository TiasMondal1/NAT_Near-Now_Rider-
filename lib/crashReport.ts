/**
 * "The app closed unexpectedly last time": noticed on the next start, and a
 * report is sent automatically, without asking (components/CrashAutoReporter,
 * lib/problemReport). Ported from the shopkeeper app (a86b503).
 *
 * Sentry records the crash itself on its own. Two signals say the last run
 * went wrong:
 *  - Sentry's native crashedLastRun() (a native crash);
 *  - our marker, written on a fatal JavaScript error (lib/crashReporting.ts)
 *    or when the "Something went wrong" screen appears (ErrorBoundary). Best
 *    effort: the app may die before the write lands.
 * Each crash is reported once: the marker is removed when it is read.
 * Pure parts (marker, note, daily cap) are in lib/diagnosticsRules.ts.
 */
import * as Sentry from "@sentry/react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { logEvent, saveLogNow } from "./diagnosticsLog";
import {
  AUTO_REPORTS_KEY,
  CRASH_MARKER_KEY,
  claimAutoReportSlot as claimSlot,
  crashMarker,
  parseCrashMarker,
  scrubDigits,
  type CrashInfo,
  type CrashKind,
} from "./diagnosticsRules";

export type { CrashInfo, CrashKind } from "./diagnosticsRules";
export { crashNote, MAX_AUTO_REPORTS_PER_DAY } from "./diagnosticsRules";

/** Called from the fatal error handler and the error boundary. Never throws. */
export async function markCrash(kind: Exclude<CrashKind, "native-crash">, message: string, now: number = Date.now()): Promise<void> {
  try {
    logEvent("error", `${kind === "fatal-error" ? "FATAL" : "error screen"}: ${scrubDigits(String(message))}`, now);
    await Promise.all([AsyncStorage.setItem(CRASH_MARKER_KEY, crashMarker(kind, message, now)), saveLogNow()]);
  } catch {
    // nothing more to do while crashing
  }
}

let checked: Promise<CrashInfo | null> | null = null;

/** Once per app start: did the last run crash? Clears the marker. */
export function checkLastRunCrash(): Promise<CrashInfo | null> {
  if (!checked) {
    checked = (async () => {
      const [raw, native] = await Promise.all([
        AsyncStorage.getItem(CRASH_MARKER_KEY).catch(() => null),
        // Only with a DSN: without Sentry.init there is no client to ask.
        Sentry.getClient() ? Sentry.crashedLastRun().catch(() => null) : Promise.resolve(null),
      ]);
      // Removed only if it is still the one read: a crash at start (markCrash
      // while the read was in flight) writes a new marker, and removing that
      // one would mean this run's crash is never reported. A marker carries
      // its own time, so the same text is the same crash.
      if (raw) {
        const still = await AsyncStorage.getItem(CRASH_MARKER_KEY).catch(() => null);
        if (still === raw) await AsyncStorage.removeItem(CRASH_MARKER_KEY).catch(() => {});
      }
      const info: CrashInfo | null = parseCrashMarker(raw) ?? (native ? { kind: "native-crash", at: null, message: "" } : null);
      if (info) logEvent("app", `previous run ended badly: ${info.kind}${info.message ? `: ${info.message}` : ""}`);
      return info;
    })();
  }
  return checked;
}

/** Takes one of today's automatic report slots; false once they are used up. */
export async function claimAutoReportSlot(now: number = Date.now()): Promise<boolean> {
  try {
    const { allowed, next } = claimSlot(await AsyncStorage.getItem(AUTO_REPORTS_KEY), now);
    if (!allowed) {
      logEvent("app", "automatic report skipped: daily limit reached");
      return false;
    }
    await AsyncStorage.setItem(AUTO_REPORTS_KEY, JSON.stringify(next));
    return true;
  } catch {
    return true;
  }
}
