/**
 * Plain-Node checks for the weather banner's rules (lib/weatherRules.ts) and
 * the shared copy (lib/weatherStore.ts), ported from the shopkeeper's
 * __tests__/weather.test.ts (5ec4beb) with the rider's tips, the rider's
 * ~11 km rounding, and the a1cf6de in-flight fix.
 *
 *   node scripts/check-weather.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import "./ts-resolve-hooks.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const {
  DEFAULT_WEATHER_POINT,
  WEATHER_FRESH_MS,
  WEATHER_MAX_AGE_MS,
  adjacentPlaces,
  dayLabel,
  greetingFor,
  hourLabel,
  isUsablePoint,
  kindFromCode,
  kindIcon,
  kindLabel,
  mixHex,
  parseWeather,
  pointFromPlace,
  rainSoon,
  rideWarning,
  shouldRepoint,
  skyGradient,
  skyPhase,
  updatedLabel,
  weatherPlace,
  weatherTip,
  weatherUrl,
} = await import("../lib/weatherRules.ts");
const { createWeatherStore, WEATHER_DISK_KEY } = await import("../lib/weatherStore.ts");
const { Sky } = await import("../constants/theme.ts");

const HOUR = 3_600_000;
const NOON = new Date(2026, 11, 10, 12, 0, 0).getTime();

function weather(over = {}) {
  return {
    fetchedAt: NOON,
    place: "22.6,88.4",
    tempC: 27,
    feelsC: 28,
    kind: "clear",
    isDay: true,
    humidity: 50,
    windKmh: 6,
    sunrise: NOON - 6 * HOUR,
    sunset: NOON + 5 * HOUR,
    hours: [],
    days: [{ time: NOON, hiC: 30.4, loC: 19.6, kind: "clear", rainChance: 0 }],
    ...over,
  };
}

test("kindFromCode maps the service's codes to the skies the app draws", () => {
  assert.equal(kindFromCode(0), "clear");
  assert.equal(kindFromCode(2), "partly");
  assert.equal(kindFromCode(3), "cloudy");
  assert.equal(kindFromCode(45), "fog");
  assert.equal(kindFromCode(53), "drizzle");
  assert.equal(kindFromCode(63), "rain");
  assert.equal(kindFromCode(81), "rain");
  assert.equal(kindFromCode(73), "snow");
  assert.equal(kindFromCode(95), "storm");
  assert.equal(kindFromCode(99), "storm");
});

test("kindFromCode never throws on a missing or odd code", () => {
  assert.equal(kindFromCode(undefined), "clear");
  assert.equal(kindFromCode(null), "clear");
  assert.equal(kindFromCode(42), "cloudy");
});

test("labels and icons name a clear sky by day and by night", () => {
  assert.equal(kindLabel("clear", true), "Sunny");
  assert.equal(kindLabel("clear", false), "Clear night");
  assert.equal(kindIcon("clear", true), "weather-sunny");
  assert.equal(kindIcon("clear", false), "weather-night");
  assert.equal(kindIcon("storm"), "weather-lightning-rainy");
});

test("greetingFor follows the hour", () => {
  assert.equal(greetingFor(4), "Good morning");
  assert.equal(greetingFor(11), "Good morning");
  assert.equal(greetingFor(12), "Good afternoon");
  assert.equal(greetingFor(16), "Good afternoon");
  assert.equal(greetingFor(17), "Good evening");
  assert.equal(greetingFor(23), "Good evening");
  assert.equal(greetingFor(2), "Good evening");
});

test("skyPhase uses the real sunrise and sunset, else the clock", () => {
  const sunrise = new Date(2026, 11, 10, 6, 10).getTime();
  const sunset = new Date(2026, 11, 10, 16, 55).getTime();
  assert.equal(skyPhase(sunrise + 10 * 60_000, sunrise, sunset), "dawn");
  assert.equal(skyPhase(sunrise + 2 * HOUR, sunrise, sunset), "day");
  assert.equal(skyPhase(sunset - 20 * 60_000, sunrise, sunset), "dusk");
  assert.equal(skyPhase(sunset + 2 * HOUR, sunrise, sunset), "night");
  assert.equal(skyPhase(sunrise - 3 * HOUR, sunrise, sunset), "night");
  assert.equal(skyPhase(new Date(2026, 11, 10, 6, 0).getTime()), "dawn");
  assert.equal(skyPhase(new Date(2026, 11, 10, 13, 0).getTime()), "day");
  assert.equal(skyPhase(new Date(2026, 11, 10, 18, 0).getTime()), "dusk");
  assert.equal(skyPhase(new Date(2026, 11, 10, 22, 0).getTime()), "night");
});

test("hours on a 12 hour clock; today, tomorrow, then the weekday; updated ago", () => {
  assert.equal(hourLabel(new Date(2026, 11, 10, 0, 0).getTime()), "12 am");
  assert.equal(hourLabel(new Date(2026, 11, 10, 9, 0).getTime()), "9 am");
  assert.equal(hourLabel(new Date(2026, 11, 10, 12, 0).getTime()), "12 pm");
  assert.equal(hourLabel(new Date(2026, 11, 10, 17, 0).getTime()), "5 pm");
  assert.equal(dayLabel(NOON, NOON), "Today");
  assert.equal(dayLabel(NOON + 24 * HOUR, NOON), "Tomorrow");
  assert.equal(dayLabel(NOON + 48 * HOUR, NOON), "Sat");
  assert.equal(updatedLabel(NOON, NOON + 20_000), "Updated just now");
  assert.equal(updatedLabel(NOON, NOON + 12 * 60_000), "Updated 12 min ago");
  assert.equal(updatedLabel(NOON, NOON + HOUR), "Updated 1 hour ago");
  assert.equal(updatedLabel(NOON, NOON + 2 * HOUR), "Updated 2 hours ago");
});

test("weatherTip puts rain now first, in the rider's words", () => {
  assert.equal(weatherTip(weather({ kind: "storm" }), NOON), "Thunderstorm nearby. Find shelter if it gets heavy.");
  assert.equal(weatherTip(weather({ kind: "rain" }), NOON), "Raining. Roads may be slippery, ride carefully.");
  assert.equal(weatherTip(weather({ kind: "drizzle" }), NOON), "Light rain. Keep orders covered on the bike.");
});

test("weatherTip warns of rain in the next six hours, by its hour", () => {
  const hours = [
    { time: NOON, tempC: 27, kind: "clear", rainChance: 90, isDay: true },
    { time: NOON + 2 * HOUR, tempC: 27, kind: "clear", rainChance: 20, isDay: true },
    { time: NOON + 5 * HOUR, tempC: 25, kind: "rain", rainChance: 70, isDay: true },
  ];
  const w = weather({ hours });
  // The hour we are in does not count: that is "now", not "soon".
  assert.equal(rainSoon(w, NOON)?.time, NOON + 5 * HOUR);
  assert.equal(weatherTip(w, NOON), "Rain likely around 5 pm. Keep a raincoat handy.");
});

test("weatherTip ignores rain more than six hours away", () => {
  const hours = [{ time: NOON + 8 * HOUR, tempC: 24, kind: "rain", rainChance: 80, isDay: false }];
  assert.equal(rainSoon(weather({ hours }), NOON), null);
});

test("weatherTip mentions fog, heat, cold, and otherwise the day's range", () => {
  assert.equal(weatherTip(weather({ kind: "fog" }), NOON), "Foggy. Use headlights and ride slower.");
  assert.equal(weatherTip(weather({ tempC: 39, feelsC: 43 }), NOON), "Very hot. Drink water between deliveries.");
  assert.equal(weatherTip(weather({ tempC: 10, feelsC: 8 }), NOON), "Feels like 8°. A cold day.");
  assert.equal(weatherTip(weather(), NOON), "High 30° · Low 20°");
  assert.equal(weatherTip(weather({ days: [] }), NOON), "Sunny");
});

test("rideWarning only while it is wet right now", () => {
  assert.equal(rideWarning(null), null);
  assert.equal(rideWarning(weather()), null);
  assert.equal(rideWarning(weather({ kind: "fog" })), null);
  assert.match(rideWarning(weather({ kind: "rain" })), /slippery/);
  assert.match(rideWarning(weather({ kind: "storm" })), /shelter/);
  assert.match(rideWarning(weather({ kind: "drizzle" })), /covered/);
  // Rain on the way is not a mid-delivery warning.
  const hours = [{ time: NOON + 2 * HOUR, tempC: 25, kind: "rain", rainChance: 90, isDay: true }];
  assert.equal(rideWarning(weather({ hours })), null);
});

test("weatherPlace rounds the rider's position to one decimal (about 11 km)", () => {
  assert.deepEqual(weatherPlace({ latitude: 22.57264, longitude: "88.36389" }), { latitude: 22.6, longitude: 88.4, place: "22.6,88.4" });
  assert.deepEqual(weatherPlace({ latitude: 22.5, longitude: 88.04 }), { latitude: 22.5, longitude: 88, place: "22.5,88.0" });
});

test("weatherPlace falls back to Kolkata for a missing, zero or impossible point", () => {
  const fallback = { latitude: 22.6, longitude: 88.4, place: "22.6,88.4" };
  assert.equal(DEFAULT_WEATHER_POINT.latitude, 22.57);
  for (const p of [null, undefined, {}, { latitude: 0, longitude: 0 }, { latitude: 122, longitude: 88 }, { latitude: "abc", longitude: 88 }, { latitude: "", longitude: "" }]) {
    assert.deepEqual(weatherPlace(p), fallback, JSON.stringify(p));
    assert.equal(isUsablePoint(p), false, JSON.stringify(p));
  }
  assert.deepEqual(pointFromPlace("22.6,88.4"), { latitude: 22.6, longitude: 88.4 });
  assert.equal(pointFromPlace("0.0,0.0"), null);
  assert.equal(pointFromPlace("junk"), null);
  assert.equal(pointFromPlace(null), null);
});

test("weatherUrl sends only the rounded point, and the key only when there is one", () => {
  const free = weatherUrl(22.6, 88.4, "");
  assert.ok(free.startsWith("https://api.open-meteo.com/v1/forecast?latitude=22.6&longitude=88.4&"), free);
  assert.doesNotMatch(free, /apikey/);
  const paid = weatherUrl(22.6, 88.4, "dummy key");
  assert.ok(paid.startsWith("https://customer-api.open-meteo.com/"));
  assert.match(paid, /&apikey=dummy%20key$/);
});

const sec = (ms) => Math.round(ms / 1000);
const ANSWER = {
  current: { temperature_2m: 25.1, apparent_temperature: 25.9, relative_humidity_2m: 46, is_day: 1, weather_code: 0, wind_speed_10m: 3.7 },
  hourly: {
    // India's hours start on the half hour in UTC: 11:30, 12:30 (now is 12:00), 13:30.
    time: [sec(NOON - 2 * HOUR - HOUR / 2), sec(NOON - HOUR / 2), sec(NOON + HOUR / 2), sec(NOON + 1.5 * HOUR)],
    temperature_2m: [22, 24, 25, 26],
    weather_code: [0, 0, 2, 61],
    precipitation_probability: [0, 0, 10, 140],
    is_day: [1, 1, 1, 1],
  },
  daily: {
    time: [sec(NOON - 12 * HOUR), sec(NOON + 12 * HOUR)],
    weather_code: [0, 51],
    temperature_2m_max: [26.6, 27.2],
    temperature_2m_min: [16.9, 17.2],
    precipitation_probability_max: [0, 8],
    sunrise: [sec(NOON - 6 * HOUR)],
    sunset: [sec(NOON + 5 * HOUR)],
  },
};

test("parseWeather reads the current weather, the hours from now on and the days", () => {
  const w = parseWeather(ANSWER, "22.6,88.4", NOON);
  assert.equal(w.tempC, 25.1);
  assert.equal(w.kind, "clear");
  assert.equal(w.isDay, true);
  assert.equal(w.humidity, 46);
  assert.equal(w.sunrise, NOON - 6 * HOUR);
  // The hour that started 30 minutes ago is "now"; the one before is dropped.
  assert.deepEqual(w.hours.map((h) => h.tempC), [24, 25, 26]);
  assert.equal(w.hours[2].kind, "rain");
  assert.equal(w.hours[2].rainChance, 100);
  assert.equal(w.days.length, 2);
  assert.equal(w.days[1].kind, "drizzle");
});

test("parseWeather is null with no current temperature, and survives a current-only answer", () => {
  assert.equal(parseWeather(null, "p", NOON), null);
  assert.equal(parseWeather({}, "p", NOON), null);
  assert.equal(parseWeather({ current: { temperature_2m: "x" } }, "p", NOON), null);
  assert.equal(parseWeather({ current: { temperature_2m: null } }, "p", NOON), null);
  const w = parseWeather({ current: { temperature_2m: 20, weather_code: 3, is_day: 0 } }, "p", NOON);
  assert.equal(w.kind, "cloudy");
  assert.equal(w.isDay, false);
  assert.equal(w.feelsC, 20);
  assert.deepEqual(w.hours, []);
  assert.deepEqual(w.days, []);
  assert.equal(w.sunrise, 0);
});

test("skyGradient covers every weather and time of day; mixHex blends", () => {
  assert.equal(skyGradient("clear", "day"), Sky.gradients.day);
  assert.equal(skyGradient("partly", "dawn"), Sky.gradients.dawn);
  assert.equal(skyGradient("clear", "dusk"), Sky.gradients.dusk);
  assert.equal(skyGradient("clear", "night"), Sky.gradients.night);
  assert.equal(skyGradient("rain", "night"), Sky.gradients.nightCloudy);
  assert.equal(skyGradient("rain", "dusk"), Sky.gradients.rain);
  assert.equal(skyGradient("storm", "day"), Sky.gradients.storm);
  assert.equal(skyGradient("fog", "dawn"), Sky.gradients.fog);
  assert.equal(skyGradient("cloudy", "day"), Sky.gradients.dayCloudy);
  for (const kind of ["clear", "partly", "cloudy", "fog", "drizzle", "rain", "storm", "snow"]) {
    for (const phase of ["dawn", "day", "dusk", "night"]) {
      const g = skyGradient(kind, phase);
      assert.ok(Array.isArray(g) && g.length === 2 && g.every((c) => /^#[0-9A-F]{6}$/i.test(c)), `${kind} ${phase}`);
    }
  }
  assert.equal(mixHex("#000000", "#ffffff", 0), "#000000");
  assert.equal(mixHex("#000000", "#ffffff", 1), "#ffffff");
  assert.equal(mixHex("#102030", "#304050", 0.5), "#203040");
});

test("shouldRepoint: a fresh copy holds over a neighbouring cell; the default gives way to a real position", () => {
  const base = { currentPlace: "22.6,88.4", nextPlace: "22.7,88.4", now: NOON, currentIsFallback: false, nextIsFallback: false };
  assert.equal(shouldRepoint({ ...base, currentPlace: null, currentFetchedAt: null }), true);
  assert.equal(shouldRepoint({ ...base, nextPlace: "22.6,88.4", currentFetchedAt: null }), false);
  assert.equal(shouldRepoint({ ...base, currentFetchedAt: NOON - 5 * 60_000 }), false);
  assert.equal(shouldRepoint({ ...base, currentFetchedAt: NOON - WEATHER_FRESH_MS }), true);
  assert.equal(shouldRepoint({ ...base, currentFetchedAt: null }), true);
  assert.equal(shouldRepoint({ ...base, currentIsFallback: true, currentFetchedAt: NOON }), true);
  assert.equal(shouldRepoint({ ...base, nextIsFallback: true, currentFetchedAt: null }), false);
  // A cell the rider has ridden well away from is not held, however fresh.
  assert.equal(shouldRepoint({ ...base, nextPlace: "22.9,88.4", currentFetchedAt: NOON - 5 * 60_000 }), true);
  assert.equal(shouldRepoint({ ...base, nextPlace: "22.7,88.5", currentFetchedAt: NOON - 5 * 60_000 }), false, "diagonal neighbour");
});

test("adjacentPlaces: touching cells only, counted in whole cells", () => {
  assert.equal(adjacentPlaces("22.6,88.4", "22.7,88.3"), true);
  assert.equal(adjacentPlaces("22.6,88.4", "22.6,88.4"), true);
  assert.equal(adjacentPlaces("22.6,88.4", "22.8,88.4"), false);
  assert.equal(adjacentPlaces("-0.1,88.0", "0.0,87.9"), true);
  assert.equal(adjacentPlaces("junk", "22.6,88.4"), false);
});

// ─── The shared copy ──────────────────────────────────────────────────────────

/** A store with a fake clock, fake storage and requests the test answers by hand. */
function harness({ disk = {} } = {}) {
  let now = NOON;
  const storage = new Map(Object.entries(disk));
  const requests = [];
  const store = createWeatherStore({
    now: () => now,
    storage: {
      getItem: async (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: async (k, v) => void storage.set(k, v),
      removeItem: async (k) => void storage.delete(k),
    },
    // Honours the store's abort, like fetch: a request the test leaves
    // unanswered ends at the (short) timeout instead of holding Node open.
    fetchJson: (url, signal) =>
      new Promise((resolve, reject) => {
        requests.push({ url, resolve, reject });
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    timeoutMs: 300,
  });
  const tick = () => new Promise((r) => setImmediate(r));
  return {
    store,
    storage,
    requests,
    tick,
    advance: (ms) => (now += ms),
    answer: async (i, temp = 25) => {
      requests[i].resolve({ ...ANSWER, current: { ...ANSWER.current, temperature_2m: temp } });
      await tick();
      await tick();
    },
  };
}

const KOLKATA = { latitude: 22.57, longitude: 88.36 };
const HOWRAH = { latitude: 22.59, longitude: 88.26 }; // 22.6,88.3: the neighbouring cell
const SALT_LAKE = { latitude: 22.58, longitude: 88.41 }; // 22.6,88.4: the same cell as KOLKATA

test("store: one request per cell; moving within the cell asks nothing", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  void h.store.refresh();
  await h.tick();
  assert.equal(h.requests.length, 1, "two callers share one request");
  assert.match(h.requests[0].url, /latitude=22\.6&longitude=88\.4&/);
  await h.answer(0, 31);
  assert.equal(h.store.getCurrent().tempC, 31);
  h.store.setPoint(SALT_LAKE);
  await h.store.refresh();
  assert.equal(h.requests.length, 1, "same cell, fresh copy");
  assert.ok(h.storage.get(WEATHER_DISK_KEY), "latest copy saved to disk");
});

test("store: a request for the previous place is not reused after a move (a1cf6de)", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  assert.equal(h.requests.length, 1);
  // No copy yet for KOLKATA, so the move is taken at once.
  h.store.setPoint(HOWRAH);
  void h.store.refresh();
  await h.tick();
  assert.equal(h.requests.length, 2, "a new request for the new place");
  assert.match(h.requests[1].url, /longitude=88\.3&/);
  await h.answer(0, 20);
  assert.equal(h.store.getCurrent(), null, "the old place's answer is kept, not shown");
  await h.answer(1, 29);
  assert.equal(h.store.getCurrent().tempC, 29);
  assert.equal(h.store.getCurrent().place, "22.6,88.3");
});

test("store: a fresh copy is kept over a neighbouring cell until it ages", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  await h.answer(0, 30);
  h.store.setPoint(HOWRAH);
  assert.equal(h.store.getPlace(), "22.6,88.4", "riding over the cell edge does not move the weather");
  h.advance(WEATHER_FRESH_MS + 1);
  h.store.setPoint(HOWRAH);
  assert.equal(h.store.getPlace(), "22.6,88.3");
  assert.equal(h.store.getCurrent().tempC, 30, "the old copy stays on screen while the new one loads");
  void h.store.refresh();
  await h.tick();
  assert.equal(h.requests.length, 2);
});

