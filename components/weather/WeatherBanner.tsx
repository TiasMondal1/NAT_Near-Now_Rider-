/**
 * The weather welcome banner (Home) and the weather bar (Orders, Earnings,
 * Profile). Ported from the shopkeeper's components/weather/WeatherBanner.tsx
 * (5ec4beb), with the rider's tips, icons and Home buttons.
 *
 * - `WeatherBanner`: an animated sky with the date, the greeting, the rider's
 *   name, the bell and the online pill. As Home scrolls it slides up until
 *   only its bottom strip (temperature, sky, one useful line such as a rain
 *   warning) is left under the status bar.
 * - `WeatherBar`: that strip alone, fixed above a tab's content.
 *
 * Tapping the strip opens the forecast sheet. Both draw under the status bar,
 * so their screen's SafeAreaView leaves out the top edge.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useIsFocused } from "@react-navigation/native";
import { usePathname } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Colors, Motion, Sky, Spacing } from "../../constants/theme";
import { reduceMotionEnabled } from "../../lib/motionPrefs";
import {
  dateLabel,
  greetingFor,
  kindIcon,
  kindLabel,
  skyPhase,
  useWeather,
  weatherTip,
  type SkyPhase,
  type Weather,
  type WeatherKind,
  type WeatherPoint,
} from "../../lib/weather";
import { WeatherSky } from "./WeatherSky";
import { WeatherSheet } from "./WeatherSheet";

/** Heights of the banner's three rows, below the status bar. The greeting row
 * is shorter than the shopkeeper's (84): offers must stay high on Home. */
const ACTIONS_ROW = 52;
const GREETING_ROW = 72;
export const WEATHER_STRIP_HEIGHT = 56;

/** Paths of the tab roots: only there is the sky at the top of the screen. */
const TAB_PATHS = ["/home", "/orders", "/earnings", "/profile"];

export type WeatherBannerMetrics = {
  /** Full height, status bar included. */
  height: number;
  /** Height left once Home has scrolled: status bar + strip. */
  collapsedHeight: number;
  /** How far the banner slides up. */
  collapse: number;
};

export function useWeatherBannerMetrics(): WeatherBannerMetrics {
  const insets = useSafeAreaInsets();
  return useMemo(() => {
    const collapse = ACTIONS_ROW + GREETING_ROW;
    const collapsedHeight = insets.top + WEATHER_STRIP_HEIGHT;
    return { height: collapsedHeight + collapse, collapsedHeight, collapse };
  }, [insets.top]);
}

/** Side padding: a little less on 360 dp phones so the name keeps its room. */
function useGutter(): { width: number; gutter: number } {
  const { width } = useWindowDimensions();
  return { width, gutter: width < 380 ? Spacing.md : Spacing.lg };
}

/** The time, re-read every minute while the screen is in front (the greeting used to never change). */
function useMinute(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

type Scene = { kind: WeatherKind; phase: SkyPhase; isDay: boolean };

function sceneFor(weather: Weather | null, now: number): Scene {
  const phase = skyPhase(now, weather?.sunrise, weather?.sunset);
  return { kind: weather?.kind ?? "clear", phase, isDay: weather ? weather.isDay : phase !== "night" };
}

/**
 * White status-bar clock and icons while a sky is at the top of the screen.
 * Rendered only while this tab is in front: a pushed screen (cream) gets the
 * app's dark status bar back (app/_layout.tsx) when this unmounts.
 */
function SkyStatusBar() {
  const focused = useIsFocused();
  const pathname = usePathname();
  if (!focused || !TAB_PATHS.includes(pathname)) return null;
  return <StatusBar style="light" />;
}

type StripProps = { weather: Weather | null; scene: Scene; now: number; gutter: number; onPress: () => void };

/** Icon, temperature and sky, one useful line, and a chevron. On dark glass so small text stays readable on any sky. */
function WeatherStrip({ weather, scene, now, gutter, onPress }: StripProps) {
  const title = weather ? `${Math.round(weather.tempC)}° · ${kindLabel(weather.kind, weather.isDay)}` : dateLabel(now);
  const line = weather ? weatherTip(weather, now) : "Weather not available yet";
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={weather ? `Weather: ${Math.round(weather.tempC)} degrees, ${kindLabel(weather.kind, weather.isDay)}. ${line}` : "Weather not loaded"}
      accessibilityHint="Opens the forecast"
      style={({ pressed }) => [styles.strip, { paddingHorizontal: gutter }, pressed && styles.stripPressed]}
    >
      <MaterialCommunityIcons name={kindIcon(scene.kind, scene.isDay)} size={26} color={scene.kind === "clear" && scene.isDay ? Sky.sun : Sky.text} />
      <View style={styles.stripText}>
        <Text style={styles.stripTitle} numberOfLines={1}>
          {title}
        </Text>
        <Text style={styles.stripLine} numberOfLines={1}>
          {line}
        </Text>
      </View>
      <MaterialCommunityIcons name="chevron-down" size={20} color={Sky.textSoft} />
    </Pressable>
  );
}

