/**
 * Weather rules (ported from the shopkeeper's lib/weather.ts, 5ec4beb): which
 * sky a weather code is, the greeting, the sky's phase, the one useful line
 * for a rider, where the weather is for, and reading Open-Meteo's answer.
 *
 * Pure: no react-native import, so scripts/check-weather.mjs runs it in plain
 * Node. The shared copy and the hook live in lib/weatherStore.ts and
 * lib/weather.ts.
 */
import { Sky } from "../constants/theme";

export type WeatherKind = "clear" | "partly" | "cloudy" | "fog" | "drizzle" | "rain" | "storm" | "snow";
export type SkyPhase = "dawn" | "day" | "dusk" | "night";

export type WeatherHour = { time: number; tempC: number; kind: WeatherKind; rainChance: number; isDay: boolean };
export type WeatherDay = { time: number; hiC: number; loC: number; kind: WeatherKind; rainChance: number };

export type Weather = {
  /** When this was fetched (ms since epoch). */
  fetchedAt: number;
  /** The rounded point it is for, e.g. "22.6,88.4". */
  place: string;
  tempC: number;
  feelsC: number;
  kind: WeatherKind;
  isDay: boolean;
  humidity: number;
  windKmh: number;
  /** Today's sunrise / sunset (ms since epoch); 0 when the service left them out. */
  sunrise: number;
  sunset: number;
  /** Hourly forecast from the current hour, at most 24 entries. */
  hours: WeatherHour[];
  /** Today first, at most 3 entries. */
  days: WeatherDay[];
};

export type WeatherPoint = { latitude?: number | string | null; longitude?: number | string | null };

/** Kolkata: where the shops (and so the riders) are. Used only with no usable position. */
export const DEFAULT_WEATHER_POINT = { latitude: 22.57, longitude: 88.36 } as const;

/** A fetched answer is reused this long before asking again. */
export const WEATHER_FRESH_MS = 20 * 60_000;
/** Older than this it is not shown at all, even with no network. */
export const WEATHER_MAX_AGE_MS = 3 * 60 * 60_000;
/** A failed request is tried again at most this often (not on every focus). */
export const WEATHER_RETRY_MS = 60_000;
export const WEATHER_REQUEST_TIMEOUT_MS = 10_000;
/**
 * Decimals kept of the rider's position. One decimal is a cell of about 11 km:
 * weather does not change faster than that, a riding partner does not trigger
 * a request every kilometre, and only a coarse point leaves the phone. (The
 * shopkeeper keeps two: a shop does not move.)
 */
export const WEATHER_PLACE_DECIMALS = 1;

/** WMO weather code (what Open-Meteo sends) to the handful of skies the app draws. */
export function kindFromCode(code: number | null | undefined): WeatherKind {
  if (code == null) return "clear";
  const c = Number(code);
  if (!Number.isFinite(c)) return "clear";
  if (c === 0) return "clear";
  if (c === 1 || c === 2) return "partly";
  if (c === 3) return "cloudy";
  if (c === 45 || c === 48) return "fog";
  if (c >= 51 && c <= 57) return "drizzle";
  if ((c >= 61 && c <= 67) || (c >= 80 && c <= 82)) return "rain";
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) return "snow";
  if (c >= 95) return "storm";
  return "cloudy";
}

/** The words shown for a sky. `isDay` only changes a clear sky's name. */
export function kindLabel(kind: WeatherKind, isDay = true): string {
  switch (kind) {
    case "clear":
      return isDay ? "Sunny" : "Clear night";
    case "partly":
      return "Partly cloudy";
    case "cloudy":
      return "Cloudy";
    case "fog":
      return "Foggy";
    case "drizzle":
      return "Light rain";
    case "rain":
      return "Rain";
    case "storm":
      return "Thunderstorm";
    case "snow":
      return "Snow";
  }
}

export type WeatherIconName =
  | "weather-sunny"
  | "weather-night"
  | "weather-partly-cloudy"
  | "weather-night-partly-cloudy"
  | "weather-cloudy"
  | "weather-fog"
  | "weather-rainy"
  | "weather-pouring"
  | "weather-lightning-rainy"
  | "weather-snowy";

