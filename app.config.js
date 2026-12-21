const fs = require("fs");
const path = require("path");
const withAbiSplits = require("./plugins/withAbiSplits");
const withReleaseBuild = require("./plugins/withReleaseBuild");
const withTabletSupport = require("./plugins/withTabletSupport");
const withKeepNotificationSound = require("./plugins/withKeepNotificationSound");
const withoutAudioForegroundServices = require("./plugins/withoutAudioForegroundServices");
const withOkHttpPing = require("./plugins/withOkHttpPing");
const withLockScreenAlerts = require("./plugins/withLockScreenAlerts");
const withLightAppTheme = require("./plugins/withLightAppTheme");

// This app's android/ directory is gitignored (managed workflow — EAS Build
// runs `expo prebuild` fresh from this config every time), so referencing a
// googleServicesFile path that doesn't exist yet would make prebuild throw
// ("Cannot copy google-services.json ... Ensure the source and destination
// paths exist", @expo/config-plugins android/GoogleServices.js) and fail
// every build, not just leave push notifications broken. Guard it so the
// field only activates once the real file (from Firebase console — see
// FCM_PUSH_NOTIFICATIONS_SETUP.md) is actually placed here.
//
// EAS Build only uploads git-tracked files, and this file is (deliberately)
// gitignored — so a cloud build never sees the local copy even when one
// sits in this folder. An EAS "file" environment variable
// (GOOGLE_SERVICES_JSON) is EAS's documented answer: it's synced into the
// build regardless of gitignore, and EAS points this env var at wherever it
// placed the file on the build machine. Prefer that path; fall back to the
// local file for local builds where no such env var exists. Same fix as
// nearandnowcustomerapp/app.config.js.
const googleServicesFilePath =
  process.env.GOOGLE_SERVICES_JSON || path.join(__dirname, "google-services.json");
const hasGoogleServicesFile = fs.existsSync(googleServicesFilePath);

