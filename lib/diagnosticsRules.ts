/**
 * The on-phone activity log, health counters, crash bookkeeping and the
 * problem report text (ported from the shopkeeper app, a86b503, adapted to
 * the rider). No React Native imports and storage is injected, so
 * scripts/check-diagnostics.mjs runs all of it in plain Node; the app wires it
 * to AsyncStorage in lib/diagnosticsLog.ts, lib/crashReport.ts and
 * lib/problemReport.ts.
 *
 * Cost, kept deliberately small (the rider polls offers and orders every
 * 15 s and sends its location every few seconds while online):
 *  - Memory: at most MAX_ENTRIES short lines.
 *  - Storage: one write at most every SAVE_DEBOUNCE_MS while something is
 *    logged, plus one when the app goes to the background.
 *  - Requests: a successful GET or location send is only counted (a map
 *    write), never logged. Failures, slow requests and every other change
 *    (accept, go online, mark delivered…) get a line.
 *
 * Privacy: request paths go through routeTemplate (ids, numbers and query
 * strings removed). Never logged: tokens, headers, request bodies (so no
 * pickup codes, delivery OTPs or COD amounts), phone numbers, names,
 * addresses or coordinates.
 */

// ─── Route templates ─────────────────────────────────────────────────────────

// Same rules as routeTemplate in lib/reportHandled.ts, copied so this module
// (imported by the API client and the order ring) stays free of Sentry, and
// reportHandled stays identical across the three apps.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "/delivery-partner/orders/3f2b…/pickup-sequence?x=1" → "/delivery-partner/orders/:id/pickup-sequence". */
export function routeTemplate(urlOrPath: string): string {
  const path = urlOrPath.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").split(/[?#]/)[0] || "/";
  if (path.includes("/storage/v1/")) return path.split("/").slice(0, 5).join("/");
  return path
    .split("/")
    .map((segment) => (UUID.test(segment) || /\d{4,}/.test(segment) ? ":id" : segment))
    .join("/");
}

/**
 * The key a successful request is counted under in lastOkByRoute. Same as
 * routeTemplate, except that /delivery-partner/orders keeps its status
 * filter: Home's active-order poll (?status=active) and the history and
 * earnings lists (?status=completed) share that path, and one shared key let
 * the history screen's answers hide a failing active-order poll. Only these
 * fixed words are kept, never other query values.
 */
