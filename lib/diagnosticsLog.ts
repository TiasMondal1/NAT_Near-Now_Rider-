/**
 * The on-phone activity log and health counters (logic and limits in
 * lib/diagnosticsRules.ts), wired to AsyncStorage and the app state.
 *
 * Stays on the phone. Nothing here touches the network: the log leaves the
 * phone only inside a problem or crash report (lib/problemReport.ts) or when
 * a developer shares it from the developer tools.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { AppState, type AppStateStatus } from "react-native";
import { createActivityLog, formatLog, type LogEntry } from "./diagnosticsRules";

export type { Health, LogEntry, LogKind, RequestOutcome } from "./diagnosticsRules";
export { formatEntry } from "./diagnosticsRules";
/** An error message safe for the log: long digit runs blanked. */
export { scrubDigits as scrubbedMessage } from "./diagnosticsRules";

// One per JS context. The background location task, when the app was killed,
// runs in its own context: its saves load the saved log first (saveNow), so
// they add to it instead of replacing it.
const log = createActivityLog(AsyncStorage);

export const health = log.health;
export const logEvent = log.logEvent;
export const noteRequest = log.noteRequest;
export const notePush = log.notePush;
export const getLogEntries = log.getEntries;
export const clearLog = log.clear;
export const saveLogNow = log.saveNow;
export const hydrateLog = log.hydrate;

/** The whole log as text, oldest first. */
export function formatActivityLog(limit?: number, list: readonly LogEntry[] = log.getEntries()): string {
  return formatLog(list, limit);
}

let started = false;

/** Once, at start-up (app/_layout.tsx): load the saved log and note app state changes. */
export function startDiagnosticsLog(): void {
  if (started) return;
  started = true;
  void log.hydrate().then(() => log.logEvent("app", `started (${AppState.currentState})`));
  let last: AppStateStatus = AppState.currentState;
  AppState.addEventListener("change", (next) => {
    if (next === last) return;
    last = next;
    log.logEvent("app", next === "active" ? "opened" : next === "background" ? "went to background" : next);
    // The app may be killed in the background without another chance to save.
    if (next === "background") void log.saveNow();
  });
}
