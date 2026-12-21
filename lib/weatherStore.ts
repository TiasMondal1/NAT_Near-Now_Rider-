/**
 * One shared copy of the weather for the whole app (ported from the
 * shopkeeper's lib/weather.ts store, 5ec4beb + the a1cf6de inFlightPlace fix).
 *
 * One request serves every screen: the answer is kept in memory (the last few
 * places) and its latest copy on disk, reused for 20 minutes and shown stale
 * for up to 3 hours with no network. A failed request never raises and is
 * tried again at most once a minute. The network and the storage are passed
 * in, so scripts/check-weather.mjs runs this in plain Node; lib/weather.ts
 * builds the app's instance.
 */
import {
  isUsablePoint,
  parseWeather,
  reviveWeather,
  shouldRepoint,
  WEATHER_FRESH_MS,
  WEATHER_MAX_AGE_MS,
  WEATHER_REQUEST_TIMEOUT_MS,
  WEATHER_RETRY_MS,
  weatherPlace,
  weatherUrl,
  type Weather,
  type WeatherPoint,
} from "./weatherRules";

/** The latest copy on disk. One key, not one per place: a rider crosses many cells. */
export const WEATHER_DISK_KEY = "weather:v1:last";
/** Places kept in memory (riding back and forth over a cell edge reuses them). */
const MEMORY_PLACES = 4;

export type WeatherStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

export type WeatherStoreDeps = {
  /** GET the URL and return its JSON body; throws on a failed request. */
  fetchJson: (url: string, signal?: AbortSignal) => Promise<unknown>;
  storage: WeatherStorage;
  now?: () => number;
  apiKey?: string;
  timeoutMs?: number;
};

export type WeatherStoreState = {
  place: string | null;
  /** True while the place is the default or a remembered one, not a live position. */
  fallback: boolean;
  shown: Weather | null;
  requesting: boolean;
  lastAttemptAt: number;
};