module.exports = () => {
  // Only EXPO_PUBLIC_* vars are read. VITE_* fallbacks (copied from the web
  // app's env) were removed so a backend/web .env pasted here can't leak its
  // values into the APK.
  const googleMapsApiKey = process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY || "";
  // No EAS project was ever linked for this app until 2026-08-25 (confirmed
  // via `eas credentials -p android` reporting "EAS project not configured")
  // — with no projectId anywhere, getExpoPushTokenAsync() (called with no
  // args in app/_layout.tsx) had nothing to resolve, so push registration
  // failed client-side before ever reaching the backend, for every install.
  // Hardcoded fallback (not just env-sourced), same pattern as
  // near-now-store_owner/app.config.js and nearandnowcustomerapp/app.config.js
  // — EAS can't auto-write this into a dynamic (.js) config, and it
  // shouldn't depend on a particular environment having the env var set.
  const easProjectId =
    process.env.EAS_PROJECT_ID ||
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID ||
    "bd2f649f-9fbb-474d-a874-0834afea48a9";

  return {
    expo: {
      name: "Near & Now Delivery Partner",
      slug: "nearandnow-delivery",
      scheme: "nearandnow-delivery",
      version: "1.0.0",
      orientation: "portrait",
      icon: "./assets/images/icon.png",
      // Every screen is light (cream), so system UI follows: Alert dialogs
      // and pickers were rendering dark over the light app. This covers iOS;
      // Android needs expo-system-ui for it, so plugins/withLightAppTheme.js
      // (below) sets the light app theme there instead.
      userInterfaceStyle: "light",
      newArchEnabled: true,
      splash: {
        // The mark alone (scripts/generate-rider-icons.js) on the icon tile's
        // own cream, #FBF6EE (sampled; #FEF1DA left the tile's edge showing
        // as a box). Same cream as Colors.bg, so app/index.tsx carries on
        // from the splash without a colour change.
        image: "./assets/images/splash-icon.png",
        resizeMode: "contain",
        backgroundColor: "#FBF6EE",
      },
      ios: {
        supportsTablet: false,
        // Location usage strings now come from the expo-location plugin config
        // below (locationAlwaysPermission / locationWhenInUsePermission /
        // locationAlwaysAndWhenInUsePermission) — it also sets
        // NSLocationAlwaysAndWhenInUseUsageDescription, the modern key iOS
        // actually prompts with; the two hardcoded strings that used to live
        // here duplicated (and drifted from) those.
        config: {
          googleMapsApiKey,
        },
      },
      android: {
        // Adaptive icon: foreground is the logo content on transparent, sized
        // for the 66% safe zone; Android masks it to the launcher shape.
        // The rider's current mark (n + pin), regenerated from icon.png by
        // scripts/generate-rider-icons.js; it was still the old scooter art.
        adaptiveIcon: {
          foregroundImage: "./assets/images/adaptive-icon.png",
          backgroundColor: "#FBF6EE",
        },
        edgeToEdgeEnabled: true,
        package: "com.nearandnow.rider",
        // Firebase Android config for this app (package com.nearandnow.rider)
        // in the Firebase console — required for getExpoPushTokenAsync() to work
        // on Android at all. Without it, FCM never initializes natively and push
        // registration silently fails (token-failed) even though everything else
        // looks configured. Only set once the file actually exists — see guard
        // comment above.
        // Use the resolved path directly (not a hardcoded relative string):
        // when it comes from EAS's GOOGLE_SERVICES_JSON file env var it's an
        // absolute path elsewhere on the build machine.
        ...(hasGoogleServicesFile ? { googleServicesFile: googleServicesFilePath } : {}),
        // Source of truth for Play releases is EAS ("appVersionSource":
        // "remote" + autoIncrement in eas.json) — EAS ignores this value. It
        // only applies to LOCAL `npm run build:apk` / `build:aab` artifacts;
        // override with ANDROID_VERSION_CODE when cutting one of those.
        versionCode: Number(process.env.ANDROID_VERSION_CODE) || 11,
        config: {
          googleMaps: {
            apiKey: googleMapsApiKey,
          },
        },
        permissions: ["ACCESS_FINE_LOCATION", "ACCESS_COARSE_LOCATION"],
        // expo-audio (the repeating order ring, lib/orderRing.ts) declares
        // these for recording and lock-screen media controls. The app does
        // neither, and each one would need its own Play Console declaration.
        blockedPermissions: [
          "android.permission.RECORD_AUDIO",
          "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
        ],
      },
      web: {
        favicon: "./assets/images/icon.png",
      },
      plugins: [
        "expo-router",
        "expo-secure-store",
        // Writes android/sentry.properties so release builds upload source
        // maps to this project (needs SENTRY_AUTH_TOKEN: .env.local locally,
        // an EAS secret on the builder). The DSN itself is extra.sentryDsn.
        [
          "@sentry/react-native",
          {
            url: "https://sentry.io/",
            organization: "near-now",
            project: "rider",
          },
        ],
        withAbiSplits,
        withReleaseBuild,
        // Android fetch/XHR: HTTP/1.1 per request, a 35 s ping, and never a
        // silent second send of a POST (accept offer, mark delivered).
        withOkHttpPing,
        withTabletSupport,
        // Stops release resource shrinking from emptying the order sound.
        [withKeepNotificationSound, { sounds: ["order_chime"] }],
        // Removes expo-audio's media/microphone foreground services from the
        // manifest (blockedPermissions above only drops the permissions).
        withoutAudioForegroundServices,
        // The ringing delivery-request alert on the lock screen: full-screen
        // intent permission, Notifee's unused exact-alarm permission and
        // foreground service removed, the app itself never over the lock screen.
        withLockScreenAlerts,
        // Light AppTheme parent, so a phone in dark mode does not get dark
        // Alert dialogs and pickers over the cream app.
        withLightAppTheme,
        [
          "expo-location",
          {
            locationAlwaysAndWhenInUsePermission:
              "Allow Near & Now to use your location for delivery tracking, even while the app is in the background during an active delivery.",
            locationAlwaysPermission:
              "Near & Now uses your location in the background so dispatch can keep tracking your delivery when your phone is locked.",
            locationWhenInUsePermission:
              "We need your location to show your position on the map and update delivery status.",
            isIosBackgroundLocationEnabled: true,
            isAndroidBackgroundLocationEnabled: true,
            isAndroidForegroundServiceEnabled: true,
          },
        ],
        [
          "expo-notifications",
          {
            // Android status-bar icons are alpha-only: a full-colour logo
            // renders as a white square. This is a white-on-transparent
            // silhouette of the n + pin mark (scripts/generate-rider-icons.js).
            icon: "./assets/notification-icon.png",
            // Brand saffron (Colors.accent) behind the glyph in the shade.
            color: "#E85D0F",
            defaultChannel: "orders_v2",
            // Keep the name "order_chime": phones that already have the
            // orders_v2 channel point at the sound by that name, so a file
            // with the same name is what makes them play the new sound.
            sounds: ["./assets/sounds/order_chime.mp3"],
          },
        ],
      ],
      extra: {
        apiBaseUrl:
          process.env.EXPO_PUBLIC_API_BASE_URL ||
          "https://near-and-now-backend.vercel.app",
        apiProxyTarget: process.env.EXPO_PUBLIC_API_PROXY_TARGET || "http://127.0.0.1:3000",
        supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL || "",
        supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || "",
        googleMapsApiKey,
        // Crash reporting is off unless a DSN is provided (lib/crashReporting.ts).
        sentryDsn: process.env.EXPO_PUBLIC_SENTRY_DSN || "",
        // "preview" builds carry the developer tools (lib/devToolsRules.ts).
        // Empty means: development in a dev client, production in a release.
        environment: process.env.EXPO_PUBLIC_ENV || "",
        eas: {
          ...(easProjectId ? { projectId: easProjectId } : {}),
        },
      },
    },
  };
};