test("store: a refused neighbouring cell is taken by the next refresh once the copy ages", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  await h.answer(0, 30);
  // Held, but remembered: the screen does not call setPoint again for the same cell.
  h.store.setPoint(HOWRAH);
  assert.equal(h.store.getPlace(), "22.6,88.4");
  h.advance(WEATHER_FRESH_MS + 1);
  void h.store.refresh();
  await h.tick();
  assert.equal(h.store.getPlace(), "22.6,88.3");
  assert.equal(h.requests.length, 2);
  assert.match(h.requests[1].url, /latitude=22\.6&longitude=88\.3&/, "the 20-minute refresh asks where the rider is, not the old cell");
});

test("store: a far cell is taken at once, and later refreshes ask for it", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  await h.answer(0, 30);
  h.store.setPoint({ latitude: 22.9, longitude: 88.4 });
  assert.equal(h.store.getPlace(), "22.9,88.4");
  h.advance(WEATHER_FRESH_MS);
  void h.store.refresh();
  await h.tick();
  assert.match(h.requests.at(-1).url, /latitude=22\.9&longitude=88\.4&/);
});

test("store: back in the held cell, a remembered neighbour is dropped", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  await h.answer(0, 30);
  h.store.setPoint(HOWRAH);
  h.store.setPoint(SALT_LAKE);
  h.advance(WEATHER_FRESH_MS + 1);
  void h.store.refresh();
  await h.tick();
  assert.equal(h.store.getPlace(), "22.6,88.4");
  assert.match(h.requests.at(-1).url, /latitude=22\.6&longitude=88\.4&/);
});

