import * as Sentry from "@sentry/react-native";
import Constants from "expo-constants";
import { APP_ENV } from "../constants/config";
import { markCrash } from "./crashReport";
import { logEvent, scrubbedMessage } from "./diagnosticsLog";

/**
 * Crash reporting. Enabled only when EXPO_PUBLIC_SENTRY_DSN is set at build
 * time (or `extra.sentryDsn` in app.config.js); without a DSN every call here
 * is a no-op, so dev builds and forks stay silent. The ErrorBoundary and the
 * root layout call `captureException`; Sentry's own native handlers pick up
 * uncaught JS errors and native crashes once `initCrashReporting()` has run.
 *
 * Source-map upload (for readable production stack traces) needs the
 * `@sentry/react-native/expo` config plugin plus SENTRY_AUTH_TOKEN on the
 * build machine — see README.
 */
const extra = (Constants.expoConfig?.extra ?? {}) as { sentryDsn?: string };
const DSN = process.env.EXPO_PUBLIC_SENTRY_DSN || extra.sentryDsn || "";

let initialised = false;
let fatalHookInstalled = false;

/**
 * Wrap the global JS error handler so a fatal error leaves a marker for the
 * next start (lib/crashReport.ts: the automatic report). Installed after
 * Sentry.init, and it always calls the previous handler (Sentry's, or React
 * Native's own), or Sentry would lose fatal errors. Also without a DSN, so the
 * activity log still records the crash.
 */
function installFatalErrorHook(): void {
  if (fatalHookInstalled) return;
  const errorUtils = (globalThis as { ErrorUtils?: { getGlobalHandler(): (e: unknown, isFatal?: boolean) => void; setGlobalHandler(h: (e: unknown, isFatal?: boolean) => void): void } }).ErrorUtils;
  if (!errorUtils) return;
  fatalHookInstalled = true;
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    try {
      const message = (error as { message?: unknown } | null)?.message;
      if (isFatal) void markCrash("fatal-error", typeof message === "string" && message ? message : "Unknown error");
      else logEvent("error", `uncaught: ${typeof message === "string" ? scrubbedMessage(message) : "unknown"}`);
    } catch {
      // never let the hook hide the error
    }
    previous?.(error, isFatal);
  });
}

export function initCrashReporting(): void {
  if (initialised) return;
  if (!DSN) {
    installFatalErrorHook();
    return;
  }
  initialised = true;
  Sentry.init({
    dsn: DSN,
    enabled: !__DEV__,
    // "preview" for tester builds, so their crashes can be filtered out.
    environment: APP_ENV,
    release: `${Constants.expoConfig?.slug ?? "rider"}@${Constants.expoConfig?.version ?? "0"}`,
    tracesSampleRate: 0.1,
    // Rider accounts are keyed by phone number; never send PII by default.
    sendDefaultPii: false,
  });
  installFatalErrorHook();
}

/** True when a DSN was configured and events are actually sent (never in a dev client). */
export function isCrashReportingActive(): boolean {
  return initialised && !__DEV__;
}

export function captureException(error: unknown, context?: Record<string, unknown>): void {
  const message = (error as { message?: unknown } | null)?.message;
  logEvent("error", typeof message === "string" ? scrubbedMessage(message) : "error reported");
  if (!initialised) return;
  Sentry.captureException(error, context ? { extra: context } : undefined);
}

export function setCrashUser(id: string | null): void {
  if (!initialised) return;
  Sentry.setUser(id ? { id } : null);
}
