#!/usr/bin/env node
/**
 * Build release APK or AAB with .env loaded so EXPO_PUBLIC_* values
 * are baked into the JS bundle and native map configuration.
 *
 *   node scripts/build-apk-with-env.js                  -> APK, production
 *   node scripts/build-apk-with-env.js aab              -> AAB for Play, production
 *   node scripts/build-apk-with-env.js --env=preview    -> tester APK (Sentry environment "preview")
 *
 * Every release is a production build unless --env=preview is passed,
 * whatever EXPO_PUBLIC_ENV the local .env holds (see scripts/release-env.js).
 */
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { resolveReleaseEnvironment, positionalArgs } = require("./release-env");

const rootDir = path.resolve(__dirname, "..");
const envPath = path.join(rootDir, ".env");

if (fs.existsSync(envPath)) {
  const content = fs.readFileSync(envPath, "utf8");
  content.split("\n").forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) return;

    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key.startsWith("EXPO_PUBLIC_") || key === "NODE_ENV") {
      process.env[key] = val;
    }
  });

  const apiUrl = process.env.EXPO_PUBLIC_API_BASE_URL || "";
  const supaUrl = process.env.EXPO_PUBLIC_SUPABASE_URL || "";
  const supaKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || "";
  const mapsKey = process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY || "";

  console.log("Loaded .env:");
  console.log("  EXPO_PUBLIC_API_BASE_URL      =", apiUrl || "(not set)");
  console.log("  EXPO_PUBLIC_SUPABASE_URL      =", supaUrl || "(not set)");
  console.log("  EXPO_PUBLIC_SUPABASE_ANON_KEY =", supaKey ? `${supaKey.slice(0, 20)}...` : "(not set)");
  console.log("  EXPO_PUBLIC_GOOGLE_MAPS_API_KEY =", mapsKey ? `${mapsKey.slice(0, 8)}...` : "(not set)");
  console.log("  EXPO_PUBLIC_SENTRY_DSN        =", process.env.EXPO_PUBLIC_SENTRY_DSN ? "set (crash reporting on)" : "(not set — no crash reporting)");
} else {
  console.warn("No .env file found. Build will continue without injected EXPO_PUBLIC_* values.");
}

process.env.NODE_ENV = process.env.NODE_ENV || "production";

// The Sentry upload token lives in .env.local (gitignored), not .env: it is a
// secret, unlike the EXPO_PUBLIC_* values above. Only that one key is read.
const envLocalPath = path.join(rootDir, ".env.local");
if (!process.env.SENTRY_AUTH_TOKEN && fs.existsSync(envLocalPath)) {
  const match = fs
    .readFileSync(envLocalPath, "utf8")
    .match(/^\s*SENTRY_AUTH_TOKEN\s*=\s*["']?([^"'\s]+)["']?\s*$/m);
  if (match) process.env.SENTRY_AUTH_TOKEN = match[1];
}

// Source maps upload after JS bundling (node_modules/@sentry/react-native/
// sentry.gradle); org and project come from the plugin options in
// app.config.js. Without a token sentry-cli fails and aborts the whole release
// build, so skip the upload instead. Set SENTRY_DISABLE_AUTO_UPLOAD to override.
if (process.env.SENTRY_DISABLE_AUTO_UPLOAD == null) {
  if (process.env.SENTRY_AUTH_TOKEN) {
    console.log("Sentry: SENTRY_AUTH_TOKEN found — source maps will be uploaded.");
  } else {
    process.env.SENTRY_DISABLE_AUTO_UPLOAD = "true";
    console.log("Sentry: SENTRY_AUTH_TOKEN not set (.env.local) — skipping source map upload for this build.");
  }
}

// A release is production unless --env=preview: the .env value is for
// `expo start`, and a release marked "development" would file real riders' crash
// reports under the wrong environment. (Every build carries the developer
// tools now, locked per phone: lib/devToolsRules.ts.)
let releaseEnv;
try {
  releaseEnv = resolveReleaseEnvironment(process.argv.slice(2));
} catch (e) {
  console.error(`
ERROR: ${e.message}
`);
  process.exit(1);
}
if (process.env.EXPO_PUBLIC_ENV && process.env.EXPO_PUBLIC_ENV !== releaseEnv) {
  console.log(`EXPO_PUBLIC_ENV: .env says "${process.env.EXPO_PUBLIC_ENV}"; this release uses "${releaseEnv}".`);
}
process.env.EXPO_PUBLIC_ENV = releaseEnv;
console.log(`Build environment: ${releaseEnv}`);

// Refuse to produce a "release" artifact signed with the debug keystore. The
// gradle plugin (plugins/withReleaseBuild.js) falls back to debug signing when
// credentials/ is missing, which yields an APK/AAB that Play rejects and that
// could be mistaken for a shippable build. Set ALLOW_DEBUG_SIGNING=1 to opt in
// for a throwaway local build.
const releaseKeystore = path.join(rootDir, "credentials", "release.keystore");
const hasEnvKeystore = !!process.env.MYAPP_RELEASE_STORE_FILE;
if (!fs.existsSync(releaseKeystore) && !hasEnvKeystore && process.env.ALLOW_DEBUG_SIGNING !== "1") {
  console.error(
    [
      "",
      "ERROR: credentials/release.keystore not found (and MYAPP_RELEASE_STORE_FILE is unset).",
      "A release build would be signed with the debug keystore.",
      "Add the release keystore + credentials/keystore.properties, or set ALLOW_DEBUG_SIGNING=1 for a local test build.",
      "",
    ].join("\n")
  );
  process.exit(1);
}

const androidDir = path.join(rootDir, "android");
const isWin = process.platform === "win32";
const gradleWrapper = isWin ? "gradlew.bat" : "gradlew";
const gradle = path.join(androidDir, gradleWrapper);

const env = {
  ...process.env,
  JAVA_TOOL_OPTIONS:
    "--enable-native-access=ALL-UNNAMED --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED",
};

const run = (gradleArgs) => {
  if (isWin) {
    return spawnSync("cmd.exe", ["/c", gradle, ...gradleArgs], {
      cwd: androidDir,
      env,
      stdio: "inherit",
    });
  }
  return spawnSync(gradle, gradleArgs, {
    cwd: androidDir,
    env,
    stdio: "inherit",
  });
};

run(["--stop"]);

const target = (positionalArgs(process.argv.slice(2))[0] || "apk").toLowerCase();
const gradleTask = target === "aab" ? "bundleRelease" : "assembleRelease";
const outputHint =
  target === "aab"
    ? "android/app/build/outputs/bundle/release/app-release.aab"
    : "android/app/build/outputs/apk/release/app-release.apk";

console.log(`Gradle task: ${gradleTask} -> ${outputHint}\n`);

const result = run([gradleTask]);

if (result.error) {
  console.error("Gradle failed to start:", result.error.message || result.error);
}

if ((result.status ?? 1) === 0) {
  console.log(`\nDone. Output: ${path.join(rootDir, outputHint)}`);
}

process.exit(result.status ?? 1);