export function createWeatherStore(deps: WeatherStoreDeps) {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? WEATHER_REQUEST_TIMEOUT_MS;

  let current: Weather | null = null;
  let place: string | null = null;
  let point: { latitude: number; longitude: number } | null = null;
  let fallback = true;
  // The latest live position asked for while a fresh copy held the old cell.
  // refresh() tries it again: without it the store kept refreshing the old
  // cell (making that copy fresh again) and never moved all day.
  let wanted: { place: string; latitude: number; longitude: number } | null = null;
  let expiry: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let inFlightPlace: string | null = null;
  let lastAttemptAt = 0;
  // Bumped by forget(): an answer that lands after logout is dropped.
  let generation = 0;
  let disk: Promise<void> | null = null;
  const memory = new Map<string, Weather>();
  const listeners = new Set<() => void>();

  function notify(): void {
    listeners.forEach((l) => l());
  }

  function publish(next: Weather | null): void {
    if (next === current) return;
    current = next;
    scheduleExpiry();
    notify();
  }

  /** A copy too old to show (no network, or a screen that never refreshes) is hidden, not shown as now. */
  function shown(): Weather | null {
    return current && now() - current.fetchedAt < WEATHER_MAX_AGE_MS ? current : null;
  }

  /**
   * Tells the screens when the copy shown passes the maximum age, so the
   * delivery screen's warning (which re-renders only on a change) drops an
   * hours-old "Raining".
   */
  function scheduleExpiry(): void {
    if (expiry) clearTimeout(expiry);
    expiry = null;
    if (!current) return;
    const left = current.fetchedAt + WEATHER_MAX_AGE_MS - now();
    if (left <= 0) return;
    const timer = setTimeout(() => {
      expiry = null;
      notify();
    }, left + 1000);
    // Node (scripts/check-weather.mjs) must not wait hours for it.
    (timer as { unref?: () => void }).unref?.();
    expiry = timer;
  }

  function remember(w: Weather): void {
    memory.delete(w.place);
    memory.set(w.place, w);
    while (memory.size > MEMORY_PLACES) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
    }
  }

  function usable(w: Weather | null | undefined, forPlace: string | null, at: number): w is Weather {
    return !!w && w.place === forPlace && at - w.fetchedAt < WEATHER_MAX_AGE_MS;
  }

  /** Reads the disk copy once (per login). */
  function hydrate(): Promise<void> {
    if (!disk) {
      const gen = generation;
      disk = deps.storage
        .getItem(WEATHER_DISK_KEY)
        .then((text) => {
          if (gen !== generation || !text) return;
          const saved = reviveWeather(JSON.parse(text));
          if (!saved || now() - saved.fetchedAt >= WEATHER_MAX_AGE_MS) return;
          if (!memory.has(saved.place)) remember(saved);
          if (usable(saved, place, now()) && (!current || current.place !== place)) publish(saved);
        })
        .catch(() => {});
    }
    return disk;
  }

  /** Ask the service unless the copy in hand is fresh. `force` (pull to refresh) always asks. */
  function refresh(force = false): Promise<void> {
    if (!disk) return hydrate().then(() => refresh(force));
    // Where the rider actually is, now that the old copy may have aged.
    if (wanted && wanted.place !== place) moveTo(wanted, false);
    if (!point || !place) return Promise.resolve();
    const at = now();
    if (!force && usable(current, place, at) && at - current.fetchedAt < WEATHER_FRESH_MS) return Promise.resolve();
    // Reuse a running request only when it is for the place shown now: after
    // a move, the old place's request would be handed back and the new place
    // got no weather until the 20-minute refresh (a1cf6de).
    const running = inFlight && inFlightPlace === place ? inFlight : null;
    if (!force && at - lastAttemptAt < WEATHER_RETRY_MS) return running ?? Promise.resolve();
    if (running) return running;
    lastAttemptAt = at;
    const forPlace = place;
    const gen = generation;
    const { latitude, longitude } = point;
    const run = (async () => {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = setTimeout(() => controller?.abort(), timeoutMs);
      try {
        const raw = await deps.fetchJson(weatherUrl(latitude, longitude, deps.apiKey ?? ""), controller?.signal);
        const parsed = parseWeather(raw, forPlace, now());
        if (!parsed || gen !== generation) return;
        remember(parsed);
        void Promise.resolve(deps.storage.setItem(WEATHER_DISK_KEY, JSON.stringify(parsed))).catch(() => {});
        // The rider moved on while this was in flight: keep it, do not show it.
        if (place === forPlace) publish(parsed);
      } catch {
        // No network, timed out or a bad answer: keep what is shown.
      } finally {
        clearTimeout(timer);
      }
    })();
    inFlight = run;
    inFlightPlace = forPlace;
    void run.then(() => {
      if (inFlight === run) {
        inFlight = null;
        inFlightPlace = null;
      }
    });
    return run;
  }

  /**
   * Point the shared weather somewhere. `isFallback`: the default or a
   * remembered place, which a live position replaces at once. Cheap to call
   * on every render with the same cell; a neighbouring cell is taken only
   * once the copy in hand is no longer fresh (lib/weatherRules shouldRepoint).
   * A live position refused for now is kept and taken by a later refresh().
   */
  function setPoint(next: WeatherPoint | null | undefined, isFallback = false): void {
    const resolved = weatherPlace(next);
    // An unusable point resolves to the default: treat it as one.
    const nextFallback = isFallback || !isUsablePoint(next);
    // Only a live position is remembered: a fallback never replaces one anyway.
    if (!nextFallback) wanted = resolved.place === place ? null : resolved;
    moveTo(resolved, nextFallback);
  }

  function moveTo(resolved: { place: string; latitude: number; longitude: number }, nextFallback: boolean): void {
    if (resolved.place === place) {
      if (!nextFallback) fallback = false;
      return;
    }
    const held = usable(current, place, now()) ? current : memory.get(place ?? "") ?? null;
    if (
      !shouldRepoint({
        currentPlace: place,
        nextPlace: resolved.place,
        currentFetchedAt: held && held.place === place ? held.fetchedAt : null,
        now: now(),
        currentIsFallback: fallback,
        nextIsFallback: nextFallback,
      })
    ) {
      return;
    }
    place = resolved.place;
    point = { latitude: resolved.latitude, longitude: resolved.longitude };
    fallback = nextFallback;
    if (wanted?.place === place) wanted = null;
    lastAttemptAt = 0;
    const mem = memory.get(resolved.place);
    if (usable(mem, resolved.place, now())) publish(mem);
    // Else keep what is shown (a neighbouring cell's copy) until the new
    // answer arrives, as long as it is not too old to show at all.
    else if (current && now() - current.fetchedAt >= WEATHER_MAX_AGE_MS) publish(null);
  }

  /** Forget everything (logout): memory, the disk copy and any answer still on its way. */
  async function forget(): Promise<void> {
    generation += 1;
    place = null;
    point = null;
    wanted = null;
    fallback = true;
    inFlight = null;
    inFlightPlace = null;
    lastAttemptAt = 0;
    memory.clear();
    disk = Promise.resolve();
    publish(null);
    await Promise.resolve(deps.storage.removeItem(WEATHER_DISK_KEY)).catch(() => {});
  }

  /** The last saved place, for a cold start with no position (read from the disk copy). */
  async function savedPlace(): Promise<string | null> {
    await hydrate();
    let latest: Weather | null = null;
    for (const w of memory.values()) if (!latest || w.fetchedAt > latest.fetchedAt) latest = w;
    return latest?.place ?? null;
  }

  return {
    getCurrent: shown,
    getPlace: (): string | null => place,
    isFallback: (): boolean => fallback,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setPoint,
    refresh,
    forget,
    savedPlace,
    /** Developer tools: what the store holds right now. */
    state(): WeatherStoreState {
      return { place, fallback, shown: current, requesting: inFlight != null, lastAttemptAt };
    },
  };
}

export type WeatherStore = ReturnType<typeof createWeatherStore>;