export type WeatherBannerProps = {
  /** Home's live GPS fix; null uses the shared place (lib/weather). */
  point: WeatherPoint | null;
  /** The rider's first name. */
  name: string;
  /** Home's scroll position (an Animated.Value fed by the scroll view's onScroll). */
  scrollY: Animated.Value;
  /** Shown top right on the sky (the bell and the online pill). */
  actions?: ReactNode;
  /** False while Home is not the tab in front: the sky stops moving and the weather stops refreshing. */
  active?: boolean;
};

export function WeatherBanner({ point, name, scrollY, actions, active = true }: WeatherBannerProps) {
  const insets = useSafeAreaInsets();
  const { width, gutter } = useGutter();
  const { height, collapse } = useWeatherBannerMetrics();
  const weather = useWeather(point, active);
  const now = useMinute(active);
  const scene = sceneFor(weather, now);
  const [sheet, setSheet] = useState(false);

  // The greeting rises and fades in once, on first mount.
  const skip = useRef(reduceMotionEnabled()).current;
  const enter = useRef(new Animated.Value(skip ? 1 : 0)).current;

  // Built once per size, not per render: Home re-renders on every GPS fix and
  // poll, and fresh interpolations would re-attach the native animated nodes.
  const motion = useMemo(
    () => ({
      // Slides up with the scroll, then stops: the strip stays under the status bar.
      translateY: scrollY.interpolate({ inputRange: [0, collapse], outputRange: [0, -collapse], extrapolate: "clamp" }),
      upperOpacity: scrollY.interpolate({ inputRange: [0, collapse * 0.55], outputRange: [1, 0], extrapolate: "clamp" }),
      // Pulling down (pull to refresh, iOS bounce) stretches the sky instead of showing a gap.
      stretch: scrollY.interpolate({ inputRange: [-120, 0], outputRange: [1.5, 1], extrapolateRight: "clamp" }),
      rise: enter.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }),
    }),
    [scrollY, collapse, enter]
  );
  const { translateY, upperOpacity, stretch } = motion;
  useEffect(() => {
    if (skip) return;
    const anim = Animated.timing(enter, { toValue: 1, duration: Motion.bannerIn, easing: Easing.out(Easing.cubic), useNativeDriver: true });
    anim.start();
    return () => anim.stop();
  }, [enter, skip]);

  return (
    <>
      <SkyStatusBar />
      <Animated.View style={[styles.banner, { height, transform: [{ translateY }] }]}>
        <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scale: stretch }] }]}>
          <WeatherSky kind={scene.kind} phase={scene.phase} width={width} height={height} horizon={WEATHER_STRIP_HEIGHT} active={active} />
        </Animated.View>

        {/* Upper rows fade as they slide under the status bar; box-none keeps the bell tappable. */}
        <Animated.View pointerEvents="box-none" style={[styles.upper, { paddingTop: insets.top, opacity: upperOpacity }]}>
          <View style={[styles.actionsRow, { paddingHorizontal: gutter }]}>
            <Text style={styles.date} numberOfLines={1}>
              {dateLabel(now)}
            </Text>
            <View style={styles.actions}>{actions}</View>
          </View>
          <Animated.View
            style={[
              styles.greetingRow,
              { paddingHorizontal: gutter },
              { opacity: enter, transform: [{ translateY: motion.rise }] },
            ]}
          >
            <Text style={styles.greeting} numberOfLines={1}>
              {greetingFor(new Date(now).getHours())},
            </Text>
            <Text style={styles.name} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75} accessibilityRole="header">
              {name}
            </Text>
          </Animated.View>
        </Animated.View>

        <WeatherStrip weather={weather} scene={scene} now={now} gutter={gutter} onPress={() => setSheet(true)} />
      </Animated.View>
      <WeatherSheet visible={sheet} onClose={() => setSheet(false)} weather={weather} now={now} />
    </>
  );
}