export function healthRouteKey(urlOrPath: string): string {
  const route = routeTemplate(urlOrPath);
  if (!route.endsWith("/delivery-partner/orders")) return route;
  const status = /[?&]status=(active|completed)(?=[&#]|$)/.exec(urlOrPath)?.[1];
  return status ? `${route}?status=${status}` : route;
}

// ─── The log ─────────────────────────────────────────────────────────────────

export type LogKind = "app" | "api" | "push" | "ring" | "order" | "location" | "error" | "action";
export const LOG_KINDS: readonly LogKind[] = ["api", "push", "ring", "order", "location", "error", "action", "app"];

export type LogEntry = { t: number; kind: LogKind; msg: string };

export const MAX_ENTRIES = 300;
export const MAX_MESSAGE = 200;
export const SLOW_REQUEST_MS = 3_000;
export const SAVE_DEBOUNCE_MS = 20_000;
export const LOG_STORAGE_KEY = "diagnostics_log_v1";

/**
 * Changes whose successful answers are only counted, like a GET: the location
 * POST goes out every few seconds while online and would fill the log within
 * the hour. Its failures are still logged.
 */
export const QUIET_ROUTES: readonly string[] = ["/delivery-partner/location"];

/** Live counters the developer tools and a problem report read. Never saved. */
export type Health = {
  startedAt: number;
  /** Last successful answer per route template, e.g. "/delivery-partner/available-orders". */
  lastOkByRoute: Record<string, number>;
  lastFailure: { at: number; route: string; method: string; status: number | null; message: string } | null;
  lastPush: { at: number; type: string; background: boolean } | null;
  requestsOk: number;
  requestsFailed: number;
  slowRequests: number;
};

export type RequestOutcome = {
  method: string;
  url: string;
  /** HTTP status; null for a timeout or no network. */
  status: number | null;
  ok: boolean;
  ms: number;
  error?: string;
  /** The X-Request-Id sent: finds this request in the server's logs. */
  requestId?: string;
};

export type LogStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

/**
 * Long digit runs (a phone number, an OTP or pickup code echoed back in a
 * server message) are blanked before an error message is logged.
 */
export function scrubDigits(text: string): string {
  return text.replace(/\d{4,}/g, "#");
}

export function clip(text: string, max: number = MAX_MESSAGE): string {
  const one = String(text).replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function stamp(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatEntry(e: LogEntry): string {
  return `${stamp(e.t)} ${e.kind.padEnd(8)} ${e.msg}`;
}

/** Oldest first, one line each; `limit` keeps the newest lines. */
export function formatLog(list: readonly LogEntry[], limit?: number): string {
  const shown = limit != null && list.length > limit ? list.slice(list.length - limit) : list;
  return shown.map(formatEntry).join("\n");
}

function isEntry(e: unknown): e is LogEntry {
  const x = e as LogEntry | null;
  return !!x && typeof x.t === "number" && typeof x.kind === "string" && typeof x.msg === "string";
}

export type ActivityLog = {
  readonly health: Health;
  /** Add one line. Cheap: an array push and, at most, arming one timer. */
  logEvent(kind: LogKind, msg: string, now?: number): void;
  /** Called once per finished API request, after its retries. */
  noteRequest(r: RequestOutcome, now?: number): void;
  /** A push reached the app's JavaScript. */
  notePush(type: string | null | undefined, background: boolean, now?: number): void;
  getEntries(): readonly LogEntry[];
  clear(): void;
  /** Write now (going to the background, before a report). Loads the saved log first. */
  saveNow(): Promise<void>;
  /** Load what earlier runs saved, keeping anything logged since start-up after it. Once. */
  hydrate(): Promise<void>;
};

export function createActivityLog(storage: LogStorage, opts: { saveDebounceMs?: number; now?: () => number } = {}): ActivityLog {
  const debounce = opts.saveDebounceMs ?? SAVE_DEBOUNCE_MS;
  const clock = opts.now ?? Date.now;
  let entries: LogEntry[] = [];
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let hydrating: Promise<void> | null = null;

  const health: Health = {
    startedAt: clock(),
    lastOkByRoute: {},
    lastFailure: null,
    lastPush: null,
    requestsOk: 0,
    requestsFailed: 0,
    slowRequests: 0,
  };

  function hydrate(): Promise<void> {
    if (!hydrating) {
      hydrating = storage
        .getItem(LOG_STORAGE_KEY)
        .then((raw) => {
          const saved: unknown = raw ? JSON.parse(raw) : null;
          if (Array.isArray(saved)) entries = [...saved.filter(isEntry), ...entries].slice(-MAX_ENTRIES);
        })
        .catch(() => {
          // Unreadable or corrupt: start fresh.
        });
    }
    return hydrating;
  }

  async function saveNow(): Promise<void> {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    // Never write before the saved log is in: the background location task can
    // run in a fresh headless JS context, and its first save would otherwise
    // replace everything the app logged before it was closed.
    await hydrate();
    try {
      await storage.setItem(LOG_STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // Storage full or unavailable: the in-memory log still works.
    }
  }

  function scheduleSave(): void {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveNow();
    }, debounce);
    // Under Node a pending save must not keep the check script alive. React
    // Native timers are plain numbers with no unref, so this is a no-op there.
    (saveTimer as unknown as { unref?: () => void }).unref?.();
  }

  function logEvent(kind: LogKind, msg: string, now: number = clock()): void {
    entries.push({ t: now, kind, msg: clip(msg) });
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    scheduleSave();
  }

  function noteRequest(r: RequestOutcome, now: number = clock()): void {
    const route = routeTemplate(r.url);
    const method = r.method.toUpperCase();
    const slow = r.ms >= SLOW_REQUEST_MS;
    const trace = r.requestId ? ` [id ${r.requestId}]` : "";
    if (slow) health.slowRequests += 1;
    if (r.ok) {
      health.requestsOk += 1;
      health.lastOkByRoute[healthRouteKey(r.url)] = now;
      const quiet = method === "GET" || QUIET_ROUTES.includes(route);
      if (!quiet || slow) logEvent("api", `${method} ${route} ${r.status ?? ""} ${r.ms} ms${slow ? ` (slow)${trace}` : ""}`, now);
      return;
    }
    health.requestsFailed += 1;
    const message = clip(scrubDigits(r.error ?? (r.status == null ? "no response (offline or timed out)" : "failed")));
    health.lastFailure = { at: now, route, method, status: r.status, message };
    // Shortened so a long server message can't push the request id off the line.
    logEvent("api", `${method} ${route} FAILED ${r.status ?? "no response"} after ${r.ms} ms: ${clip(message, 90)}${trace}`, now);
  }

  function notePush(type: string | null | undefined, background: boolean, now: number = clock()): void {
    const shown = typeof type === "string" && type ? type : "untyped";
    health.lastPush = { at: now, type: shown, background };
    logEvent("push", `${shown} received${background ? " in background" : ""}`, now);
  }

  return {
    health,
    logEvent,
    noteRequest,
    notePush,
    getEntries: () => entries,
    clear() {
      entries = [];
      void storage.removeItem(LOG_STORAGE_KEY).catch(() => {});
    },
    saveNow,
    hydrate,
  };
}

// ─── Health text ─────────────────────────────────────────────────────────────

export function ago(at: number | null | undefined, now: number): string {
  if (!at) return "never";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

/** The order routes worth showing first: Home's offers poll and the active-order poll. */
export const OFFERS_ROUTE = "/delivery-partner/available-orders";
/** A healthRouteKey: Home's poll only, not the history and earnings lists. */
export const ACTIVE_ORDERS_ROUTE = "/delivery-partner/orders?status=active";
const KEY_ROUTES = [OFFERS_ROUTE, ACTIVE_ORDERS_ROUTE];

/** Plain-text lines describing the live counters. */
export function describeHealth(h: Health, now: number): string[] {
  const lines = [
    `Running for: ${ago(h.startedAt, now).replace(" ago", "")}`,
    `Requests: ${h.requestsOk} ok, ${h.requestsFailed} failed, ${h.slowRequests} slow`,
    // Only pushes JavaScript saw: with the app in the background Android shows
    // the notification itself without telling the app.
    `Last push seen by app: ${
      h.lastPush
        ? `${h.lastPush.type}${h.lastPush.background ? " (background)" : ""}, ${ago(h.lastPush.at, now)}`
        : "none since start (pushes Android showed by itself are not counted)"
    }`,
    `Last failure: ${
      h.lastFailure
        ? `${h.lastFailure.method} ${h.lastFailure.route} ${h.lastFailure.status ?? "no response"}, ${ago(h.lastFailure.at, now)}: ${h.lastFailure.message}`
        : "none"
    }`,
  ];
  const routes = Object.keys(h.lastOkByRoute).sort(
    (a, b) => Number(KEY_ROUTES.includes(b)) - Number(KEY_ROUTES.includes(a)) || h.lastOkByRoute[b] - h.lastOkByRoute[a]
  );
  for (const r of routes.slice(0, 8)) lines.push(`Last ok ${r}: ${ago(h.lastOkByRoute[r], now)}`);
  return lines;
}

// ─── Crashes ─────────────────────────────────────────────────────────────────

export const CRASH_MARKER_KEY = "app_crash_marker_v1";
export const AUTO_REPORTS_KEY = "auto_crash_reports_v1";
/** A phone stuck in a crash loop must not flood Sentry. */
export const MAX_AUTO_REPORTS_PER_DAY = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export type CrashKind = "fatal-error" | "error-screen" | "native-crash";
export type CrashInfo = { kind: CrashKind; at: number | null; message: string };

export function crashMarker(kind: Exclude<CrashKind, "native-crash">, message: string, now: number): string {
  return JSON.stringify({ kind, at: now, message: scrubDigits(String(message)).slice(0, MAX_MESSAGE) });
}

/** Our own marker (fatal JS error or the error screen); a corrupt one counts as none. */
export function parseCrashMarker(raw: string | null): CrashInfo | null {
  if (!raw) return null;
  try {
    const m = JSON.parse(raw);
    if (m && (m.kind === "fatal-error" || m.kind === "error-screen")) {
      return { kind: m.kind, at: typeof m.at === "number" ? m.at : null, message: typeof m.message === "string" ? m.message : "" };
    }
  } catch {
    // corrupt marker
  }
  return null;
}

/** The note an automatic report starts with. */
export function crashNote(info: CrashInfo): string {
  const what =
    info.kind === "native-crash"
      ? "App closed unexpectedly (crash)"
      : info.kind === "fatal-error"
        ? "App closed unexpectedly (error)"
        : 'App showed "Something went wrong"';
  return info.message ? `${what}: ${info.message}` : what;
}

/**
 * Take one of today's automatic report slots. `raw` is the saved list of
 * earlier report times; older than a day and future ones (clock changed) are
 * dropped. Returns the list to save when allowed.
 */
export function claimAutoReportSlot(raw: string | null, now: number): { allowed: boolean; next: number[] } {
  let parsed: unknown = [];
  try {
    parsed = raw ? JSON.parse(raw) : [];
  } catch {
    parsed = [];
  }
  const recent = (Array.isArray(parsed) ? parsed : []).filter(
    (t): t is number => typeof t === "number" && t <= now && now - t < DAY_MS
  );
  if (recent.length >= MAX_AUTO_REPORTS_PER_DAY) return { allowed: false, next: recent };
  return { allowed: true, next: [...recent, now] };
}

// ─── Problem report text ─────────────────────────────────────────────────────

/** One report per two minutes: each is one Sentry event against the quota. */
export const REPORT_COOLDOWN_MS = 2 * 60 * 1000;

/** What the report says about the phone and the app. No personal data. */
export type DeviceSnapshot = {
  version: string;
  build: string;
  environment: string;
  apiBase: string;
  os: string;
  device: string;
  notifications: string;
  pushRegistered: string;
  locationPermission: string;
  locationSharing: string;
  ringing: string;
  realtime: string;
  /** The order channels as Android has them now (lib/offerRingAlert.ts describeOrderAlertChannels). */
  alertChannels?: string;
};

export function buildReportText(input: {
  note: string;
  snapshot: DeviceSnapshot;
  health: Health;
  entries: readonly LogEntry[];
  /** The rider's internal id, never the phone number or name. */
  userId: string | null;
  now: number;
  lines?: number;
}): string {
  const s = input.snapshot;
  return [
    "Near & Now Delivery Partner problem report",
    `Time: ${new Date(input.now).toISOString()}`,
    `What happened: ${input.note.trim() || "(not described)"}`,
    "",
    `App: ${s.version} (build ${s.build}), ${s.environment}`,
    `Phone: ${s.device}, ${s.os}`,
    `Server: ${s.apiBase}`,
    `Rider: ${input.userId ?? "signed out"}`,
    `Notifications: ${s.notifications} · Push token: ${s.pushRegistered}`,
    `Location permission: ${s.locationPermission} · Location sharing: ${s.locationSharing}`,
    `Ringing now: ${s.ringing} · Live updates: ${s.realtime}`,
    ...(s.alertChannels ? [`Alert channels: ${s.alertChannels}`] : []),
    ...describeHealth(input.health, input.now),
    "",
    "Activity (oldest first):",
    formatLog(input.entries, input.lines) || "(empty)",
  ].join("\n");
}
