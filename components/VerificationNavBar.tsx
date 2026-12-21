import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import { router } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius } from "../constants/theme";

type TabKey = "details" | "documents" | "status" | "billing";

const TABS: {
  key: TabKey;
  label: string;
  icon: React.ComponentProps<typeof MaterialCommunityIcons>["name"];
  route: "/signup" | "/documents" | "/pending-verification" | "/billing-info";
}[] = [
  { key: "details", label: "Details", icon: "account-outline", route: "/signup" },
  { key: "status", label: "Status", icon: "timer-sand", route: "/pending-verification" },
  { key: "documents", label: "Documents", icon: "file-document-outline", route: "/documents" },
  { key: "billing", label: "Billing", icon: "credit-card-outline", route: "/billing-info" },
];

/**
 * Lets a rider who has completed signup (but isn't yet verified) freely jump
 * between their submitted details, document uploads, and verification status
 * — all 3 screens are equally reachable at this stage, none is a one-way
 * dead end. Only ever rendered post-signup (never during the initial,
 * not-yet-submitted signup form) — that gate is enforced by each screen's own
 * requireRider/session check, not by this component.
 *
 * Status is the hub: from Status a step opens over it (navigate), so back
 * pops to Status. From a step the tabs use dismissTo: back to the screen when
 * it is already in the stack, otherwise it replaces this one. Always
 * replacing (as before) piled up a second Status when a step had been opened
 * from Status's own button, so back showed Status again.
 *
 * `onBeforeNavigate` lets a screen with unsaved work ask first (Documents
 * with picked files): it gets the move to make and calls it when the rider
 * agrees.
 */
export default function VerificationNavBar({
  active,
  onBeforeNavigate,
}: {
  active: TabKey;
  onBeforeNavigate?: (go: () => void) => void;
}) {
  const open = (route: (typeof TABS)[number]["route"]) => {
    if (active === "status") router.navigate(route);
    else router.dismissTo(route);
  };
  return (
    <View style={styles.bar}>
      {TABS.map((tab) => {
        const isActive = tab.key === active;
        return (
          <TouchableOpacity
            key={tab.key}
            style={[styles.tab, isActive && styles.tabActive]}
            onPress={() => {
              if (isActive) return;
              if (onBeforeNavigate) onBeforeNavigate(() => open(tab.route));
              else open(tab.route);
            }}
            activeOpacity={0.7}
          >
            <MaterialCommunityIcons
              name={tab.icon}
              size={16}
              color={isActive ? Colors.accent : Colors.textMuted}
            />
            {/* Icon above the label and one line that may shrink a little:
                side by side, "Documents" needed ~82dp in a ~75dp pill on a
                360dp phone and broke mid-word. */}
            <Text
              style={[styles.tabText, isActive && styles.tabTextActive]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
            >
              {tab.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    backgroundColor: Colors.surface,
    borderRadius: BorderRadius.lg + 4,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: 4,
    marginBottom: Spacing.md,
  },
  tab: {
    flex: 1,
    minWidth: 0,
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
    paddingVertical: 6,
    paddingHorizontal: 2,
    borderRadius: BorderRadius.lg,
  },
  tabActive: { backgroundColor: Colors.accentLight },
  // textSecondary, not textMuted: the bar is the sand surface (textMuted is under 4.5:1 there).
  tabText: { fontSize: 12, fontWeight: "600", color: Colors.textSecondary },
  tabTextActive: { color: Colors.accentInk },
});
