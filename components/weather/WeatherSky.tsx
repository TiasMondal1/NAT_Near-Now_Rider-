/**
 * The animated sky behind the weather banner (Home) and the weather bar (other
 * tabs). Plain Views only: a banded gradient, a sun or moon, stars, clouds,
 * rain, snow, fog and lightning. No image, SVG or gradient library.
 *
 * Everything that moves runs on the native thread (opacity and transform), in
 * a handful of shared loops, and only while `active` (the screen is in front).
 * With "Reduce motion" on the sky is drawn still. Ported from the shopkeeper
 * app (5ec4beb); the gradient rules live in lib/weatherRules so they are
 * checked in plain Node.
 */
import { memo, useEffect, useMemo, useRef } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import { Sky as sky } from "../../constants/theme";
import { useReduceMotion } from "../../lib/motionPrefs";
import { isWet, mixHex, skyGradient, type SkyPhase, type WeatherKind } from "../../lib/weatherRules";

export type WeatherSkyProps = {
  kind: WeatherKind;
  phase: SkyPhase;
  width: number;
  height: number;
  /** The bar on the other tabs: no sun or moon, fewer and smaller clouds. */
  compact?: boolean;
  /** Height at the bottom covered by the weather strip: the sun and moon stay above it. */
  horizon?: number;
  /** False stops every loop (the screen is not in front). */
  active?: boolean;
};

const BANDS = 32;
const GREY: readonly WeatherKind[] = ["cloudy", "fog", "drizzle", "rain", "snow"];

/** Same numbers every render: positions must not jump when the sky re-renders. */
function scatter(count: number, seed: number): { x: number; y: number; s: number }[] {
  let v = seed;
  const next = () => {
    v = (v * 9301 + 49297) % 233280;
    return v / 233280;
  };
  return Array.from({ length: count }, () => ({ x: next(), y: next(), s: next() }));
}

/** A value that runs 0 to 1 over `duration`, again and again, while `on`. */
function useLoop(on: boolean, duration: number, pingPong = false): Animated.Value {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!on) return;
    value.setValue(0);
    const forward = Animated.timing(value, {
      toValue: 1,
      duration,
      easing: pingPong ? Easing.inOut(Easing.sin) : Easing.linear,
      useNativeDriver: true,
    });
    const anim = pingPong
      ? Animated.loop(
          Animated.sequence([
            forward,
            Animated.timing(value, { toValue: 0, duration, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
          ])
        )
      : Animated.loop(forward);
    anim.start();
    return () => anim.stop();
  }, [on, duration, pingPong, value]);
  return value;
}

function Cloud({ width, color, left, top, drift, range }: { width: number; color: string; left: number; top: number; drift: Animated.Value; range: number }) {
  const h = width * 0.34;
  const a = width * 0.4;
  const b = width * 0.54;
  return (
    <Animated.View
      style={{
        position: "absolute",
        left,
        top,
        width,
        height: b * 0.62 + h,
        transform: [{ translateX: drift.interpolate({ inputRange: [0, 1], outputRange: [-range, range] }) }],
      }}
    >
      <View style={{ position: "absolute", left: width * 0.14, bottom: h * 0.45, width: a, height: a, borderRadius: a / 2, backgroundColor: color }} />
      <View style={{ position: "absolute", left: width * 0.38, bottom: h * 0.4, width: b, height: b, borderRadius: b / 2, backgroundColor: color }} />
      <View style={{ position: "absolute", left: 0, bottom: 0, width, height: h, borderRadius: h / 2, backgroundColor: color }} />
    </Animated.View>
  );
}

/**
 * Falling drops or flakes. The pattern is drawn twice, one copy above the
 * other, and the pair slides down by exactly one copy: the loop has no seam.
 */
function Falling({ width, height, count, seed, progress, snow }: { width: number; height: number; count: number; seed: number; progress: Animated.Value; snow: boolean }) {
  const drops = useMemo(() => scatter(count, seed), [count, seed]);
  const tile = (offset: number) =>
    drops.map((d, i) =>
      snow ? (
        <View
          key={`${offset}-${i}`}
          style={{
            position: "absolute",
            left: d.x * width,
            top: offset + d.y * height,
            width: 3 + d.s * 2,
            height: 3 + d.s * 2,
            borderRadius: 3,
            backgroundColor: sky.snow,
          }}
        />
      ) : (
        <View
          key={`${offset}-${i}`}
          style={{
            position: "absolute",
            left: d.x * width,
            top: offset + d.y * height,
            width: 1.5,
            height: 10 + d.s * 8,
            borderRadius: 1,
            backgroundColor: sky.rain,
            transform: [{ rotate: "14deg" }],
          }}
        />
      )
    );
  return (
    <Animated.View
      style={{
        position: "absolute",
        left: 0,
        top: -height,
        width,
        height: height * 2,
        transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [0, height] }) }],
      }}
    >
      {tile(0)}
      {tile(height)}
    </Animated.View>
  );
}

function Lightning({ on }: { on: boolean }) {
  const flash = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!on) return;
    const to = (toValue: number, duration: number) => Animated.timing(flash, { toValue, duration, useNativeDriver: true });
    const anim = Animated.loop(
      Animated.sequence([Animated.delay(3200), to(0.5, 60), to(0, 120), to(0.3, 60), to(0, 320), Animated.delay(1800)])
    );
    anim.start();
    return () => {
      anim.stop();
      flash.setValue(0);
    };
  }, [on, flash]);
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: sky.flash, opacity: flash }]} />;
}

