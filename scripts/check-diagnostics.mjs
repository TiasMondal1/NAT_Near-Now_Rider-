/**
 * Plain-Node checks for the on-phone activity log and health counters, the
 * crash bookkeeping, the problem report text (lib/diagnosticsRules.ts) and
 * the version label (lib/appVersionRules.ts).
 *
 *   node scripts/check-diagnostics.mjs
 *
 * Same approach as check-order-polling.mjs: node:test and node:assert, no
 * extra packages. Needs a Node version that runs TypeScript files directly
 * (22.18+ or 23.6+).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ACTIVE_ORDERS_ROUTE,
  LOG_STORAGE_KEY,
  MAX_AUTO_REPORTS_PER_DAY,
  MAX_ENTRIES,
  MAX_MESSAGE,
  SAVE_DEBOUNCE_MS,
  SLOW_REQUEST_MS,
  ago,
  buildReportText,
  claimAutoReportSlot,
  crashMarker,
  crashNote,
  createActivityLog,
  describeHealth,
  formatLog,
  healthRouteKey,
  parseCrashMarker,
  routeTemplate,
} from "../lib/diagnosticsRules.ts";
import { resolveAppVersion } from "../lib/appVersionRules.ts";

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  const writes = [];
  return {
    data,
    writes,
    async getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async setItem(key, value) {
      writes.push(key);
      data.set(key, value);
    },
    async removeItem(key) {
      data.delete(key);
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const UUID = "3f2b8c1e-1d2a-4b5c-9e8f-0123456789ab";

// ─── Requests ────────────────────────────────────────────────────────────────

test("a successful GET is only counted, never logged (the 15 s polls cost a map write)", () => {
  const log = createActivityLog(fakeStorage());
  log.noteRequest({ method: "GET", url: "/delivery-partner/available-orders", status: 200, ok: true, ms: 120 }, 1000);
  assert.equal(log.getEntries().length, 0);
  assert.equal(log.health.requestsOk, 1);
  assert.equal(log.health.lastOkByRoute["/delivery-partner/available-orders"], 1000);
});

test("the location POST is only counted too, but a change such as accept is logged", () => {
  const log = createActivityLog(fakeStorage());
  log.noteRequest({ method: "POST", url: "/delivery-partner/location", status: 200, ok: true, ms: 90 });
  assert.equal(log.getEntries().length, 0, "it goes out every few seconds while online");
  log.noteRequest({ method: "post", url: `/delivery-partner/offers/${UUID}/accept`, status: 200, ok: true, ms: 300 });
  assert.equal(log.getEntries().length, 1);
  assert.match(log.getEntries()[0].msg, /^POST \/delivery-partner\/offers\/:id\/accept 200 300 ms$/);
});

test("the active-order poll and the history list are counted apart (same path, different status)", () => {
  const log = createActivityLog(fakeStorage());
  log.noteRequest({ method: "GET", url: "/delivery-partner/orders?status=completed&limit=50&offset=50", status: 200, ok: true, ms: 1 }, 1000);
  assert.equal(log.health.lastOkByRoute[ACTIVE_ORDERS_ROUTE], undefined, "history answers must not make the active poll look ok");
  assert.equal(log.health.lastOkByRoute["/delivery-partner/orders?status=completed"], 1000);
  log.noteRequest({ method: "GET", url: "/delivery-partner/orders?status=active", status: 200, ok: true, ms: 1 }, 2000);
  assert.equal(log.health.lastOkByRoute[ACTIVE_ORDERS_ROUTE], 2000);
  assert.equal(healthRouteKey("/delivery-partner/orders?status=whatever"), "/delivery-partner/orders", "only fixed words are kept");
  assert.equal(healthRouteKey(`/delivery-partner/orders/${UUID}?status=active`), "/delivery-partner/orders/:id");
  assert.equal(healthRouteKey("/delivery-partner/earnings?status=active"), "/delivery-partner/earnings");
});

test("a slow GET is logged with its request id", () => {
  const log = createActivityLog(fakeStorage());
  log.noteRequest({ method: "GET", url: "/delivery-partner/orders?status=active", status: 200, ok: true, ms: SLOW_REQUEST_MS, requestId: "r-1" });
  assert.equal(log.health.slowRequests, 1);
  assert.match(log.getEntries()[0].msg, /GET \/delivery-partner\/orders 200 3000 ms \(slow\) \[id r-1\]/);
});

test("a failure line has the route template only: no ids, numbers, queries or echoed codes", () => {
  const log = createActivityLog(fakeStorage());
  log.noteRequest(
    {
      method: "POST",
      url: `https://api.example.com/api/delivery-partner/orders/${UUID}/verify-delivery-otp?otp=4821`,
      status: 400,
      ok: false,
      ms: 800,
      error: "Incorrect code 4821 for 9876543210",
    },
    5000
  );
  const line = log.getEntries()[0].msg;
  assert.match(line, /^POST \/api\/delivery-partner\/orders\/:id\/verify-delivery-otp FAILED 400 after 800 ms: /);
  assert.ok(!line.includes(UUID) && !line.includes("4821") && !line.includes("9876543210"), line);
  assert.equal(log.health.requestsFailed, 1);
  assert.equal(log.health.lastFailure.route, "/api/delivery-partner/orders/:id/verify-delivery-otp");

  log.noteRequest({ method: "GET", url: "/delivery-partner/profile", status: null, ok: false, ms: 15000 });
  assert.match(log.getEntries()[1].msg, /FAILED no response after 15000 ms: no response \(offline or timed out\)/);
});

test("the route template matches lib/reportHandled.ts (kept as a copy so the log has no Sentry import)", () => {
  // reportHandled imports Sentry, which plain Node cannot load: compare the code instead.
  const body = (file) => {
    const src = readFileSync(new URL(file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = src.indexOf("export function routeTemplate(");
    const end = src.indexOf("\n}\n", start);
    return src
      .slice(start, end)
      .replace(/\/\/.*$/gm, "")
      .replace(/\s+/g, " ");
  };
  assert.equal(body("../lib/diagnosticsRules.ts"), body("../lib/reportHandled.ts"));
  assert.equal(routeTemplate("/delivery-partner/check/9876543210"), "/delivery-partner/check/:id");
  assert.equal(routeTemplate("https://x.supabase.co/storage/v1/object/sign/docs/a/b.jpg?token=1"), "/storage/v1/object/sign");
});

// ─── The log itself ──────────────────────────────────────────────────────────

test("the log keeps the newest MAX_ENTRIES lines, each at most MAX_MESSAGE characters on one line", () => {
  const log = createActivityLog(fakeStorage());
  for (let i = 0; i < MAX_ENTRIES + 20; i++) log.logEvent("app", `line ${i}`, i);
  assert.equal(log.getEntries().length, MAX_ENTRIES);
  assert.equal(log.getEntries()[0].msg, "line 20");
  log.logEvent("error", `a\nb  ${"x".repeat(400)}`);
  const last = log.getEntries().at(-1).msg;
  assert.equal(last.length, MAX_MESSAGE);
  assert.ok(last.startsWith("a b x") && last.endsWith("…"));
});

test("formatLog is oldest first and the limit keeps the newest lines", () => {
  const list = [
    { t: new Date(2026, 11, 18, 9, 5, 7).getTime(), kind: "app", msg: "first" },
    { t: new Date(2026, 11, 18, 9, 6, 0).getTime(), kind: "push", msg: "second" },
    { t: new Date(2026, 11, 18, 9, 7, 0).getTime(), kind: "error", msg: "third" },
  ];
  const all = formatLog(list).split("\n");
  assert.equal(all.length, 3);
  assert.match(all[0], /^18\/12 09:05:07 app +first$/);
  assert.deepEqual(formatLog(list, 2).split("\n").map((l) => l.split(" ").at(-1)), ["second", "third"]);
});

test("many lines make one debounced save, not one each", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const storage = fakeStorage();
    const log = createActivityLog(storage);
    for (let i = 0; i < 50; i++) log.logEvent("ring", `line ${i}`);
    mock.timers.tick(SAVE_DEBOUNCE_MS - 1);
    await flush();
    assert.equal(storage.writes.length, 0, "nothing written before the debounce");
    mock.timers.tick(1);
    await flush();
    await flush();
    assert.equal(storage.writes.length, 1);
    assert.equal(JSON.parse(storage.data.get(LOG_STORAGE_KEY)).length, 50);
  } finally {
    mock.timers.reset();
  }
});

test("a save adds to what earlier runs saved instead of replacing it; a corrupt log is ignored", async () => {
  const saved = [{ t: 1, kind: "app", msg: "earlier run" }, { nonsense: true }];
  const storage = fakeStorage({ [LOG_STORAGE_KEY]: JSON.stringify(saved) });
  // A fresh context (the background location task after the app was killed)
  // logs and saves without having loaded the log first.
  const headless = createActivityLog(storage);
  headless.logEvent("location", "background location send failed: timeout", 2);
  await headless.saveNow();
  const after = JSON.parse(storage.data.get(LOG_STORAGE_KEY));
  assert.deepEqual(after.map((e) => e.msg), ["earlier run", "background location send failed: timeout"]);

  const corrupt = createActivityLog(fakeStorage({ [LOG_STORAGE_KEY]: "{oops" }));
  corrupt.logEvent("app", "fresh");
  await corrupt.hydrate();
  assert.deepEqual(corrupt.getEntries().map((e) => e.msg), ["fresh"]);
});

test("a push is noted with its type and where it was received", () => {
  const log = createActivityLog(fakeStorage());
  log.notePush("new_order_offer", false, 10);
  log.notePush(undefined, true, 11);
  assert.deepEqual(log.getEntries().map((e) => e.msg), ["new_order_offer received", "untyped received in background"]);
  assert.deepEqual(log.health.lastPush, { at: 11, type: "untyped", background: true });
});

test("health lines put the order polls first and give plain ages", () => {
  const log = createActivityLog(fakeStorage(), { now: () => 1 });
  log.noteRequest({ method: "GET", url: "/delivery-partner/earnings", status: 200, ok: true, ms: 1 }, 50_000);
  log.noteRequest({ method: "GET", url: "/delivery-partner/available-orders", status: 200, ok: true, ms: 1 }, 10_000);
  const lines = describeHealth(log.health, 70_000);
  assert.equal(lines[0], "Running for: 1 min");
  assert.equal(lines[1], "Requests: 2 ok, 0 failed, 0 slow");
  assert.match(lines[2], /none since start/);
  assert.equal(lines[3], "Last failure: none");
  assert.equal(lines[4], "Last ok /delivery-partner/available-orders: 1 min ago");
  assert.equal(lines[5], "Last ok /delivery-partner/earnings: 20s ago");
  assert.equal(ago(null, 0), "never");
  assert.equal(ago(0, 0), "never");
  assert.equal(ago(1, 3 * 3600_000), "3 h ago");
  assert.equal(ago(1, 3 * 86_400_000), "3 d ago");
});

// ─── Crashes ─────────────────────────────────────────────────────────────────

test("at most three automatic reports a day; older and future times do not count", () => {
  const day = 24 * 3600_000;
  const now = 10 * day;
  let raw = null;
  for (let i = 0; i < MAX_AUTO_REPORTS_PER_DAY; i++) {
    const r = claimAutoReportSlot(raw, now + i);
    assert.equal(r.allowed, true, `report ${i + 1}`);
    raw = JSON.stringify(r.next);
  }
  assert.equal(claimAutoReportSlot(raw, now + 10).allowed, false, "the fourth is skipped");
  assert.equal(claimAutoReportSlot(raw, now + day + 5).allowed, true, "a day later it is allowed again");
  const odd = JSON.stringify([now - day - 1, now + 60_000, "x", now - 1]);
  assert.deepEqual(claimAutoReportSlot(odd, now).next, [now - 1, now]);
  assert.equal(claimAutoReportSlot("{oops", now).allowed, true);
});

test("the crash marker round-trips; a corrupt or unknown one counts as no crash", () => {
  const info = parseCrashMarker(crashMarker("fatal-error", "boom 98765432", 42));
  assert.deepEqual(info, { kind: "fatal-error", at: 42, message: "boom #" });
  assert.equal(parseCrashMarker("{oops"), null);
  assert.equal(parseCrashMarker(JSON.stringify({ kind: "native-crash" })), null, "only our own kinds");
  assert.equal(parseCrashMarker(null), null);
});

test("the automatic report says what happened", () => {
  assert.equal(crashNote({ kind: "native-crash", at: null, message: "" }), "App closed unexpectedly (crash)");
  assert.equal(crashNote({ kind: "fatal-error", at: 1, message: "x is undefined" }), "App closed unexpectedly (error): x is undefined");
  assert.equal(crashNote({ kind: "error-screen", at: 1, message: "" }), 'App showed "Something went wrong"');
});

// ─── Problem report ──────────────────────────────────────────────────────────

test("the report text has the snapshot, health and activity, and no personal data", () => {
  const log = createActivityLog(fakeStorage(), { now: () => 0 });
  log.logEvent("ring", "order request ringing (active)", 1000);
  log.noteRequest({ method: "PATCH", url: "/delivery-partner/status", status: 500, ok: false, ms: 900, error: "failed for +91 9876543210" }, 2000);
  const snapshot = {
    version: "1.0.0",
    build: "11",
    environment: "production",
    apiBase: "api.example.com/api",
    os: "android 34",
    device: "samsung SM-A045F",
    notifications: "allowed",
    pushRegistered: "registered (token saved on the server)",
    locationPermission: "while using granted, all the time denied",
    locationSharing: "not running",
    ringing: "no",
    realtime: "polling only",
  };
  const text = buildReportText({ note: "  ring did not stop ", snapshot, health: log.health, entries: log.getEntries(), userId: UUID, now: 60_000 });
  assert.match(text, /^Near & Now Delivery Partner problem report/);
  assert.match(text, /What happened: ring did not stop\n/);
  assert.match(text, /App: 1\.0\.0 \(build 11\), production/);
  assert.match(text, /Phone: samsung SM-A045F, android 34/);
  assert.match(text, new RegExp(`Rider: ${UUID}`));
  assert.match(text, /Location permission: while using granted, all the time denied/);
  assert.match(text, /Requests: 0 ok, 1 failed, 0 slow/);
  assert.match(text, /order request ringing/);
  assert.match(text, /PATCH \/delivery-partner\/status FAILED 500/);
  assert.ok(!text.includes("9876543210"), "a phone number echoed in an error is blanked");
  assert.match(buildReportText({ note: "", snapshot, health: log.health, entries: [], userId: null, now: 0 }), /What happened: \(not described\)[\s\S]*Rider: signed out[\s\S]*\(empty\)$/);
});

// ─── Version label ───────────────────────────────────────────────────────────

test("the label shows the installed version and build, the config's only in Expo Go or on web", () => {
  const installed = { installedVersion: "1.0.0", installedBuild: "12", configVersion: "1.0.0", configBuild: 11, inExpoGo: false };
  assert.deepEqual(resolveAppVersion(installed), { version: "1.0.0", build: "12", label: "v1.0.0 (build 12)" });
  assert.equal(resolveAppVersion({ ...installed, inExpoGo: true, installedVersion: "54.0.0", installedBuild: "999" }).label, "v1.0.0 (build 11)");
  assert.equal(resolveAppVersion({ ...installed, installedVersion: null, installedBuild: null }).label, "v1.0.0 (build 11)", "web");
  assert.equal(resolveAppVersion({ ...installed, installedBuild: " ", configBuild: null }).label, "v1.0.0", "no build known");
  assert.equal(resolveAppVersion({ installedVersion: null, installedBuild: null, configVersion: null, configBuild: null, inExpoGo: false }).label, "v1.0.0");
});
