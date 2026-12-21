/**
 * Expo config plugin — lets the ringing delivery-request alert reach the lock
 * screen on Android (Notifee fullScreenAction, lib/offerRingAlert.ts).
 * Ported from the shopkeeper app's plugins/withLockScreenAlerts.js and
 * trimmed for the rider.
 *
 * Added:
 *  - USE_FULL_SCREEN_INTENT: the alert's full-screen intent, which opens the
 *    lock-screen card (modules/device-lock) or pins the alert at the top of
 *    the screen. On Android 14+ it is off by default for apps that are not
 *    calling or alarm apps; the rider turns it on from the Order alert setup
 *    screen (lib/alertSetup.ts), and the Play Console needs the
 *    "Full-screen intent" declaration. Without it the alert still rings as a
 *    normal heads-up notification.
 *  - VIBRATE / WAKE_LOCK: the ring pattern and waking the screen.
 *
 * Removed again (Notifee's library manifest declares them, the rider uses
 * neither):
 *  - SCHEDULE_EXACT_ALARM: Play restricts it to alarm and calendar apps.
 *    Only the shopkeeper's developer-tools demo used it.
 *  - app.notifee.core.ForegroundService (shortService type): the rider keeps
 *    the app alive while online with expo-location's own location service;
 *    a second foreground service would need its own Play declaration.
 *
 * Deliberately NOT done: MainActivity showWhenLocked / turnScreenOn. Those
 * put the WHOLE app over the lock screen, usable without unlocking (found in
 * the shopkeeper's 2026-10-05 review). Any copy left by an earlier prebuild
 * is removed below.
 */
const { withAndroidManifest, AndroidConfig } = require("@expo/config-plugins");

const TOOLS_NS = "http://schemas.android.com/tools";
const PERMISSIONS = [
  "android.permission.USE_FULL_SCREEN_INTENT",
  "android.permission.VIBRATE",
  "android.permission.WAKE_LOCK",
];
const REMOVED_PERMISSIONS = ["android.permission.SCHEDULE_EXACT_ALARM"];
const REMOVED_SERVICES = ["app.notifee.core.ForegroundService"];

/** Apply the changes above to a parsed AndroidManifest (exported for scripts/check-lockscreen-plugin.mjs). Idempotent. */
function applyLockScreenAlertManifest(manifest) {
  manifest.manifest.$ = manifest.manifest.$ || {};
  manifest.manifest.$["xmlns:tools"] = manifest.manifest.$["xmlns:tools"] || TOOLS_NS;

  let perms = manifest.manifest["uses-permission"] || [];
  for (const name of PERMISSIONS) {
    if (!perms.some((p) => p.$?.["android:name"] === name)) perms.push({ $: { "android:name": name } });
  }
  for (const name of REMOVED_PERMISSIONS) {
    perms = perms.filter((p) => p.$?.["android:name"] !== name);
    perms.push({ $: { "android:name": name, "tools:node": "remove" } });
  }
  manifest.manifest["uses-permission"] = perms;

  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);
  delete mainActivity.$["android:showWhenLocked"];
  delete mainActivity.$["android:turnScreenOn"];

  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  app.service = (app.service || []).filter((s) => !REMOVED_SERVICES.includes(s.$?.["android:name"]));
  for (const name of REMOVED_SERVICES) app.service.push({ $: { "android:name": name, "tools:node": "remove" } });

  return manifest;
}

module.exports = function withLockScreenAlerts(config) {
  return withAndroidManifest(config, (mod) => {
    mod.modResults = applyLockScreenAlertManifest(mod.modResults);
    return mod;
  });
};
module.exports.applyLockScreenAlertManifest = applyLockScreenAlertManifest;
