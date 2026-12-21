import type { ReactNode } from "react";
import { StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, Typography } from "../constants/theme";

export type ScreenHeaderProps = {
  title: string;
  /**
   * Stack screens: a back button before the title, on a white bar with a
   * hairline. Without it the header is a tab-root title on the cream.
   */
  onBack?: () => void;
  /** Disables the back button (e.g. while a request is in flight). */
  backDisabled?: boolean;
  /** Next to the title, e.g. the Orders count badge. */
  titleAccessory?: ReactNode;
  /** Right-hand slot: an Edit chip, "Mark all read". */
  right?: ReactNode;
  style?: StyleProp<ViewStyle>;
};

/**
 * One header for every screen, so switching tabs no longer makes the title
 * jump between 22 and 28 pt and between a bordered bar and none. Tab roots
 * (Orders, Earnings, Profile) get a 24 pt title on the cream; stack screens
 * (Notifications, Preferences, ...) an 18 pt title beside a 44 dp back button.
 */
export function ScreenHeader({ title, onBack, backDisabled, titleAccessory, right, style }: ScreenHeaderProps) {
  if (onBack) {
    return (
      <View style={[styles.stackRoot, style]}>
        <TouchableOpacity
          onPress={onBack}
          disabled={backDisabled}
          style={[styles.backBtn, backDisabled && styles.backBtnDisabled]}
          accessibilityRole="button"
          accessibilityLabel="Back"
          accessibilityState={{ disabled: !!backDisabled }}
        >
          <MaterialCommunityIcons name="arrow-left" size={22} color={Colors.text} />
        </TouchableOpacity>
        <Text style={styles.stackTitle} numberOfLines={1} accessibilityRole="header">
          {title}
        </Text>
        {titleAccessory}
        {/* Keeps the title off the right edge when there is no action. */}
        {right ?? <View style={styles.backSpacer} />}
      </View>
    );
  }
  return (
    <View style={[styles.tabRoot, style]}>
      <View style={styles.titleRow}>
        <Text style={styles.tabTitle} numberOfLines={1} accessibilityRole="header">
          {title}
        </Text>
        {titleAccessory}
      </View>
      {right ? <View style={styles.right}>{right}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  tabRoot: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: Spacing.sm,
    minHeight: 44 + Spacing.md + Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.sm,
    backgroundColor: Colors.bg,
  },
  titleRow: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, flexShrink: 1 },
  tabTitle: { ...Typography.title, color: Colors.text, flexShrink: 1 },
  right: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  stackRoot: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    backgroundColor: Colors.card,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  backBtn: { width: 44, height: 44, borderRadius: BorderRadius.md, alignItems: "center", justifyContent: "center" },
  backBtnDisabled: { opacity: 0.4 },
  backSpacer: { width: 44, height: 44 },
  stackTitle: { ...Typography.heading, color: Colors.text, flex: 1 },
});

export default ScreenHeader;
