import { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Switch,
  ActivityIndicator,
  Alert,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import Constants from "expo-constants";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius } from "../constants/theme";
import { ScreenHeader } from "../components/ScreenHeader";
import { apiFetch } from "../constants/api";
import { getSession } from "../session";
import { openAppSettings } from "../lib/openLink";
import { goBackOr, openScreen, useHardwareBackTo } from "../lib/navigation";

// Same conditional-require pattern as _layout.tsx: expo-notifications is
// unsupported in Expo Go (SDK 53+) and must never be statically imported.
const isExpoGo = Constants.executionEnvironment === "storeClient";
let Notifications: typeof import("expo-notifications") | null = null;
if (!isExpoGo) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Notifications = require("expo-notifications");
}

interface Preferences {
  newOrders: boolean;
  profileUpdates: boolean;
}

const DEFAULT_PREFERENCES: Preferences = { newOrders: true, profileUpdates: true };

export default function NotificationPreferencesScreen() {
  // Opened from Profile: back pops there, or goes to Profile when there is
  // no history (a deep link), instead of leaving the app or doing nothing.
  useHardwareBackTo("/(tabs)/profile");
  const [token, setToken] = useState("");
  const [prefs, setPrefs] = useState<Preferences>(DEFAULT_PREFERENCES);
  const [loading, setLoading] = useState(true);
  const [permissionGranted, setPermissionGranted] = useState(false);
  // The real preferences could not be read: the switches would show the
  // defaults, and a tap would POST defaults plus that change, overwriting
  // what the server has. They stay disabled until a load succeeds.
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(async () => {
    const session = await getSession();
    if (!session?.token) {
      // getSession() can transiently return null on a SecureStore read
      // glitch even with a valid session cached elsewhere — without this,
      // `loading` (only ever flipped false in the finally block below)
      // stays true forever and this screen spins indefinitely. Found
      // 2026-08-26 during a crash-risk audit.
      setLoading(false);
      return;
    }
    setToken(session.token);

    if (Notifications) {
      const { status } = await Notifications.getPermissionsAsync();
      setPermissionGranted(status === "granted");
    }

    try {
      const data = await apiFetch<{ success: boolean; preferences: Preferences }>(
        "/delivery-partner/notifications/preferences",
        {},
        session.token
      );
      if (data.success) {
        const loaded = { ...DEFAULT_PREFERENCES, ...data.preferences };
        savedPrefsRef.current = loaded;
        desiredPrefsRef.current = loaded;
        setPrefs(loaded);
        setLoadError(false);
      } else {
        setLoadError(true);
      }
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Refresh permission status whenever this screen regains focus — e.g. the
  // rider backed out to Settings via the "Open Settings" alert below and
  // toggled the OS permission there, then returned via the back button.
  useFocusEffect(
    useCallback(() => {
      if (!Notifications) return;
      Notifications.getPermissionsAsync().then(({ status }) => {
        setPermissionGranted(status === "granted");
      });
    }, [])
  );

  // Saves are serialized, latest-wins. Each save POSTs the *whole* preferences
  // object, and toggles used to fire overlapping requests: toggle A then B,
  // and if A's request reached the server last it overwrote B server-side.
  // Each failure also restored its own pre-toggle snapshot, which could undo
  // the other toggle on screen. Now only one save is in flight; when it
  // finishes, the latest wanted state is sent if it changed; and a failure
  // reverts the screen to what the server last confirmed. (Audit D3, fixed
  // 2026-10-02.)
  const savedPrefsRef = useRef<Preferences>(DEFAULT_PREFERENCES);
  const desiredPrefsRef = useRef<Preferences>(DEFAULT_PREFERENCES);
  const savingPrefsRef = useRef(false);

  const flushPrefs = useCallback(async (authToken: string) => {
    if (savingPrefsRef.current) return;
    savingPrefsRef.current = true;
    try {
      while (desiredPrefsRef.current !== savedPrefsRef.current) {
        const sending = desiredPrefsRef.current;
        try {
          await apiFetch("/delivery-partner/notifications/preferences", { method: "POST", body: sending }, authToken);
          savedPrefsRef.current = sending;
        } catch {
          desiredPrefsRef.current = savedPrefsRef.current;
          setPrefs(savedPrefsRef.current);
          Alert.alert("Couldn't save preference", "Please check your connection and try again.");
          return;
        }
      }
    } finally {
      savingPrefsRef.current = false;
    }
  }, []);

  const toggle = useCallback(
    (key: keyof Preferences) => {
      if (!token || loadError) return;
      const next = { ...desiredPrefsRef.current, [key]: !desiredPrefsRef.current[key] };
      desiredPrefsRef.current = next;
      setPrefs(next);
      flushPrefs(token);
    },
    [token, loadError, flushPrefs]
  );

  const [retrying, setRetrying] = useState(false);
  const retryLoad = useCallback(async () => {
    setRetrying(true);
    try {
      await load();
    } finally {
      setRetrying(false);
    }
  }, [load]);

  // Synchronous guard against a fast double-tap on "Enable" firing two
  // overlapping requestPermissionsAsync() calls — expo-notifications, like
  // expo-location, can reject a second concurrent permission request. This
  // whole body previously had no try/catch anywhere, so that rejection (or
  // any other native-module failure) would have been an unhandled rejection.
  const requestingPermissionRef = useRef(false);

  const requestPermission = useCallback(async () => {
    if (!Notifications || requestingPermissionRef.current) return;
    requestingPermissionRef.current = true;
    try {
      const existing = await Notifications.getPermissionsAsync();

      // Once the OS has recorded a prior denial (e.g. the auto-prompt in
      // _layout.tsx that fires right after login), it will never show the
      // request dialog again — requestPermissionsAsync() just silently
      // resolves with the same denied status, making this button look like
      // it does nothing. canAskAgain tells us which case we're in.
      if (existing.status !== "granted" && existing.canAskAgain === false) {
        Alert.alert(
          "Notifications disabled",
          "Notifications for this app are turned off at the device level. Open Settings to enable them.",
          [
            { text: "Not now", style: "cancel" },
            { text: "Open Settings", onPress: openAppSettings },
          ]
        );
        return;
      }

      let finalStatus = existing.status;
      if (existing.status !== "granted") {
        const { status } = await Notifications.requestPermissionsAsync();
        finalStatus = status;
      }

      if (finalStatus === "granted") {
        setPermissionGranted(true);
      } else {
        Alert.alert(
          "Notifications disabled",
          "Enable notifications for this app in your device settings to receive order and update alerts.",
          [
            { text: "Not now", style: "cancel" },
            { text: "Open Settings", onPress: openAppSettings },
          ]
        );
      }
    } catch (err) {
      console.warn("[notification-preferences] requestPermission failed:", err);
      Alert.alert("Something went wrong", "Please try again.");
    } finally {
      requestingPermissionRef.current = false;
    }
  }, []);

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Notification Preferences" onBack={() => goBackOr("/(tabs)/profile")} />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={Colors.accent} />
        </View>
      ) : (
        <View style={styles.body}>
          <View style={styles.statusCard}>
            <View style={styles.statusRow}>
              <MaterialCommunityIcons
                name={permissionGranted ? "bell-check-outline" : "bell-off-outline"}
                size={22}
                color={permissionGranted ? Colors.accent : Colors.textMuted}
              />
              <View style={{ flex: 1 }}>
                <Text style={styles.statusTitle}>
                  Notifications are {permissionGranted ? "on" : "off"}
                </Text>
                <Text style={styles.statusSubtext}>
                  {permissionGranted
                    ? "You'll be alerted about new orders and updates."
                    : "Turn on notifications to get order alerts."}
                </Text>
              </View>
              {!permissionGranted && (
                <TouchableOpacity style={styles.enableBtn} onPress={requestPermission}>
                  <Text style={styles.enableBtnText}>Enable</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>

          {loadError && (
            <View style={styles.errorCard} accessibilityRole="alert">
              <MaterialCommunityIcons name="wifi-alert" size={20} color={Colors.warningText} />
              <View style={{ flex: 1 }}>
                <Text style={styles.errorTitle}>Couldn&apos;t load your preferences</Text>
                <Text style={styles.errorText}>Check your connection and try again.</Text>
              </View>
              <TouchableOpacity style={styles.retryBtn} onPress={retryLoad} disabled={retrying} activeOpacity={0.85}>
                {retrying ? (
                  <ActivityIndicator color={Colors.accent} size="small" />
                ) : (
                  <Text style={styles.retryBtnText}>Try Again</Text>
                )}
              </TouchableOpacity>
            </View>
          )}

          <View style={[styles.card, loadError && styles.cardDisabled]}>
            <PrefRow
              icon="truck-fast-outline"
              title="New order requests"
              subtitle="Nearby delivery offers while you're online"
              value={prefs.newOrders}
              disabled={!permissionGranted || loadError}
              onToggle={() => toggle("newOrders")}
            />
            <View style={styles.divider} />
            <PrefRow
              icon="account-check-outline"
              title="Profile & document updates"
              subtitle="Approval status of profile or document changes"
              value={prefs.profileUpdates}
              disabled={!permissionGranted || loadError}
              onToggle={() => toggle("profileUpdates")}
            />
          </View>

          {/* The phone settings the ringing request alert depends on (full
              screen, battery, pop-up), which this app cannot change itself. */}
          {Platform.OS === "android" && (
            <TouchableOpacity
              style={[styles.card, styles.prefRow]}
              onPress={() => openScreen("/alert-setup")}
              activeOpacity={0.85}
              accessibilityRole="button"
            >
              <MaterialCommunityIcons name="cellphone-cog" size={20} color={Colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={styles.prefTitle}>Order alert setup</Text>
                <Text style={styles.prefSubtitle}>Phone settings that let requests ring on the lock screen</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={22} color={Colors.textMuted} />
            </TouchableOpacity>
          )}
        </View>
      )}
    </SafeAreaView>
  );
}

function PrefRow({
  icon,
  title,
  subtitle,
  value,
  disabled,
  onToggle,
}: {
  icon: keyof typeof MaterialCommunityIcons.glyphMap;
  title: string;
  subtitle: string;
  value: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <View style={styles.prefRow}>
      <MaterialCommunityIcons name={icon} size={20} color={Colors.accent} />
      <View style={{ flex: 1 }}>
        <Text style={styles.prefTitle}>{title}</Text>
        <Text style={styles.prefSubtitle}>{subtitle}</Text>
      </View>
      <Switch
        value={value}
        onValueChange={onToggle}
        disabled={disabled}
        trackColor={{ false: Colors.borderLight, true: Colors.accentBorder }}
        thumbColor={value ? Colors.accent : Platform.OS === "android" ? Colors.surface : undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },

  center: { flex: 1, alignItems: "center", justifyContent: "center" },

  body: { padding: Spacing.lg, gap: Spacing.md },

  statusCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.md,
  },
  statusRow: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  statusTitle: { fontSize: 14, fontWeight: "700", color: Colors.text },
  statusSubtext: { fontSize: 12, color: Colors.textMuted, marginTop: 2 },
  enableBtn: {
    backgroundColor: Colors.accent,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
    borderRadius: BorderRadius.sm,
  },
  enableBtnText: { color: Colors.accentText, fontSize: 13, fontWeight: "700" },

  card: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  cardDisabled: { opacity: 0.5 },
  errorCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    backgroundColor: Colors.warningLight,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.warningBorder,
    padding: Spacing.md,
  },
  errorTitle: { fontSize: 14, fontWeight: "700", color: Colors.text },
  errorText: { fontSize: 12, color: Colors.textSecondary, marginTop: 2 },
  retryBtn: {
    minHeight: 40,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.sm,
    borderWidth: 1.5,
    borderColor: Colors.accent,
    backgroundColor: Colors.card,
    alignItems: "center",
    justifyContent: "center",
  },
  retryBtnText: { color: Colors.accentInk, fontSize: 13, fontWeight: "700" },
  divider: { height: 1, backgroundColor: Colors.border, marginLeft: Spacing.md + 20 + Spacing.sm },
  prefRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    padding: Spacing.md,
  },
  prefTitle: { fontSize: 14, fontWeight: "600", color: Colors.text },
  prefSubtitle: { fontSize: 12, color: Colors.textMuted, marginTop: 2 },
});