export const WeatherSky = memo(function WeatherSky({ kind, phase, width, height, compact = false, horizon = 0, active = true }: WeatherSkyProps) {
  const reduce = useReduceMotion();
  const moving = active && !reduce;
  const [top, bottom] = skyGradient(kind, phase);
  const night = phase === "night";
  const wet = isWet(kind);
  const snow = kind === "snow";

  const bands = useMemo(() => Array.from({ length: BANDS }, (_, i) => mixHex(top, bottom, i / (BANDS - 1))), [top, bottom]);

  const driftSlow = useLoop(moving, 9000, true);
  const driftFast = useLoop(moving, 6500, true);
  const glow = useLoop(moving && !compact, 2600, true);
  const twinkle = useLoop(moving && night, 1800, true);
  const fallNear = useLoop(moving && (wet || snow), snow ? 5200 : 780);
  const fallFar = useLoop(moving && (wet || snow), snow ? 7400 : 1050);

  const cloudColor = night ? sky.cloudNight : kind === "storm" ? sky.cloudDark : GREY.includes(kind) ? sky.cloudGrey : sky.cloudDay;
  const cloudy = kind !== "clear";
  const heavy = kind === "cloudy" || wet || snow;
  const stars = useMemo(() => scatter(compact ? 8 : 16, 7), [compact]);

  // The sun / moon sits right of the greeting, below the banner's buttons.
  const orb = Math.min(52, height * 0.26);
  const open = height - horizon;
  const showOrb = !compact && (kind === "clear" || kind === "partly") && phase !== "dusk" && phase !== "dawn";
  const lowSun = !compact && (kind === "clear" || kind === "partly") && (phase === "dusk" || phase === "dawn");

  return (
    <View pointerEvents="none" style={[styles.root, { width, height, backgroundColor: bottom }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {bands.map((c, i) => (
        <View key={i} style={[styles.band, { backgroundColor: c }]} />
      ))}

      {night && !heavy ? (
        <>
          {stars.map((s, i) => (
            <Animated.View
              key={i}
              style={{
                position: "absolute",
                left: s.x * width,
                top: s.y * height * (compact ? 0.9 : 0.6),
                width: 1.5 + s.s * 1.5,
                height: 1.5 + s.s * 1.5,
                borderRadius: 2,
                backgroundColor: sky.star,
                opacity: twinkle.interpolate({ inputRange: [0, 1], outputRange: i % 2 === 0 ? [0.35, 0.95] : [0.9, 0.4] }),
              }}
            />
          ))}
        </>
      ) : null}

      {showOrb ? (
        <Animated.View
          style={{
            position: "absolute",
            right: width * 0.1,
            // Its halo (twice the orb) just clears the strip.
            top: open - orb * 1.6,
            width: orb,
            height: orb,
            alignItems: "center",
            justifyContent: "center",
            transform: [{ scale: glow.interpolate({ inputRange: [0, 1], outputRange: [1, 1.06] }) }],
          }}
        >
          <View style={{ position: "absolute", width: orb * 2, height: orb * 2, borderRadius: orb, backgroundColor: night ? sky.moonHalo : sky.sunHalo }} />
          <View style={{ position: "absolute", width: orb * 1.45, height: orb * 1.45, borderRadius: orb, backgroundColor: night ? sky.moonHalo : sky.sunHalo }} />
          <View style={{ width: orb, height: orb, borderRadius: orb / 2, backgroundColor: night ? sky.moon : sky.sun }} />
        </Animated.View>
      ) : null}

      {/* Sunrise / sunset: the sun half below the banner's bottom edge. */}
      {lowSun ? (
        <View style={{ position: "absolute", right: width * 0.14, bottom: horizon - orb * 0.7, alignItems: "center", justifyContent: "center", width: orb * 1.4, height: orb * 1.4 }}>
          <View style={{ position: "absolute", width: orb * 2.8, height: orb * 2.8, borderRadius: orb * 1.4, backgroundColor: sky.sunHalo }} />
          <View style={{ width: orb * 1.4, height: orb * 1.4, borderRadius: orb * 0.7, backgroundColor: sky.sun }} />
        </View>
      ) : null}

      {cloudy && kind !== "fog" ? (
        <>
          <Cloud width={compact ? 54 : 96} color={cloudColor} left={width * 0.6} top={height * (compact ? 0.08 : 0.3)} drift={driftSlow} range={12} />
          {heavy || !compact ? (
            <Cloud width={compact ? 40 : 60} color={cloudColor} left={width * (compact ? 0.4 : 0.66)} top={height * (compact ? 0.3 : 0.06)} drift={driftFast} range={8} />
          ) : null}
          {heavy ? <Cloud width={compact ? 46 : 80} color={cloudColor} left={width * 0.8} top={height * (compact ? 0.36 : 0.52)} drift={driftFast} range={12} /> : null}
        </>
      ) : null}

      {kind === "fog" ? (
        <>
          {[0.22, 0.48, 0.74].map((y, i) => (
            <Animated.View
              key={y}
              style={{
                position: "absolute",
                left: -width * 0.1,
                top: height * y,
                width: width * 1.2,
                height: Math.max(8, height * 0.1),
                borderRadius: height,
                backgroundColor: sky.fog,
                transform: [{ translateX: (i % 2 === 0 ? driftSlow : driftFast).interpolate({ inputRange: [0, 1], outputRange: [-18, 18] }) }],
              }}
            />
          ))}
        </>
      ) : null}

      {wet || snow ? (
        <>
          <Falling width={width} height={height} count={compact ? 7 : 12} seed={11} progress={fallFar} snow={snow} />
          <Falling width={width} height={height} count={compact ? 6 : kind === "drizzle" ? 6 : 14} seed={29} progress={fallNear} snow={snow} />
        </>
      ) : null}

      {kind === "storm" ? <Lightning on={moving} /> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { position: "absolute", left: 0, top: 0, overflow: "hidden" },
  band: { flex: 1 },
});

export default WeatherSky;
