/**
 * Developer tools: the on-phone activity log (lib/diagnosticsLog), newest
 * first, with a filter by kind, share and clear. Renders nothing and leaves
 * unless the tools are unlocked on this phone (lib/useDevToolsUnlocked.ts),
 * also when opened by deep link.
 */
import { useCallback, useMemo, useState } from "react";
import { Alert, FlatList, Platform, Share, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { BorderRadius, Colors, MAX_CONTENT_WIDTH, Spacing } from "../constants/theme";
import { ScreenHeader } from "../components/ScreenHeader";
import { clearLog, formatActivityLog, formatEntry, getLogEntries, type LogEntry, type LogKind } from "../lib/diagnosticsLog";
import { LOG_KINDS } from "../lib/diagnosticsRules";
import { goBackOr, useHardwareBackTo } from "../lib/navigation";
import { useDevToolsUnlocked } from "../lib/useDevToolsUnlocked";

const FILTERS: readonly (LogKind | "all")[] = ["all", ...LOG_KINDS];

export default function DevLogScreen() {
  // Opened from the developer tools: back pops there, or opens them after a deep link.
  useHardwareBackTo("/dev-tools");
  const unlocked = useDevToolsUnlocked("/");
  const [kind, setKind] = useState<LogKind | "all">("all");
  const [version, setVersion] = useState(0);

  const rows = useMemo(() => {
    void version;
    const all = getLogEntries();
    return [...(kind === "all" ? all : all.filter((e) => e.kind === kind))].reverse();
  }, [kind, version]);

  const share = useCallback(() => {
    void Share.share({ message: formatActivityLog() || "(empty log)" }).catch(() => {});
  }, []);

  const clear = useCallback(() => {
    Alert.alert("Clear the activity log?", "Everything logged on this phone so far is deleted.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Clear",
        style: "destructive",
        onPress: () => {
          clearLog();
          setVersion((v) => v + 1);
        },
      },
    ]);
  }, []);

  if (!unlocked) return null;

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Activity log" onBack={() => goBackOr("/dev-tools")} />

      <View style={styles.controls}>
        <View style={styles.chips}>
          {FILTERS.map((k) => {
            const active = k === kind;
            return (
              <TouchableOpacity
                key={k}
                style={[styles.chip, active && styles.chipActive]}
                onPress={() => setKind(k)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>{k}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        <View style={styles.actions}>
          <SmallButton label="Reload" icon="refresh" onPress={() => setVersion((v) => v + 1)} />
          <SmallButton label="Share" icon="share-variant-outline" onPress={share} />
          <SmallButton label="Clear" icon="delete-outline" tone="danger" onPress={clear} />
        </View>
      </View>

      <FlatList
        data={rows}
        keyExtractor={(e: LogEntry, i) => `${e.t}-${i}`}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => (
          <Text style={[styles.line, (item.kind === "error" || / FAILED /.test(item.msg)) && styles.bad]} selectable>
            {formatEntry(item)}
          </Text>
        )}
        ListEmptyComponent={<Text style={styles.empty}>Nothing logged yet.</Text>}
      />
    </SafeAreaView>
  );
}

function SmallButton({
  label,
  icon,
  onPress,
  tone = "primary",
}: {
  label: string;
  icon: React.ComponentProps<typeof MaterialCommunityIcons>["name"];
  onPress: () => void;
  tone?: "primary" | "danger";
}) {
  const color = tone === "danger" ? Colors.dangerText : Colors.accentInk;
  return (
    <TouchableOpacity
      style={[styles.smallBtn, { borderColor: color }]}
      onPress={onPress}
      activeOpacity={0.8}
      accessibilityRole="button"
    >
      <MaterialCommunityIcons name={icon} size={16} color={color} />
      <Text style={[styles.smallBtnText, { color }]}>{label}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  controls: {
    width: "100%",
    maxWidth: MAX_CONTENT_WIDTH,
    alignSelf: "center",
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
    gap: Spacing.sm,
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.xs },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: BorderRadius.round,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  chipActive: { borderColor: Colors.accent, backgroundColor: Colors.accentLight },
  chipText: { color: Colors.textSecondary, fontSize: 12, fontWeight: "600" },
  chipTextActive: { color: Colors.accentDark },
  actions: { flexDirection: "row", gap: Spacing.sm },
  smallBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 38,
    borderRadius: BorderRadius.md,
    borderWidth: 1.5,
    backgroundColor: Colors.card,
  },
  smallBtnText: { fontSize: 13, fontWeight: "700" },
  list: {
    width: "100%",
    maxWidth: MAX_CONTENT_WIDTH,
    alignSelf: "center",
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
    paddingBottom: 64,
    gap: 6,
  },
  line: {
    color: Colors.text,
    fontSize: 11,
    lineHeight: 16,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  bad: { color: Colors.dangerText },
  empty: { color: Colors.textMuted, fontSize: 13, textAlign: "center", marginTop: Spacing.xl },
});
