// The Near & Now brand, taken from the rider's own logo (assets/images/icon.png:
// a saffron "doorway n" with a location pin on a cream tile), with cocoa ink
// and the logo's leaf green. Same values as the shopkeeper app's lib/theme.ts;
// the keys keep the rider's existing names so every screen picks them up.
//
// Two rules keep the two brand hues apart:
//   - SAFFRON (`accent*`) = brand, buttons, selection, navigation, links.
//   - LEAF GREEN (`success*` / `online`) = positive meaning only: online,
//     delivered, done, verified, paid. A tick or an "Online" banner is never
//     saffron; a button is never green.
// Contrast (WCAG, checked by scripts/check-theme.mjs): `accent` carries white
// at 3.5:1, so it is for button faces with bold labels, glyphs and fills.
// Brand-coloured TEXT on white or cream uses `accentInk` (5.8:1 on white).
// Small status text uses the matching `*Text` token, never the fill colour.
// Shadows are never tinted: shadowColor is always "#000".
export const Colors = {
  /** Screen background: cream (the logo tile's own cream, also the splash). */
  bg: "#FBF6EE",
  /** Segmented track, pressed row, soft panels: sand. */
  surface: "#F6EFE3",
  /** Sand fill one step darker (chips, inactive icon circles). */
  surfaceLight: "#EEE6DA",
  /** 1px borders: warm sand-grey. */
  border: "#E3D8C8",
  /** The darker border (switch track, dashed upload outline). */
  borderLight: "#CFC1B3",
  /** Cocoa. */
  text: "#3A2418",
  textSecondary: "#6B4A38",
  /** Small text (11-13 px) that must stay readable: 5.1:1 on white, 4.8:1 on cream. */
  textMuted: "#876755",
  /** Icons and decoration only, never body text (inactive tab glyphs). */
  textTertiary: "#A48B7B",
  textDisabled: "#CFC1B3",

  /** Saffron: fills, glyphs, active states, primary button faces. */
  accent: "#E85D0F",
  /** Soft saffron tint: selected chip, icon circle, tab pill. */
  accentLight: "#FDEFE4",
  /** Pressed primary. */
  accentDark: "#B0410A",
  /** Text and icons ON an accent (or danger / success) fill. */
  accentText: "#FFFFFF",
  /** Brand-coloured TEXT and links on white / cream / accentLight. */
  accentInk: "#B0410A",
  /** Border of a saffron-tinted surface. */
  accentBorder: "#F8CDB0",

  danger: "#D32121",
  dangerLight: "#FEE9E9",
  dangerBorder: "#FCA5A5",
  /** Error text on dangerLight / white. */
  dangerText: "#B91C1C",
  /** Solid red that carries white text (badges). */
  dangerStrong: "#B91C1C",

  /** The logo's leaf green. */
  success: "#2F8F4A",
  successLight: "#E3F3E6",
  successBorder: "#A5D6B1",
  successText: "#1E6B37",
  online: "#2F8F4A",
  offline: "#D32121",

  /** A yellow-gold, deliberately not amber: amber sits one step from saffron. */
  warning: "#B58400",
  warningLight: "#FFF6C7",
  warningBorder: "#F2D36B",
  /** Warning text and glyphs on warningLight (stale banners). */
  warningText: "#7A5A00",

  /** In progress (picking up, on the way). */
  info: "#3B82F6",
  infoLight: "#DBEAFE",
  infoBorder: "#BFDBFE",
  infoText: "#1D4ED8",

  /** Cards, bars, sheets, inputs, button faces: stays white on the cream. */
  card: "#FFFFFF",
  /** Untinted; kept for styles that pair it with shadowOpacity 1. */
  shadow: "rgba(0, 0, 0, 0.08)",
  /** Modal / sheet scrim: dark cocoa. */
  overlay: "rgba(42, 24, 16, 0.55)",
};

// The weather sky (components/weather): the banner on Home and the weather bar
// on the other tabs paint a real sky. Values verbatim from the shopkeeper's
// lib/theme.ts `sky`. Each gradient runs top to bottom; white text sits on the
// upper half, small text on `glass` (4.5:1 or better over every stop, checked
// by scripts/check-theme.mjs).
export const Sky = {
  gradients: {
    day: ["#2468BD", "#5FA5E0"],
    dayCloudy: ["#4F6A83", "#8497A8"],
    rain: ["#3D5169", "#6E8399"],
    storm: ["#262F45", "#4D5A72"],
    fog: ["#6B7A87", "#98A6B1"],
    dawn: ["#3A4A99", "#E8935F"],
    dusk: ["#3F2D78", "#E2764F"],
    night: ["#070F2B", "#1F3565"],
    nightCloudy: ["#0D1424", "#2A364D"],
  },
  /** Text and glyphs on the sky. */
  text: "#FFFFFF",
  textSoft: "rgba(255,255,255,0.86)",
  /** Soft shadow under text that sits straight on the sky. */
  textShadow: "rgba(0,0,0,0.28)",
  /** Dark strip under small text. */
  glass: "rgba(8,16,32,0.42)",
  /** Darker glass for small text that a drifting cloud can pass behind (Home's Online / Offline pill). */
  glassStrong: "rgba(8,16,32,0.6)",
  /** Round buttons and the online pill on the sky. */
  glassButton: "rgba(255,255,255,0.20)",
  glassBorder: "rgba(255,255,255,0.36)",
  /** The online / offline dot on the sky: light tints, so the dot shows on dark glass. */
  online: "#6EE7A0",
  offline: "#FFB4AB",
  sun: "#FFD45E",
  sunHalo: "rgba(255,212,94,0.26)",
  moon: "#F4F1DE",
  moonHalo: "rgba(244,241,222,0.16)",
  star: "#FFFFFF",
  /** Clouds are opaque (overlapping see-through shapes show seams). */
  cloudDay: "#E6F0FA",
  cloudGrey: "#AEBBC8",
  cloudDark: "#5B687D",
  cloudNight: "#34435F",
  rain: "rgba(255,255,255,0.55)",
  snow: "rgba(255,255,255,0.9)",
  fog: "rgba(255,255,255,0.20)",
  flash: "#FFFFFF",
} as const;

export const Spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
};

export const BorderRadius = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  round: 9999,
};

// Caps content width on tablets/large screens so single-column layouts
// don't stretch edge-to-edge; phones (width below this) are unaffected.
export const MAX_CONTENT_WIDTH = 640;

// Shared motion timings (components/ui). Every one is skipped when the
// phone's "Reduce motion" setting is on (lib/motionPrefs.ts).
export const Motion = {
  /** Content entering a screen (FadeInView): fade + rise. */
  enter: 260,
  /** How far entering content rises, in points. */
  enterRise: 10,
  /** Delay between consecutive rows or sections entering. */
  stagger: 40,
  /** Scale of a control under the finger (usePressScale). */
  pressScale: 0.97,
  /** A number counting up to its value (AnimatedNumber). */
  countUp: 600,
  /** Home's greeting rising into the weather banner, once per mount. */
  bannerIn: 420,
  /** Bottom sheet sliding in / out (components/ui/BottomSheet). */
  sheetIn: 260,
  sheetOut: 200,
};

// Tab-screen title size, shared by components/ScreenHeader.tsx so the title
// does not jump in size or position when the rider switches tabs.
export const Typography = {
  /** Tab-screen titles (ScreenHeader). */
  title: { fontSize: 24, lineHeight: 30, fontWeight: "800" as const },
  /** Stack-screen titles beside a back button. */
  heading: { fontSize: 18, lineHeight: 24, fontWeight: "700" as const },
};