test("store: a copy older than the maximum age is no longer shown", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  await h.answer(0, 30);
  h.advance(WEATHER_MAX_AGE_MS - 1);
  assert.equal(h.store.getCurrent().tempC, 30);
  h.advance(1);
  assert.equal(h.store.getCurrent(), null, "no hours-old 'Raining' on the delivery screen");
});

test("store: the default gives way to a live position at once, never the other way", async () => {
  const h = harness();
  h.store.setPoint(null, true);
  assert.equal(h.store.getPlace(), "22.6,88.4");
  assert.equal(h.store.isFallback(), true);
  void h.store.refresh();
  await h.tick();
  await h.answer(0);
  h.store.setPoint(HOWRAH);
  assert.equal(h.store.getPlace(), "22.6,88.3");
  assert.equal(h.store.isFallback(), false);
  h.store.setPoint(null, true);
  assert.equal(h.store.getPlace(), "22.6,88.3");
});

test("store: a failed request is retried at most once a minute, unless forced", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  h.requests[0].reject(new Error("offline"));
  await h.tick();
  await h.tick();
  assert.equal(h.store.getCurrent(), null);
  await h.store.refresh();
  assert.equal(h.requests.length, 1, "within the minute");
  h.advance(61_000);
  void h.store.refresh();
  await h.tick();
  assert.equal(h.requests.length, 2);
  h.requests[1].reject(new Error("offline"));
  await h.tick();
  void h.store.refresh(true);
  await h.tick();
  assert.equal(h.requests.length, 3, "pull to refresh always asks");
});