/** MaterialCommunityIcons glyph for a sky (the rider's icon family). */
export function kindIcon(kind: WeatherKind, isDay = true): WeatherIconName {
  switch (kind) {
    case "clear":
      return isDay ? "weather-sunny" : "weather-night";
    case "partly":
      return isDay ? "weather-partly-cloudy" : "weather-night-partly-cloudy";
    case "cloudy":
      return "weather-cloudy";
    case "fog":
      return "weather-fog";
    case "drizzle":
      return "weather-rainy";
    case "rain":
      return "weather-pouring";
    case "storm":
      return "weather-lightning-rainy";
    case "snow":
      return "weather-snowy";
  }
}

/** "Good morning" / "Good afternoon" / "Good evening" for an hour of the day (0 to 23). */
export function greetingFor(hour: number): string {
  if (hour >= 4 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  return "Good evening";
}

const DAWN_DUSK_MS = 45 * 60_000;

/**
 * Which sky to paint. With real sunrise / sunset: dawn and dusk are the 45
 * minutes either side of them. Without (no weather yet): by the clock.
 */
export function skyPhase(now: number, sunrise = 0, sunset = 0): SkyPhase {
  if (sunrise > 0 && sunset > sunrise) {
    if (Math.abs(now - sunrise) <= DAWN_DUSK_MS) return "dawn";
    if (Math.abs(now - sunset) <= DAWN_DUSK_MS) return "dusk";
    return now > sunrise && now < sunset ? "day" : "night";
  }
  const hour = new Date(now).getHours();
  if (hour >= 5 && hour < 7) return "dawn";
  if (hour >= 7 && hour < 17) return "day";
  if (hour >= 17 && hour < 19) return "dusk";
  return "night";
}

/** "5 pm", "12 am". */
export function hourLabel(time: number): string {
  const h = new Date(time).getHours();
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${twelve} ${h < 12 ? "am" : "pm"}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** "Thu, 10 Dec". */
export function dateLabel(time: number): string {
  const d = new Date(time);
  return `${WEEKDAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** "Today", "Tomorrow", then the weekday. */
export function dayLabel(time: number, now: number): string {
  const day = new Date(time);
  const today = new Date(now);
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((startOf(day) - startOf(today)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  return WEEKDAYS[day.getDay()];
}

/** "Updated just now", "Updated 12 min ago", "Updated 2 hours ago". */
export function updatedLabel(fetchedAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - fetchedAt) / 60_000));
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `Updated ${hours} hour${hours === 1 ? "" : "s"} ago`;
}

const WET: readonly WeatherKind[] = ["drizzle", "rain", "storm"];
const RAIN_SOON_HOURS = 6;
const RAIN_LIKELY_PERCENT = 60;

/** True for the skies that make roads wet (drizzle, rain, storm). */
export function isWet(kind: WeatherKind): boolean {
  return WET.includes(kind);
}

/** The first hour in the next few that is likely to be wet, or null. */
export function rainSoon(weather: Weather, now: number): WeatherHour | null {
  const until = now + RAIN_SOON_HOURS * 3_600_000;
  for (const h of weather.hours) {
    if (h.time <= now || h.time > until) continue;
    if (WET.includes(h.kind) || h.rainChance >= RAIN_LIKELY_PERCENT) return h;
  }
  return null;
}

/** Today's high and low, when the forecast has them. */
export function todayRange(weather: Weather): { hiC: number; loC: number } | null {
  const today = weather.days[0];
  return today ? { hiC: today.hiC, loC: today.loC } : null;
}

/**
 * The one line under the temperature: what the weather means for a rider
 * right now. Rain and storms first (slippery roads, wet parcels), then rain on
 * the way, then fog, heat and cold; else the day's range.
 */
export function weatherTip(weather: Weather, now: number): string {
  if (weather.kind === "storm") return "Thunderstorm nearby. Find shelter if it gets heavy.";
  if (weather.kind === "rain") return "Raining. Roads may be slippery, ride carefully.";
  if (weather.kind === "drizzle") return "Light rain. Keep orders covered on the bike.";
  const soon = rainSoon(weather, now);
  if (soon) return `Rain likely around ${hourLabel(soon.time)}. Keep a raincoat handy.`;
  if (weather.kind === "fog") return "Foggy. Use headlights and ride slower.";
  if (weather.feelsC >= 38) return "Very hot. Drink water between deliveries.";
  if (weather.tempC <= 12) return `Feels like ${Math.round(weather.feelsC)}°. A cold day.`;
  const range = todayRange(weather);
  if (range) return `High ${Math.round(range.hiC)}° · Low ${Math.round(range.loC)}°`;
  return kindLabel(weather.kind, weather.isDay);
}

/**
 * A short warning for the delivery screen, only while it is wet right now
 * (rain on the way is for the bar and the sheet, not mid-delivery). Null when
 * there is nothing to warn about.
 */
export function rideWarning(weather: Weather | null): string | null {
  if (!weather) return null;
  if (weather.kind === "storm") return "Thunderstorm nearby: find shelter if it gets heavy";
  if (weather.kind === "rain") return "Raining: roads may be slippery";
  if (weather.kind === "drizzle") return "Light rain: keep the order covered";
  return null;
}

/** True when a point is a real position (not missing, (0, 0) or out of range). */
export function isUsablePoint(point: WeatherPoint | null | undefined): boolean {
  if (point?.latitude == null || point?.longitude == null) return false;
  if (point.latitude === "" || point.longitude === "") return false;
  const lat = Number(point.latitude);
  const lng = Number(point.longitude);
  // (0, 0) is what a missing fix often carries: not a real place.
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
}

/** A usable point, or the default. Rounded to WEATHER_PLACE_DECIMALS. */
export function weatherPlace(point: WeatherPoint | null | undefined): { latitude: number; longitude: number; place: string } {
  const usable = isUsablePoint(point);
  const factor = 10 ** WEATHER_PLACE_DECIMALS;
  const round = (v: number) => Math.round(v * factor) / factor;
  const latitude = round(usable ? Number(point!.latitude) : DEFAULT_WEATHER_POINT.latitude);
  const longitude = round(usable ? Number(point!.longitude) : DEFAULT_WEATHER_POINT.longitude);
  return {
    latitude,
    longitude,
    place: `${latitude.toFixed(WEATHER_PLACE_DECIMALS)},${longitude.toFixed(WEATHER_PLACE_DECIMALS)}`,
  };
}

/** The point a place string ("22.6,88.4") stands for, or null. */
export function pointFromPlace(place: string | null | undefined): { latitude: number; longitude: number } | null {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(place ?? "");
  if (!m) return null;
  const point = { latitude: Number(m[1]), longitude: Number(m[2]) };
  return isUsablePoint(point) ? point : null;
}

/**
 * Whether the shared weather should move to a new rounded place. A rider
 * crosses cells all day: a fresh copy for the old cell is kept over a
 * neighbouring cell until it ages
 * (so riding along a cell edge does not ask again and again), the default
 * point gives way to a real position at once, and a real position is never
 * replaced by the default.
 */
export function shouldRepoint(args: {
  currentPlace: string | null;
  nextPlace: string;
  /** fetchedAt of the copy held for currentPlace, or null with none. */
  currentFetchedAt: number | null;
  now: number;
  currentIsFallback: boolean;
  nextIsFallback: boolean;
}): boolean {
  const { currentPlace, nextPlace, currentFetchedAt, now, currentIsFallback, nextIsFallback } = args;
  if (currentPlace == null) return true;
  if (nextPlace === currentPlace) return false;
  if (nextIsFallback && !currentIsFallback) return false;
  if (currentIsFallback && !nextIsFallback) return true;
  if (currentFetchedAt == null) return true;
  // Only a neighbouring cell is held: a fresh copy for a place the rider has
  // ridden well away from is the wrong weather, however fresh.
  if (!adjacentPlaces(currentPlace, nextPlace)) return true;
  return now - currentFetchedAt >= WEATHER_FRESH_MS;
}

/** True when two place strings are the same or touching cells (one step apart at most each way). */
export function adjacentPlaces(a: string, b: string): boolean {
  const pa = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(a);
  const pb = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(b);
  if (!pa || !pb) return false;
  const factor = 10 ** WEATHER_PLACE_DECIMALS;
  // Counted in whole cells, so float error (22.7 - 22.6) does not matter.
  const steps = (x: string, y: string) => Math.abs(Math.round(Number(x) * factor) - Math.round(Number(y) * factor));
  return steps(pa[1], pb[1]) <= 1 && steps(pa[2], pb[2]) <= 1;
}

// ─── Reading the service's answer ─────────────────────────────────────────────

function num(v: unknown, fallback = 0): number {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Open-Meteo's answer (asked with `timeformat=unixtime`) to a `Weather`, or null when it is not usable. */
export function parseWeather(raw: unknown, place: string, fetchedAt: number): Weather | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, any>;
  const cur = r.current;
  if (!cur || cur.temperature_2m == null || !Number.isFinite(Number(cur.temperature_2m))) return null;

  const hours: WeatherHour[] = [];
  const hourly = r.hourly;
  if (hourly && Array.isArray(hourly.time)) {
    // From the hour we are in (the list starts at midnight). Not rounded to the
    // clock hour: India's hours start on the half hour in UTC.
    const from = fetchedAt - 3_600_000;
    for (let i = 0; i < hourly.time.length && hours.length < 24; i++) {
      const time = num(hourly.time[i]) * 1000;
      if (time <= from) continue;
      hours.push({
        time,
        tempC: num(hourly.temperature_2m?.[i]),
        kind: kindFromCode(hourly.weather_code?.[i]),
        rainChance: Math.max(0, Math.min(100, num(hourly.precipitation_probability?.[i]))),
        isDay: num(hourly.is_day?.[i], 1) === 1,
      });
    }
  }

  const days: WeatherDay[] = [];
  const daily = r.daily;
  if (daily && Array.isArray(daily.time)) {
    for (let i = 0; i < daily.time.length && days.length < 3; i++) {
      days.push({
        time: num(daily.time[i]) * 1000,
        hiC: num(daily.temperature_2m_max?.[i]),
        loC: num(daily.temperature_2m_min?.[i]),
        kind: kindFromCode(daily.weather_code?.[i]),
        rainChance: Math.max(0, Math.min(100, num(daily.precipitation_probability_max?.[i]))),
      });
    }
  }

  return {
    fetchedAt,
    place,
    tempC: num(cur.temperature_2m),
    feelsC: num(cur.apparent_temperature, num(cur.temperature_2m)),
    kind: kindFromCode(cur.weather_code),
    isDay: num(cur.is_day, 1) === 1,
    humidity: Math.max(0, Math.min(100, num(cur.relative_humidity_2m))),
    windKmh: Math.max(0, num(cur.wind_speed_10m)),
    sunrise: num(daily?.sunrise?.[0]) * 1000,
    sunset: num(daily?.sunset?.[0]) * 1000,
    hours,
    days,
  };
}

/** A copy read back from storage, or null when it is not a Weather (old format, damaged). */
export function reviveWeather(raw: unknown): Weather | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Partial<Weather>;
  if (typeof w.place !== "string" || typeof w.fetchedAt !== "number" || typeof w.tempC !== "number") return null;
  if (!Array.isArray(w.hours) || !Array.isArray(w.days) || typeof w.kind !== "string") return null;
  return w as Weather;
}

/**
 * Open-Meteo's free address is for non-commercial use. With a paid key
 * (EXPO_PUBLIC_OPEN_METEO_API_KEY, read in lib/weather.ts) the customer
 * address is used instead. The key ships inside the app: a public key.
 */
export function weatherUrl(latitude: number, longitude: number, apiKey = ""): string {
  return (
    (apiKey ? "https://customer-api.open-meteo.com/v1/forecast" : "https://api.open-meteo.com/v1/forecast") +
    `?latitude=${latitude}&longitude=${longitude}` +
    "&current=temperature_2m,apparent_temperature,relative_humidity_2m,is_day,weather_code,wind_speed_10m" +
    "&hourly=temperature_2m,weather_code,precipitation_probability,is_day" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset" +
    "&timezone=auto&timeformat=unixtime&forecast_days=3" +
    (apiKey ? `&apikey=${encodeURIComponent(apiKey)}` : "")
  );
}

// ─── The sky's colours ────────────────────────────────────────────────────────

/** The gradient (top, bottom) for a sky. */
export function skyGradient(kind: WeatherKind, phase: SkyPhase): readonly [string, string] {
  const g = Sky.gradients;
  if (kind === "storm") return phase === "night" ? g.nightCloudy : g.storm;
  if (phase === "night") return kind === "clear" || kind === "partly" ? g.night : g.nightCloudy;
  if (kind === "fog") return g.fog;
  if (kind === "rain" || kind === "drizzle") return g.rain;
  if (kind === "cloudy" || kind === "snow") return g.dayCloudy;
  if (phase === "dawn") return g.dawn;
  if (phase === "dusk") return g.dusk;
  return g.day;
}

function channel(hex: string, at: number): number {
  return parseInt(hex.slice(at, at + 2), 16);
}

/** `a` to `b` (both "#RRGGBB") at `t` in 0..1. */
export function mixHex(a: string, b: string, t: number): string {
  const part = (at: number) =>
    Math.round(channel(a, at) + (channel(b, at) - channel(a, at)) * t)
      .toString(16)
      .padStart(2, "0");
  return `#${part(1)}${part(3)}${part(5)}`;
}
