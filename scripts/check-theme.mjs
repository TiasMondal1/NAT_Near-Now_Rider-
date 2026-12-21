/**
 * Plain-Node checks for the colour tokens (constants/theme.ts): the WCAG
 * contrast notes in that file's header are measured here, so a later colour
 * tweak that makes small text unreadable outdoors fails `npm test`. Encodes
 * the shopkeeper's d857eeb contrast rules for the rider's token names.
 *
 *   node scripts/check-theme.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Colors, Motion, Sky } from "../constants/theme.ts";

const require = createRequire(import.meta.url);
const { applyLightAppTheme, LIGHT_THEME } = require("../plugins/withLightAppTheme.js");

/** "#RRGGBB" -> [r, g, b] in 0..255. */
function rgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `not a #RRGGBB colour: ${hex}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Hue in degrees, 0..360. */
function hue(hex) {
  const [r, g, b] = rgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function luminance(hex) {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function atLeast(fg, bg, min, label) {
  const ratio = contrast(Colors[fg], Colors[bg]);
  assert.ok(ratio >= min, `${label ?? `${fg} on ${bg}`}: ${ratio.toFixed(2)}:1, needs ${min}:1`);
}

test("small body text is readable on the cream and on white", () => {
  for (const fg of ["text", "textSecondary", "textMuted"]) {
    atLeast(fg, "bg", 4.5);
    atLeast(fg, "card", 4.5);
  }
  // On the sand panels, body text only (muted captions sit on white / cream).
  atLeast("text", "surface", 4.5);
  atLeast("textSecondary", "surface", 4.5);
});

test("brand-coloured text uses accentInk, readable on white, cream and the saffron tint", () => {
  atLeast("accentInk", "card", 4.5);
  atLeast("accentInk", "bg", 4.5);
  atLeast("accentInk", "accentLight", 4.5);
});

test("white on saffron is only for bold button labels (3:1)", () => {
  atLeast("accentText", "accent", 3.0);
  // ...which is why small saffron text needs accentInk at all.
  assert.ok(contrast(Colors.accent, Colors.card) < 4.5, "accent is readable as small text now: accentInk may be unneeded");
});

test("each status set's text is readable on its own tint", () => {
  atLeast("warningText", "warningLight", 4.5);
  atLeast("successText", "successLight", 4.5);
  atLeast("dangerText", "dangerLight", 4.5);
  atLeast("infoText", "infoLight", 4.5);
  atLeast("successText", "card", 4.5);
  atLeast("dangerText", "card", 4.5);
});

test("white text on the solid status fills", () => {
  atLeast("accentText", "dangerStrong", 4.5, "badge text on dangerStrong");
  atLeast("accentText", "successText", 4.5, "verified banner text on successText");
  atLeast("accentText", "danger", 4.5, "offline strip text on danger");
});

test("the warning gold is not the old amber, and stays apart from the saffron", () => {
  assert.notEqual(Colors.warning.toUpperCase(), "#F59E0B");
  // Hue apart: amber (about 38 deg) sat right next to saffron (about 22 deg).
  const gap = Math.abs(hue(Colors.warning) - hue(Colors.accent));
  assert.ok(gap >= 15, `warning and accent hues are only ${gap.toFixed(0)} deg apart`);
});

test("green means a positive state, not the brand", () => {
  assert.equal(Colors.online, Colors.success);
  assert.notEqual(Colors.accent, Colors.success);
  assert.notEqual(Colors.accentLight, Colors.successLight);
});

test("shadows and scrims are untinted / cocoa, and white fills stay white", () => {
  const shadow = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(Colors.shadow);
  assert.ok(shadow, `shadow is not rgba(): ${Colors.shadow}`);
  assert.ok(shadow[1] === shadow[2] && shadow[2] === shadow[3], `shadow has a hue: ${Colors.shadow}`);
  assert.match(Colors.overlay, /^rgba\(/);
  assert.equal(Colors.card.toUpperCase(), "#FFFFFF");
  assert.equal(Colors.accentText.toUpperCase(), "#FFFFFF");
});

test("the screen background matches the splash / launcher cream in app.config.js", async () => {
  const { readFile } = await import("node:fs/promises");
  const config = await readFile(new URL("../app.config.js", import.meta.url), "utf8");
  const creams = [...config.matchAll(/backgroundColor:\s*"(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1].toUpperCase());
  assert.ok(creams.length >= 2, "splash and adaptive icon backgrounds not found");
  for (const c of creams) assert.equal(c, Colors.bg.toUpperCase());
  assert.match(config, /userInterfaceStyle:\s*"light"/);
});

test("Android gets the light app theme from plugins/withLightAppTheme.js", async () => {
  // userInterfaceStyle alone does nothing on Android without expo-system-ui.
  const { readFile } = await import("node:fs/promises");
  const config = await readFile(new URL("../app.config.js", import.meta.url), "utf8");
  assert.match(config, /require\("\.\/plugins\/withLightAppTheme"\)/);
  assert.match(config, /^\s*withLightAppTheme,\s*$/m, "plugin not registered in plugins: []");

  // Expo's default (and its edge-to-edge restore) is DayNight: made Light, once.
  const xml = {
    resources: {
      style: [
        { $: { name: "AppTheme", parent: "Theme.AppCompat.DayNight.NoActionBar" }, item: [{ $: { name: "android:editTextBackground" }, _: "@drawable/rn_edit_text_material" }] },
        { $: { name: "Theme.App.SplashScreen", parent: "Theme.SplashScreen" } },
      ],
    },
  };
  const out = applyLightAppTheme(applyLightAppTheme(xml));
  const themes = out.resources.style.filter((s) => s.$.name === "AppTheme");
  assert.equal(themes.length, 1);
  assert.equal(themes[0].$.parent, LIGHT_THEME);
  assert.doesNotMatch(LIGHT_THEME, /DayNight/);
  assert.equal(themes[0].item.length, 1, "existing AppTheme items kept");
  assert.equal(out.resources.style.find((s) => s.$.name === "Theme.App.SplashScreen").$.parent, "Theme.SplashScreen");

  // No AppTheme yet: one is added, since MainActivity points at @style/AppTheme.
  const empty = applyLightAppTheme({ resources: {} });
  assert.equal(empty.resources.style[0].$.parent, LIGHT_THEME);
});

test("motion timings are short enough not to slow a rider down", () => {
  assert.ok(Motion.enter <= 300);
  assert.ok(Motion.stagger <= 50);
  assert.ok(Motion.pressScale > 0.9 && Motion.pressScale < 1);
  assert.ok(Motion.countUp <= 800);
});

/** "rgba(r,g,b,a)" painted over an opaque "#RRGGBB", as "#RRGGBB". */
function over(rgba, hex) {
  const m = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(rgba);
  assert.ok(m, `not rgba(): ${rgba}`);
  const a = Number(m[4]);
  const base = rgb(hex);
  const mixed = [1, 2, 3].map((i, k) => Math.round(Number(m[i]) * a + base[k] * (1 - a)));
  return "#" + mixed.map((v) => v.toString(16).padStart(2, "0")).join("");
}

test("weather strip text is readable on its glass over every sky (components/weather)", () => {
  for (const [name, stops] of Object.entries(Sky.gradients)) {
    for (const stop of stops) {
      const ratio = contrast(Sky.text, over(Sky.glass, stop));
      assert.ok(ratio >= 4.5, `Sky.text on glass over ${name} ${stop}: ${ratio.toFixed(2)}:1, needs 4.5:1`);
    }
  }
});

test("the online / offline dots on the sky stand out from the glass (3:1 for a graphic)", () => {
  for (const stops of Object.values(Sky.gradients)) {
    for (const stop of stops) {
      const glass = over(Sky.glass, stop);
      assert.ok(contrast(Sky.online, glass) >= 3, `Sky.online over ${stop}`);
      assert.ok(contrast(Sky.offline, glass) >= 3, `Sky.offline over ${stop}`);
    }
  }
});

test("Home's Online / Offline pill stays readable when a day cloud drifts behind it", async () => {
  // Small white text on the pill's glass over the lightest cloud and every sky stop.
  const bases = [Sky.cloudDay, Sky.cloudGrey, ...Object.values(Sky.gradients).flat()];
  for (const base of bases) {
    const ratio = contrast(Sky.text, over(Sky.glassStrong, base));
    assert.ok(ratio >= 4.5, `Sky.text on glassStrong over ${base}: ${ratio.toFixed(2)}:1, needs 4.5:1`);
    assert.ok(contrast(Sky.online, over(Sky.glassStrong, base)) >= 3, `Sky.online on glassStrong over ${base}`);
    assert.ok(contrast(Sky.offline, over(Sky.glassStrong, base)) >= 3, `Sky.offline on glassStrong over ${base}`);
  }
  const { readFile } = await import("node:fs/promises");
  const banner = await readFile(new URL("../components/weather/WeatherBanner.tsx", import.meta.url), "utf8");
  const pill = /skyPill:\s*\{([^}]*)\}/.exec(banner);
  assert.ok(pill, "skyPill style not found in WeatherBanner.tsx");
  assert.match(pill[1], /backgroundColor:\s*Sky\.glassStrong/);
});

test("the native lock-screen request card uses Colors.accent, not an old brand colour", async () => {
  const { readFile } = await import("node:fs/promises");
  const kt = await readFile(
    new URL("../modules/device-lock/android/src/main/java/com/nearandnow/devicelock/OrderAlertActivity.kt", import.meta.url),
    "utf8"
  );
  const m = /val accent = Color\.parseColor\("(#[0-9A-Fa-f]{6})"\)/.exec(kt);
  assert.ok(m, "accent colour not found in OrderAlertActivity.kt");
  assert.equal(m[1].toUpperCase(), Colors.accent.toUpperCase());
  // White button text on the saffron pill (large bold text: 3:1).
  assert.ok(contrast("#FFFFFF", Colors.accent) >= 3);
});
