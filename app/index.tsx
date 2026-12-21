import { useEffect, useRef } from "react";
import { View, Text, StyleSheet, Animated, Image } from "react-native";
import { useRouter, type Href } from "expo-router";
import { getSession, takeExpiredOnLoad } from "../session";
import { replayLaunchTap } from "../lib/notificationTaps";
import { Colors, Spacing } from "../constants/theme";
import { DOCUMENTS_PICKER } from "../lib/photoRules";
import { reduceMotionEnabled, useReduceMotion } from "../lib/motionPrefs";

// The rider's own logo tile (cream, rounded), the same art as the launcher
// icon and the native splash, so launch shows one mark on one cream surface.
const LOGO = require("../assets/images/icon.png");

// Long enough for the logo to fade in (500 ms below); the replace may cut the
// subtitle and dots short, which is fine.
const MIN_SPLASH_MS = 600;
// The longest the splash waits on the verification lookup before opening
// Home, whose gate re-checks and shows a retry state if it still fails.
const ROUTE_LOOKUP_LIMIT_MS = 10_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default function EntryScreen() {
  const router = useRouter();
  const fadeAnim = useRef(new Animated.Value(0)).current;
  const scaleAnim = useRef(new Animated.Value(0.8)).current;
  const subtitleFade = useRef(new Animated.Value(0)).current;
  const dotsFade = useRef(new Animated.Value(0)).current;
  const intro = useRef<Animated.CompositeAnimation | null>(null);
  const reduceMotion = useReduceMotion();

  // With "Reduce motion" on, the logo and text are simply there. The setting
  // is read asynchronously and, at a cold launch, usually arrives after this
  // screen's first commit, so react to it turning on: stop the intro and show
  // everything at full size.
  useEffect(() => {
    if (!reduceMotion) return;
    intro.current?.stop();
    fadeAnim.setValue(1);
    scaleAnim.setValue(1);
    subtitleFade.setValue(1);
    dotsFade.setValue(1);
  }, [reduceMotion, fadeAnim, scaleAnim, subtitleFade, dotsFade]);

  useEffect(() => {
    const anim = reduceMotionEnabled()
      ? null
      : Animated.sequence([
          Animated.parallel([
            Animated.timing(fadeAnim, { toValue: 1, duration: 500, useNativeDriver: true }),
            Animated.spring(scaleAnim, { toValue: 1, tension: 50, friction: 7, useNativeDriver: true }),
          ]),
          Animated.timing(subtitleFade, { toValue: 1, duration: 300, useNativeDriver: true }),
          Animated.timing(dotsFade, { toValue: 1, duration: 200, useNativeDriver: true }),
        ]);
    intro.current = anim;
    anim?.start();

    // The session and route lookup start at once and overlap the logo fade.
    // There used to be a fixed 1.4 s wait before even reading the session, on
    // every start (an order push included), then the network lookups on top.
    let cancelled = false;
    const minSplash = delay(MIN_SPLASH_MS);
    (async () => {
      let target: Href;
      let signedIn = false;
      try {
        const session = await getSession();
        if (session?.token && session?.needsSignupCompletion) {
          target = {
            pathname: "/signup",
            params: {
              phone: session.user?.phone || "",
              signupTicket: session.signupTicket || "",
            },
          };
        } else if (session?.token && session?.user?.id) {
          const { resolveAuthenticatedRoute } = await import("../lib/riderVerification");
          // Bounded: on a stalled link Home's gate shows "Couldn't verify, Try
          // again" (it never redirects on a failed check) instead of the rider
          // watching the splash dots for a minute.
          const route = await Promise.race([
            resolveAuthenticatedRoute(session.token, { forceDetailsLanding: true }),
            delay(ROUTE_LOOKUP_LIMIT_MS).then(() => "/(tabs)/home" as const),
          ]);
          // Android closed the app while the camera was open on Documents
          // (lib/pickRecovery.ts): reopen Documents, which collects the photo,
          // instead of Details. Only during onboarding: over the tabs the
          // marker waits until the rider opens Documents from Profile.
          const { hasFreshPickMarker } = await import("../lib/pickRecovery");
          target = route !== "/(tabs)/home" && (await hasFreshPickMarker(DOCUMENTS_PICKER)) ? "/documents" : route;
          signedIn = true;
        } else {
          // Say why when the saved login was dropped for its age (30 days).
          target = takeExpiredOnLoad() ? { pathname: "/phone", params: { signedOut: "expired" } } : "/phone";
        }
      } catch {
        target = "/phone";
      }
      await minSplash;
      if (cancelled) return;
      router.replace(target);
      // After the replace, so a push tap that launched the app opens its
      // screen on top of this one instead of being replaced by it.
      if (signedIn) replayLaunchTap();
    })();

    return () => {
      cancelled = true;
      anim?.stop();
    };
  }, [router, fadeAnim, scaleAnim, subtitleFade, dotsFade]);

  return (
    <View style={styles.container}>
      <Animated.View style={[styles.logoWrap, { opacity: fadeAnim, transform: [{ scale: scaleAnim }] }]}>
        <Image
          source={LOGO}
          style={styles.logo}
          accessibilityRole="image"
          accessibilityLabel="Near & Now"
        />
        <Text style={styles.brand}>NEAR & NOW</Text>
        <Animated.View style={{ opacity: subtitleFade }}>
          <Text style={styles.sub}>DELIVERY PARTNER</Text>
        </Animated.View>
      </Animated.View>
      <Animated.View style={[styles.loadingDots, { opacity: dotsFade }]}>
        <View style={styles.dot} />
        <View style={[styles.dot, styles.dotMid]} />
        <View style={styles.dot} />
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.bg,
    alignItems: "center",
    justifyContent: "center",
  },
  logoWrap: {
    alignItems: "center",
  },
  // No shadow: the tile's cream is the screen's cream, so it sits flush.
  logo: {
    width: 112,
    height: 112,
    marginBottom: Spacing.md,
  },
  brand: {
    color: Colors.text,
    fontSize: 28,
    fontWeight: "800",
    letterSpacing: 5,
  },
  sub: {
    color: Colors.textMuted,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 6,
    marginTop: 6,
  },
  loadingDots: {
    flexDirection: "row",
    gap: 8,
    marginTop: Spacing.xxl,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: Colors.accent,
    opacity: 0.3,
  },
  dotMid: {
    opacity: 0.6,
  },
});
