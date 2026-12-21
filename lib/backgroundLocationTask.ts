import * as TaskManager from "expo-task-manager";
import * as Location from "expo-location";
import { getSession } from "../session";
import { hydrateLog, logEvent } from "./diagnosticsLog";
import { sendRiderLocation } from "./locationSender";

// Runs outside the React tree (its own headless JS context), so it can't
// read component state — every value it needs (the auth token) has to be
// re-fetched from storage on each firing.
export const BACKGROUND_LOCATION_TASK = "near-and-now-rider-background-location";

/** Message only: coordinates are never logged. */
function logTaskProblem(prefix: string, err: unknown): void {
  // A killed app runs this task in a fresh context: load the saved log first
  // so the line is added to it (saves also wait for this).
  void hydrateLog();
  logEvent("location", `${prefix}: ${err instanceof Error ? err.message : String((err as { message?: unknown })?.message ?? err)}`);
}

TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
  if (error) {
    logTaskProblem("background location error", error);
    return;
  }
  const { locations } = (data as { locations: Location.LocationObject[] }) ?? { locations: [] };
  const loc = locations?.[locations.length - 1];
  if (!loc) return;

  try {
    const session = await getSession();
    if (!session?.token) return;
    // One POST open at a time; a newer fix replaces a queued one
    // (lib/locationSender.ts).
    await sendRiderLocation(session.token, {
      latitude: loc.coords.latitude,
      longitude: loc.coords.longitude,
      heading: loc.coords.heading ?? null,
      speed: loc.coords.speed ?? null,
      accuracy: loc.coords.accuracy ?? null,
      // GPS fix's own capture time, not send time — lets the backend
      // reject a stale fix even though server-receipt time would
      // otherwise make it look current. See home.tsx's sendLocation.
      timestamp: loc.timestamp ?? null,
    });
  } catch (err) {
    // A failed send is already logged by the API client; this is anything else.
    logTaskProblem("background location send failed", err);
  }
});

/** What the check after the last start found (lib/diagnostics.ts, problem reports). */
export type LocationServiceCheck = { at: number; up: boolean; detail: string };
let lastServiceCheck: LocationServiceCheck | null = null;
export function getLastLocationServiceCheck(): LocationServiceCheck | null {
  return lastServiceCheck;
}

/** How long after starting to look whether the service really runs. */
const SERVICE_CHECK_DELAY_MS = 3_000;

/**
 * Bumped on every start and stop. Home stops sharing the moment the app is
 * back in front, so a rider who returns within the check delay stopped it on
 * purpose: the delayed check must not then report "the service did not start"
 * and point support at a permission problem that does not exist.
 */
let trackingGeneration = 0;

/**
 * The start call resolves before Android has started the foreground service,
 * and a refused start (no "Allow all the time", background start limits)
 * never reaches JavaScript. Without the service Android cuts background
 * network, so location and polls time out with the screen locked; this line
 * in the activity log tells that apart from a server problem. Diagnostic
 * only: never throws, no network.
 */
function confirmServiceStarted(generation: number): void {
  setTimeout(() => {
    void (async () => {
      if (generation !== trackingGeneration) return;
      try {
        const up = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
        // A stop can also land while the check is in flight.
        if (generation !== trackingGeneration) return;
        const detail = up ? "location sharing service is up" : "location sharing service is NOT up: the service did not start";
        lastServiceCheck = { at: Date.now(), up, detail };
        logEvent(up ? "location" : "error", detail);
      } catch (err) {
        if (generation !== trackingGeneration) return;
        lastServiceCheck = { at: Date.now(), up: false, detail: "could not check the location sharing service" };
        logEvent("error", `location service check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }, SERVICE_CHECK_DELAY_MS);
}

export async function startBackgroundLocationTracking() {
  const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
  if (isRegistered) return;

  try {
    await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
      accuracy: Location.Accuracy.High,
      distanceInterval: 50,
      timeInterval: 15000,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        // Neutral wording: the service runs while the rider is online and
        // waiting for requests too, not only during a delivery ("Delivery in
        // progress" read wrong then). Matches the location disclosure
        // (components/LocationPermissionModal.tsx): requests and live tracking.
        notificationTitle: "Near & Now: you're online",
        notificationBody: "Sharing your location for delivery requests and live tracking.",
      },
    });
  } catch (err) {
    lastServiceCheck = {
      at: Date.now(),
      up: false,
      detail: `could not start: ${err instanceof Error ? err.message : String(err)}`,
    };
    logEvent("error", `location sharing ${lastServiceCheck.detail}`);
    throw err;
  }
  logEvent("location", "location sharing started (app in background)");
  confirmServiceStarted(++trackingGeneration);
}

export async function stopBackgroundLocationTracking() {
  const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_LOCATION_TASK);
  if (!isRegistered) return;
  // Before the stop call: a check due while it is pending is skipped too.
  trackingGeneration++;
  await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
  logEvent("location", "location sharing stopped");
}
