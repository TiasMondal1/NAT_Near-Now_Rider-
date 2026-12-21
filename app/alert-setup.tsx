/**
 * Order alert setup: a checklist of every phone setting delivery-request
 * alerts need, with live status where Android allows it and a link to the
 * exact system page for each (lib/alertSetup.ts). Reached from Home's
 * "Set up order alerts" card and from Notification Preferences. Ported from
 * the shopkeeper app's app/alert-setup.tsx in the rider's styling.
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../constants/theme";
import { ScreenHeader } from "../components/ScreenHeader";
import { confirmRequirement, openRequirement, useAlertSetup, type Requirement } from "../lib/alertSetup";
import { LOCK_SCREEN_ALERTS_AVAILABLE } from "../lib/offerRingAlert";
import { goBackOr, useHardwareBackTo } from "../lib/navigation";

export default function AlertSetupScreen() {
  // Opened from Home or Notification Preferences; with no history (a deep
  // link) back goes to Home instead of leaving the app.
  useHardwareBackTo("/(tabs)/home");
  const { requirements, refresh, complete, missingCount } = useAlertSetup();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const open = useCallback(
    async (r: Requirement) => {
      if (busyKey) return;
      setBusyKey(r.key);
      try {
        await openRequirement(r.key);
      } finally {
        setBusyKey(null);
        // The permission dialog never leaves the app, so no app state change re-checks it.
        void refresh();
      }
    },
    [busyKey, refresh]
  );

  const toggleConfirm = useCallback(
    async (r: Requirement) => {
      await confirmRequirement(r.key, r.state !== "ok");
      void refresh();
    },
    [refresh]
  );

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Order alert setup" onBack={() => goBackOr("/(tabs)/home")} />

      {requirements == null ? (
        <View style={styles.center}>
          <ActivityIndicator color={Colors.accent} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.body}>
          <View style={[styles.notice, complete ? styles.noticeOk : styles.noticeWarn]}>
            <MaterialCommunityIcons
              name={complete ? "check-circle-outline" : "alert-circle-outline"}
              size={22}
              color={complete ? Colors.success : Colors.warningText}
            />
            <View style={{ flex: 1 }}>
              <Text style={styles.noticeTitle}>
                {complete ? "All set" : `${missingCount} setting${missingCount === 1 ? "" : "s"} to fix`}
              </Text>
              <Text style={styles.noticeText}>
                {complete
                  ? LOCK_SCREEN_ALERTS_AVAILABLE
                    ? "Delivery requests ring while you are online, even with the phone locked, as long as the app is running in the background. If you swipe it away or restart the phone, you get a normal notification until you open the app again."
                    : "You will get a notification for each delivery request."
                  : "Each item opens the exact phone setting. Come back here and it checks again."}
              </Text>
            </View>
          </View>

          {requirements.map((r) => (
            <View key={r.key} style={styles.card}>
              <View style={styles.rowHeader}>
                <View
                  style={[
                    styles.statusDot,
                    { backgroundColor: r.state === "ok" ? Colors.success : r.state === "missing" ? Colors.dangerStrong : Colors.warning },
                  ]}
                >
                  <MaterialCommunityIcons
                    name={r.state === "ok" ? "check" : r.state === "missing" ? "close" : "help"}
                    size={14}
                    color={Colors.accentText}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.cardTitle}>{r.title}</Text>
                  <Text style={styles.cardStatus}>
                    {r.state === "ok" ? "Done" : r.state === "missing" ? "Needs your action" : "Please confirm"}
                  </Text>
                </View>
              </View>
              <Text style={styles.cardText}>{r.description}</Text>
              {r.state !== "ok" || !r.detectable ? (
                <TouchableOpacity
                  style={[styles.actionBtn, r.state === "ok" && styles.actionBtnSecondary]}
                  onPress={() => void open(r)}
                  disabled={!!busyKey}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                >
                  {busyKey === r.key ? (
                    <ActivityIndicator color={r.state === "ok" ? Colors.accent : Colors.accentText} size="small" />
                  ) : (
                    <Text style={[styles.actionText, r.state === "ok" && styles.actionTextSecondary]}>{r.actionLabel}</Text>
                  )}
                </TouchableOpacity>
              ) : null}
              {!r.detectable ? (
                <TouchableOpacity
                  style={styles.confirmRow}
                  onPress={() => void toggleConfirm(r)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: r.state === "ok" }}
                  accessibilityLabel={`I have turned on ${r.title}`}
                >
                  <MaterialCommunityIcons
                    name={r.state === "ok" ? "checkbox-marked" : "checkbox-blank-outline"}
                    size={22}
                    color={r.state === "ok" ? Colors.accent : Colors.textMuted}
                  />
                  <Text style={styles.confirmText}>I&apos;ve turned this on</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ))}

          {complete ? (
            <TouchableOpacity style={styles.actionBtn} onPress={() => goBackOr("/(tabs)/home")} accessibilityRole="button">
              <Text style={styles.actionText}>Done</Text>
            </TouchableOpacity>
          ) : null}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  body: { padding: Spacing.lg, gap: Spacing.md, width: "100%", maxWidth: MAX_CONTENT_WIDTH, alignSelf: "center" },
  notice: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: Spacing.sm,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    padding: Spacing.md,
  },
  // All set is a positive state: green, not the brand saffron.
  noticeOk: { backgroundColor: Colors.successLight, borderColor: Colors.successBorder },
  noticeWarn: { backgroundColor: Colors.warningLight, borderColor: Colors.warningBorder },
  noticeTitle: { fontSize: 14, fontWeight: "700", color: Colors.text },
  noticeText: { fontSize: 12, color: Colors.textSecondary, marginTop: 2, lineHeight: 17 },
  card: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.md,
  },
  rowHeader: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  statusDot: { width: 24, height: 24, borderRadius: BorderRadius.round, alignItems: "center", justifyContent: "center" },
  cardTitle: { fontSize: 14, fontWeight: "700", color: Colors.text },
  cardStatus: { fontSize: 12, color: Colors.textMuted, marginTop: 1 },
  cardText: { fontSize: 13, color: Colors.textSecondary, marginTop: Spacing.sm, lineHeight: 18 },
  actionBtn: {
    marginTop: Spacing.md,
    minHeight: 44,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.accent,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: Spacing.md,
  },
  actionBtnSecondary: { backgroundColor: Colors.card, borderWidth: 1.5, borderColor: Colors.accent },
  actionText: { color: Colors.accentText, fontSize: 14, fontWeight: "700" },
  actionTextSecondary: { color: Colors.accentInk },
  confirmRow: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, marginTop: Spacing.sm, minHeight: 40 },
  confirmText: { fontSize: 13, color: Colors.textSecondary },
});