test("store: the disk copy shows at once and saves a request while fresh; too old is ignored", async () => {
  const saved = parseWeather(ANSWER, "22.6,88.4", NOON - 5 * 60_000);
  const h = harness({ disk: { [WEATHER_DISK_KEY]: JSON.stringify(saved) } });
  assert.equal(await h.store.savedPlace(), "22.6,88.4");
  h.store.setPoint(KOLKATA);
  await h.store.refresh();
  assert.equal(h.requests.length, 0);
  assert.equal(h.store.getCurrent().tempC, 25.1);

  const old = parseWeather(ANSWER, "22.6,88.4", NOON - WEATHER_MAX_AGE_MS - 1);
  const h2 = harness({ disk: { [WEATHER_DISK_KEY]: JSON.stringify(old) } });
  h2.store.setPoint(KOLKATA);
  void h2.store.refresh();
  await h2.tick();
  await h2.tick();
  assert.equal(h2.store.getCurrent(), null);
  assert.equal(h2.requests.length, 1);

  const h3 = harness({ disk: { [WEATHER_DISK_KEY]: "{not json" } });
  assert.equal(await h3.store.savedPlace(), null);
});

test("store: logout forgets memory and disk, and drops an answer still on its way", async () => {
  const h = harness();
  h.store.setPoint(KOLKATA);
  void h.store.refresh();
  await h.tick();
  await h.answer(0);
  assert.ok(h.storage.has(WEATHER_DISK_KEY));
  h.advance(WEATHER_FRESH_MS + 1);
  void h.store.refresh();
  await h.tick();
  assert.equal(h.requests.length, 2);
  let notified = 0;
  h.store.subscribe(() => notified++);
  await h.store.forget();
  assert.equal(h.store.getCurrent(), null);
  assert.equal(h.store.getPlace(), null);
  assert.ok(notified >= 1);
  assert.equal(h.storage.has(WEATHER_DISK_KEY), false);
  await h.answer(1, 40);
  assert.equal(h.store.getCurrent(), null, "the late answer is not shown");
  assert.equal(h.storage.has(WEATHER_DISK_KEY), false, "nor saved");
  assert.equal(await h.store.savedPlace(), null);
});
