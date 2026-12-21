import * as Application from "expo-application";
import Constants from "expo-constants";
import { resolveAppVersion } from "./appVersionRules";

/**
 * The version and build number of the build that is actually installed,
 * shown on Profile, the login screen, the developer tools and in problem
 * reports. Read from the native app, not from app.config.js; the rules are in
 * lib/appVersionRules.ts. How version codes are produced (app.config.js and
 * EAS) is not decided here.
 */
const resolved = resolveAppVersion({
  installedVersion: Application.nativeApplicationVersion,
  installedBuild: Application.nativeBuildVersion,
  configVersion: Constants.expoConfig?.version,
  configBuild: Constants.expoConfig?.android?.versionCode,
  inExpoGo: Constants.executionEnvironment === "storeClient",
});

export const APP_VERSION: string = resolved.version;

export const BUILD_NUMBER: string | null = resolved.build;

/** e.g. "v1.0.0 (build 8)". */
export const VERSION_LABEL = resolved.label;