export type WeatherBarProps = {
  /** False while this tab is not in front: the sky stops and the weather is not refreshed from here. */
  active?: boolean;
};

/** The weather strip alone, fixed at the top of a tab. First child of a SafeAreaView without the top edge. */
export function WeatherBar({ active = true }: WeatherBarProps) {
  const insets = useSafeAreaInsets();
  const { width, gutter } = useGutter();
  const height = insets.top + WEATHER_STRIP_HEIGHT;
  const weather = useWeather(null, active);
  const now = useMinute(active);
  const scene = sceneFor(weather, now);
  const [sheet, setSheet] = useState(false);
  return (
    <View style={[styles.bar, { height }]}>
      <SkyStatusBar />
      <WeatherSky kind={scene.kind} phase={scene.phase} width={width} height={height} compact active={active} />
      <WeatherStrip weather={weather} scene={scene} now={now} gutter={gutter} onPress={() => setSheet(true)} />
      <WeatherSheet visible={sheet} onClose={() => setSheet(false)} weather={weather} now={now} />
    </View>
  );
}

/** A round 44 dp button on the sky (Home's bell). */
export function SkyButton({ onPress, accessibilityLabel, children }: { onPress: () => void; accessibilityLabel: string; children: ReactNode }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={4}
      style={({ pressed }) => [styles.skyButton, pressed && styles.skyButtonPressed]}
    >
      {children}
    </Pressable>
  );
}

/** A small pill on the sky (Home's Online / Offline status). */
export function SkyPill({ children, accessibilityLabel }: { children: ReactNode; accessibilityLabel?: string }) {
  return (
    <View style={styles.skyPill} accessible accessibilityLabel={accessibilityLabel}>
      {children}
    </View>
  );
}

const textShadow = { textShadowColor: Sky.textShadow, textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 3 } as const;

const styles = StyleSheet.create({
  banner: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    zIndex: 2,
    overflow: "hidden",
    justifyContent: "flex-end",
    backgroundColor: Colors.bg,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 8,
    elevation: 4,
  },
  bar: { justifyContent: "flex-end", overflow: "hidden", zIndex: 2 },
  upper: { position: "absolute", left: 0, right: 0, top: 0 },
  actionsRow: { height: ACTIONS_ROW, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: Spacing.sm },
  date: { fontSize: 12, fontWeight: "700", letterSpacing: 0.8, textTransform: "uppercase", color: Sky.textSoft, flex: 1, ...textShadow },
  actions: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  // The right side of the sky belongs to the sun, the moon and the clouds.
  greetingRow: { height: GREETING_ROW, justifyContent: "center", width: "66%" },
  greeting: { fontSize: 15, lineHeight: 20, fontWeight: "500", color: Sky.textSoft, ...textShadow },
  name: { fontSize: 28, lineHeight: 34, fontWeight: "800", color: Sky.text, ...textShadow },
  strip: {
    height: WEATHER_STRIP_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: Sky.glass,
  },
  stripPressed: { opacity: 0.85 },
  stripText: { flex: 1 },
  stripTitle: { fontSize: 14, lineHeight: 19, fontWeight: "700", color: Sky.text },
  stripLine: { fontSize: 12, lineHeight: 16, color: Sky.textSoft },
  skyButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Sky.glassButton,
    borderWidth: 1,
    borderColor: Sky.glassBorder,
  },
  skyButtonPressed: { opacity: 0.7 },
  skyPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: 16,
    // Darker than the strip's glass: the small cloud drifts behind this pill.
    backgroundColor: Sky.glassStrong,
    borderWidth: 1,
    borderColor: Sky.glassBorder,
  },
});

export default WeatherBanner;
