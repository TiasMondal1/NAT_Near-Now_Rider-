/**
 * Which version and build number to show (lib/appVersion.ts). No React
 * Native imports, so scripts/check-diagnostics.mjs tests it in plain Node.
 *
 * The installed app's own numbers come first, so the label always matches
 * the build on the phone (eas.json uses remote version codes, so the
 * number in app.config.js may not be the installed one). The config values are
 * used only where the installed numbers are not this app's: Expo Go (its own
 * version) and web (none).
 */
export type VersionSources = {
  installedVersion: string | null | undefined;
  installedBuild: string | null | undefined;
  configVersion: string | null | undefined;
  configBuild: number | string | null | undefined;
  inExpoGo: boolean;
};

export type AppVersionInfo = { version: string; build: string | null; label: string };

/** label e.g. "v1.0.0 (build 11)", or "v1.0.0" when no build number is known. */
export function resolveAppVersion(s: VersionSources): AppVersionInfo {
  const useInstalled = !s.inExpoGo;
  const version = (useInstalled && s.installedVersion) || s.configVersion || "1.0.0";
  const raw = (useInstalled && s.installedBuild) || (s.configBuild != null ? String(s.configBuild) : null);
  const build = raw && String(raw).trim() ? String(raw).trim() : null;
  return { version, build, label: build ? `v${version} (build ${build})` : `v${version}` };
}
