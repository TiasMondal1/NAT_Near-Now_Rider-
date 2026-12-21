/**
 * Weather around the rider: the sky behind the welcome banner on Home, the
 * weather bar on the other tabs, the forecast sheet and the delivery screen's
 * rain warning. Ported from the shopkeeper's lib/weather.ts (5ec4beb).
 *
 * Where: Home's live GPS fix while the rider is online. Otherwise the phone's
 * last known position, read ONLY if location is already allowed (weather never
 * asks for a permission), else the last place weather was fetched for, else
 * Kolkata. Rounded to about 11 km (lib/weatherRules) before it leaves the
 * phone.
 *
 * Source: Open-Meteo, no account; one shared copy (lib/weatherStore). Asks
 * only for the screen in front, at most every 20 minutes, and never while the
 * app is in the background. A failure shows the greeting and date only.
 */
import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import { createWeatherStore } from "./weatherStore";
import { isUsablePoint, pointFromPlace, WEATHER_FRESH_MS, weatherPlace, type Weather, type WeatherPoint } from "./weatherRules";

export * from "./weatherRules";

/** A paid Open-Meteo key, when the build has one. Public by nature (EXPO_PUBLIC_): never logged. */
const API_KEY = (process.env.EXPO_PUBLIC_OPEN_METEO_API_KEY ?? "").trim();

const store = createWeatherStore({
  fetchJson: async (url, signal) => {
    const res = await fetch(url, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`weather HTTP ${res.status}`);
    return res.json();
  },
  storage: AsyncStorage,
  apiKey: API_KEY,
});

/** A phone fix older than this is not used for the weather. */
const LAST_KNOWN_MAX_AGE_MS = 6 * 60 * 60_000;

let resolving: Promise<void> | null = null;

/**
 * Gives the shared weather a place when no screen has a live position: the
 * last known fix (permission already granted only), the saved place, or the
 * default. Runs once at a time; a live position from Home wins over all.
 */
function ensurePoint(): Promise<void> {
  if (store.getPlace() != null) return Promise.resolve();
  if (resolving) return resolving;
  resolving = (async () => {
    try {
      const perm = await Location.getForegroundPermissionsAsync();
      if (perm.granted) {
        const fix = await Location.getLastKnownPositionAsync({ maxAge: LAST_KNOWN_MAX_AGE_MS });
        if (fix && isUsablePoint(fix.coords)) {
          // A fallback, not a live position: it can be hours old (the rider's
          // home, say), and Home's live GPS must replace it at once.
          store.setPoint(fix.coords, true);
          return;
        }
      }
    } catch {
      // No location service (web, emulator): fall through to the saved place.
    }
    const saved = pointFromPlace(await store.savedPlace());
    if (store.getPlace() != null) return;
    store.setPoint(saved, true);
  })().finally(() => {
    resolving = null;
  });
  return resolving;
}

/** Ask now unless the copy in hand is fresh. `force` (pull to refresh) always asks. */
export function refreshWeather(force = false): Promise<void> {
  return store.refresh(force);
}

/** Logout: the next rider on this phone must not see this one's area. */
export function forgetWeather(): Promise<void> {
  return store.forget();
}

/** Developer tools: the place, whether it is a fallback, and the copy shown. */
export function weatherDebugState() {
  return store.state();
}

/**
 * The weather, or null while there is none to show. `point`: a live position
 * (Home passes its GPS fix); null uses the shared place. `enabled`: false
 * while the screen is not in front, so only one screen keeps it fresh. Every
 * caller shares one copy and one request.
 */
export function useWeather(point: WeatherPoint | null | undefined, enabled = true): Weather | null {
  const live = isUsablePoint(point);
  // The rounded cell, not the raw fix: Home's GPS updates every few seconds
  // and must not re-run this effect each time.
  const cell = live ? weatherPlace(point) : null;
  const cellKey = cell?.place ?? null;
  useEffect(() => {
    if (!enabled) return;
    if (cell) store.setPoint(cell, false);
    void ensurePoint().then(() => store.refresh());
    const id = setInterval(() => {
      if (AppState.currentState === "active") void store.refresh();
    }, WEATHER_FRESH_MS);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void store.refresh();
    });
    return () => {
      clearInterval(id);
      sub.remove();
    };
    // cellKey stands for cell (a new object every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cellKey, enabled]);
  return useSyncExternalStore(store.subscribe, store.getCurrent, () => null);
}

/** The weather already held, without asking or moving the place (delivery screen). */
export function useWeatherShown(): Weather | null {
  return useSyncExternalStore(store.subscribe, store.getCurrent, () => null);
}
