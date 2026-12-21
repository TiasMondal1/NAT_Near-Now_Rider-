import { createTapDeduper, tapTarget } from "./navigationRules";
import { openTapTarget } from "./navigation";
import { whenTabsMounted } from "./tabsPresence";

/**
 * Push taps. The live listener lives in app/_layout.tsx; the tap that
 * cold-started the app is replayed by the splash (app/index.tsx) after its
 * replace, so the opened screen lands on top instead of being replaced.
 */
const taps = createTapDeduper();

type TapResponse = {
  notification?: { request?: { identifier?: string; content?: { data?: unknown } } };
} | null | undefined;

/** Long enough for the splash's replace into the tabs to render. */
const LAUNCH_TABS_WAIT_MS = 3000;

/**
 * Open the screen for a tapped push, once per notification. `fromLaunch`:
 * the cold-start replay, run right after the splash's replace.
 */
export function handleNotificationTap(response: TapResponse, fromLaunch: boolean = false): void {
  const request = response?.notification?.request;
  if (!taps.claim(request?.identifier)) return;
  const data = request?.content?.data as { type?: unknown } | undefined;
  const target = tapTarget(data?.type, data);
  if (fromLaunch && target?.kind === "home") {
    // The splash already sent the rider to Home (or the verification hub).
    // Acting again before the tabs rendered replaced them with a second
    // copy: Home mounted twice, with two overlapping location-permission
    // requests.
    return;
  }
  if (fromLaunch && target?.kind === "profile") {
    // Same race: wait for the splash's tabs, then switch to Profile in them.
    whenTabsMounted(() => openTapTarget(target), LAUNCH_TABS_WAIT_MS);
    return;
  }
  openTapTarget(target);
}

/**
 * Handle the tap that launched the app: it fired before any listener existed.
 * Signed-in starts only. A no-op in Expo Go (no expo-notifications) and when
 * the live listener already took that tap.
 */
export function replayLaunchTap(): void {
  let Notifications: typeof import("expo-notifications") | null = null;
  try {
    // Lazy and conditional, as in _layout.tsx: unsupported in Expo Go.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Constants = (require("expo-constants") as typeof import("expo-constants")).default;
    if (Constants.executionEnvironment === "storeClient") return;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    Notifications = require("expo-notifications");
  } catch {
    return;
  }
  Notifications!
    .getLastNotificationResponseAsync()
    .then((response) => {
      if (response) handleNotificationTap(response, true);
    })
    .catch(() => {});
}
