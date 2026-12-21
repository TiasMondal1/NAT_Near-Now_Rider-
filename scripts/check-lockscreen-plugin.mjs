/**
 * Plain-Node checks for plugins/withLockScreenAlerts.js (the ringing
 * delivery-request alert on the lock screen), in the style of
 * check-audio-services.mjs. Ported from the shopkeeper app's
 * withLockScreenAlerts test, trimmed for the rider.
 *
 *   node scripts/check-lockscreen-plugin.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { applyLockScreenAlertManifest } = require("../plugins/withLockScreenAlerts.js");

const LOCATION_SERVICE = "expo.modules.location.services.LocationTaskService";
const NOTIFEE_SERVICE = "app.notifee.core.ForegroundService";

const manifest = () => ({
  manifest: {
    $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
    "uses-permission": [
      { $: { "android:name": "android.permission.INTERNET" } },
      { $: { "android:name": "android.permission.FOREGROUND_SERVICE" } },
      { $: { "android:name": "android.permission.FOREGROUND_SERVICE_LOCATION" } },
    ],
    application: [
      {
        $: { "android:name": ".MainApplication" },
        activity: [
          {
            $: { "android:name": ".MainActivity", "android:showWhenLocked": "true", "android:turnScreenOn": "true" },
            "intent-filter": [
              {
                action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
              },
            ],
          },
        ],
        service: [{ $: { "android:name": LOCATION_SERVICE, "android:foregroundServiceType": "location" } }],
      },
    ],
  },
});

const perms = (m) => m.manifest["uses-permission"];
const named = (m, name) => perms(m).filter((p) => p.$["android:name"] === name);

test("adds USE_FULL_SCREEN_INTENT, VIBRATE and WAKE_LOCK, once (idempotent)", () => {
  const m = applyLockScreenAlertManifest(applyLockScreenAlertManifest(manifest()));
  for (const name of ["USE_FULL_SCREEN_INTENT", "VIBRATE", "WAKE_LOCK"]) {
    const found = named(m, `android.permission.${name}`);
    assert.equal(found.length, 1, name);
    assert.equal(found[0].$["tools:node"], undefined, name);
  }
});

test("the app itself is never shown over the lock screen", () => {
  const m = applyLockScreenAlertManifest(manifest());
  const main = m.manifest.application[0].activity[0];
  assert.equal(main.$["android:showWhenLocked"], undefined);
  assert.equal(main.$["android:turnScreenOn"], undefined);
});

test("SCHEDULE_EXACT_ALARM and Notifee's foreground service are removed, not added", () => {
  const m = applyLockScreenAlertManifest(applyLockScreenAlertManifest(manifest()));
  assert.deepEqual(named(m, "android.permission.SCHEDULE_EXACT_ALARM"), [
    { $: { "android:name": "android.permission.SCHEDULE_EXACT_ALARM", "tools:node": "remove" } },
  ]);
  assert.equal(named(m, "android.permission.FOREGROUND_SERVICE_SPECIAL_USE").length, 0);
  assert.equal(named(m, "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS").length, 0);
  const services = m.manifest.application[0].service.filter((s) => s.$["android:name"] === NOTIFEE_SERVICE);
  assert.deepEqual(services, [{ $: { "android:name": NOTIFEE_SERVICE, "tools:node": "remove" } }]);
  assert.equal(m.manifest.$["xmlns:tools"], "http://schemas.android.com/tools");
});

test("leaves the background-location service and the other permissions alone", () => {
  const m = applyLockScreenAlertManifest(manifest());
  const loc = m.manifest.application[0].service.find((s) => s.$["android:name"] === LOCATION_SERVICE);
  assert.deepEqual(loc, { $: { "android:name": LOCATION_SERVICE, "android:foregroundServiceType": "location" } });
  for (const name of ["INTERNET", "FOREGROUND_SERVICE", "FOREGROUND_SERVICE_LOCATION"]) {
    const found = named(m, `android.permission.${name}`);
    assert.equal(found.length, 1, name);
    assert.equal(found[0].$["tools:node"], undefined, name);
  }
});

test("app.config.js registers the plugin and does not block the full-screen permission", () => {
  const config = readFileSync(new URL("../app.config.js", import.meta.url), "utf8");
  assert.match(config, /require\("\.\/plugins\/withLockScreenAlerts"\)/);
  assert.match(config, /^\s*withLockScreenAlerts,\s*$/m);
  const blocked = config.match(/blockedPermissions:\s*\[([\s\S]*?)\]/)?.[1] ?? "";
  assert.doesNotMatch(blocked, /USE_FULL_SCREEN_INTENT/);
});

test("the lock-screen card the ring opens is declared, not exported, and on its own task", () => {
  const xml = readFileSync(new URL("../modules/device-lock/android/src/main/AndroidManifest.xml", import.meta.url), "utf8");
  assert.match(xml, /android:name="com\.nearandnow\.devicelock\.OrderAlertActivity"/);
  assert.match(xml, /android:exported="false"/);
  assert.match(xml, /android:taskAffinity=""/);
  assert.match(xml, /android:showWhenLocked="true"/);
  const kotlin = readFileSync(
    new URL("../modules/device-lock/android/src/main/java/com/nearandnow/devicelock/OrderAlertActivity.kt", import.meta.url),
    "utf8"
  );
  // Must match lib/offerAlertRules.ts OFFER_RING_CHANNEL_ID's prefix.
  assert.match(kotlin, /startsWith\("orders_ring"\)/);
});
