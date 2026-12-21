/**
 * After a crash (lib/crashReport), sends a report automatically on the next
 * start, without asking (the same decision as the shopkeeper app): to Sentry
 * with the activity log (lib/problemReport). The rider only sees a short
 * banner that goes away by itself; an Alert would block a rider mid-delivery.
 * At most MAX_AUTO_REPORTS_PER_DAY a day per phone.
 *
 * Mounted once in app/_layout.tsx, inside the error boundary.
 */
import { useEffect, useRef, useState } from "react";
import { Animated, StyleSheet, Text, TouchableOpacity } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { BorderRadius, Colors, Spacing } from "../constants/theme";
import { checkLastRunCrash, claimAutoReportSlot, crashNote, type CrashKind } from "../lib/crashReport";
import { sendProblemReport } from "../lib/problemReport";

/** Let start-up requests (session, offers, profile) go first; the report is not urgent. */
const START_DELAY_MS = 4_000;
const BANNER_MS = 6_000;

/**
 * Once per JS run. The error screen's Retry mounts this again, and the crash
 * check keeps its answer for the run, so without this the same crash would be
 * reported twice.
 */
let crashHandled = false;

function bannerText(kind: CrashKind, ref: string): string {
  const what = kind === "error-screen" ? "The app showed an error last time." : "The app closed unexpectedly last time.";
  return `${what} We've sent a report (#${ref}) to Near & Now.`;
}

export default function CrashAutoReporter() {
  const { top } = useSafeAreaInsets();
  const [message, setMessage] = useState<string | null>(null);
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    let cancelled = false;
    // Read the last run's marker now, before an error screen in this run can
    // write its own; only the sending waits.
    const lastCrash = crashHandled ? null : checkLastRunCrash().catch(() => null);
    const timer = setTimeout(() => {
      void (async () => {
        if (!lastCrash || crashHandled || cancelled) return;
        crashHandled = true;
        const info = await lastCrash;
        if (!info || !(await claimAutoReportSlot())) return;
        const res = await sendProblemReport(crashNote(info), Date.now(), { auto: true });
        if (!cancelled && res.kind === "sent") setMessage(bannerText(info.kind, res.ref));
      })();
    }, START_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!message) return;
    Animated.timing(opacity, { toValue: 1, duration: 200, useNativeDriver: true }).start();
    const hide = setTimeout(() => setMessage(null), BANNER_MS);
    return () => clearTimeout(hide);
  }, [message, opacity]);

  if (!message) return null;

  return (
    <Animated.View style={[styles.wrap, { top: top + Spacing.sm, opacity }]} pointerEvents="box-none">
      <TouchableOpacity
        style={styles.banner}
        onPress={() => setMessage(null)}
        activeOpacity={0.9}
        accessibilityRole="alert"
        accessibilityLabel={message}
        accessibilityHint="Tap to dismiss"
      >
        <MaterialCommunityIcons name="check-circle-outline" size={18} color={Colors.accentText} />
        <Text style={styles.text}>{message}</Text>
      </TouchableOpacity>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: "absolute", left: Spacing.md, right: Spacing.md, zIndex: 1000, alignItems: "center" },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    maxWidth: 560,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.text,
  },
  text: { flex: 1, color: Colors.accentText, fontSize: 13, lineHeight: 18, fontWeight: "600" },
});
