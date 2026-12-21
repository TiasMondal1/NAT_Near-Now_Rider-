import { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
  RefreshControl,
  Alert,
  Modal,
  ScrollView,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius } from "../constants/theme";
import { ScreenHeader } from "../components/ScreenHeader";
import { apiFetch } from "../constants/api";
import { getSession, lastSessionReadFailed } from "../session";
import { goBackOr, openTapTarget, resetTo, useHardwareBackTo } from "../lib/navigation";
import { tapTarget } from "../lib/navigationRules";

interface AppNotification {
  id: string;
  type: string;
  title: string;
  message: string;
  data: Record<string, unknown>;
  is_read: boolean;
  created_at: string;
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export default function NotificationsScreen() {
  const [token, setToken] = useState("");
  // A notification with no screen to open: shown here in full (rows cut the
  // message to 2 lines, with no way to read the rest).
  const [openNotice, setOpenNotice] = useState<AppNotification | null>(null);
  // Back pops to the screen underneath, or goes Home when there is none (a
  // deep link on web). The sheet above closes first (Modal onRequestClose).
  useHardwareBackTo("/(tabs)/home");
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);

  const fetchNotifications = useCallback(async (authToken: string, isRefresh = false) => {
    try {
      if (!isRefresh) setLoading(true);
      const data = await apiFetch<AppNotification[]>("/delivery-partner/notifications", {}, authToken);
      setNotifications(Array.isArray(data) ? data : []);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    (async () => {
      const session = await getSession();
      if (!session?.token) {
        // getSession() can transiently return null on a SecureStore read
        // glitch even with a valid session cached elsewhere — without this,
        // fetchNotifications() (the only place that flips `loading` to
        // false) never runs, and this screen spins forever. Found
        // 2026-08-26 during a crash-risk audit.
        setLoading(false);
        // Really signed out: the login screen, not an empty Inbox.
        if (!lastSessionReadFailed()) resetTo("/phone");
        return;
      }
      setToken(session.token);
      fetchNotifications(session.token);
    })();
  }, [fetchNotifications]);

  const onRefresh = useCallback(async () => {
    if (!token) return;
    setRefreshing(true);
    await fetchNotifications(token, true);
    setRefreshing(false);
  }, [token, fetchNotifications]);

  // Ids the server has confirmed as read. A failed action rolls back only the
  // items *it* changed, and never one the server already confirmed. Restoring
  // a whole-list snapshot (as before) let one failure undo another action's
  // success: mark X read (succeeds), mark-all fails → the pre-mark-all snapshot
  // flipped X back to unread although the server had it read. (Audit D3,
  // fixed 2026-10-02.)
  const confirmedReadRef = useRef(new Set<string>());
  const revertToUnread = useCallback((ids: string[]) => {
    const revert = new Set(ids.filter((id) => !confirmedReadRef.current.has(id)));
    if (revert.size) setNotifications((prev) => prev.map((n) => (revert.has(n.id) ? { ...n, is_read: false } : n)));
  }, []);

  const markAllRead = useCallback(async () => {
    if (!token) return;
    const changed = notifications.filter((n) => !n.is_read).map((n) => n.id);
    if (!changed.length) return;
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    try {
      await apiFetch("/delivery-partner/notifications/read-all", { method: "PUT" }, token);
      changed.forEach((id) => confirmedReadRef.current.add(id));
    } catch {
      revertToUnread(changed);
      Alert.alert("Couldn't mark all as read", "Please check your connection and try again.");
    }
  }, [token, notifications, revertToUnread]);

  const markOneRead = useCallback(
    async (id: string) => {
      if (!token) return;
      // Already read: nothing to send (opening a read notification used to
      // re-PUT it every time).
      if (!notifications.some((n) => n.id === id && !n.is_read)) return;
      setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: true } : n)));
      try {
        await apiFetch(`/delivery-partner/notifications/${id}/read`, { method: "PUT" }, token);
        confirmedReadRef.current.add(id);
      } catch {
        revertToUnread([id]);
        Alert.alert("Couldn't mark as read", "Please check your connection and try again.");
      }
    },
    [token, notifications, revertToUnread]
  );

  // Same targets as a push tap (lib/navigationRules.ts tapTarget): the
  // delivery opens over this screen (double tap guarded), Home and Profile go
  // back to the tabs underneath (no second copy of the tabs), Documents opens
  // over this screen. Types with no screen open the full text.
  const openNotification = useCallback(
    (item: AppNotification) => {
      markOneRead(item.id);
      const target = tapTarget(item.type, item.data);
      if (target) openTapTarget(target);
      else setOpenNotice(item);
    },
    [markOneRead]
  );

  const unreadCount = notifications.filter((n) => !n.is_read).length;

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader
        title="Notifications"
        onBack={() => goBackOr("/(tabs)/home")}
        right={
          unreadCount > 0 ? (
            <TouchableOpacity
              onPress={markAllRead}
              style={styles.markAllBtn}
              accessibilityRole="button"
            >
              <Text style={styles.markAll}>Mark all read</Text>
            </TouchableOpacity>
          ) : undefined
        }
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={Colors.accent} />
        </View>
      ) : (
        <FlatList
          data={notifications}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.accent} />
          }
          ListEmptyComponent={
            loadError ? (
              <View style={styles.empty}>
                <MaterialCommunityIcons name="wifi-alert" size={48} color={Colors.warningText} />
                <Text style={styles.emptyTitle}>Couldn&apos;t load notifications</Text>
                <Text style={styles.emptyText}>Check your connection and try again.</Text>
                <TouchableOpacity
                  style={styles.retryBtn}
                  onPress={() => token && fetchNotifications(token)}
                >
                  <Text style={styles.retryBtnText}>Try Again</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={styles.empty}>
                <MaterialCommunityIcons name="bell-outline" size={48} color={Colors.textMuted} />
                <Text style={styles.emptyTitle}>No notifications yet</Text>
                <Text style={styles.emptyText}>New order alerts will appear here</Text>
              </View>
            )
          }
          renderItem={({ item }) => (
            <TouchableOpacity
              style={[styles.card, !item.is_read && styles.cardUnread]}
              activeOpacity={0.7}
              onPress={() => openNotification(item)}
            >
              <View style={styles.iconWrap}>
                <MaterialCommunityIcons name="truck-fast-outline" size={18} color={Colors.accent} />
              </View>
              <View style={{ flex: 1 }}>
                <View style={styles.cardHeaderRow}>
                  <Text style={styles.cardTitle} numberOfLines={1}>{item.title}</Text>
                  {!item.is_read && <View style={styles.dot} />}
                </View>
                <Text style={[styles.cardMessage, !item.is_read && styles.cardTextUnread]} numberOfLines={2}>
                  {item.message}
                </Text>
                <Text style={[styles.cardTime, !item.is_read && styles.cardTextUnread]}>{timeAgo(item.created_at)}</Text>
              </View>
            </TouchableOpacity>
          )}
        />
      )}

      <Modal
        visible={openNotice !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setOpenNotice(null)}
      >
        <TouchableOpacity style={styles.sheetOverlay} activeOpacity={1} onPress={() => setOpenNotice(null)}>
          {/* Inner press is swallowed so a tap on the text does not close it. */}
          <TouchableOpacity style={styles.sheet} activeOpacity={1} onPress={() => {}}>
            <Text style={styles.sheetTitle}>{openNotice?.title}</Text>
            {openNotice ? <Text style={styles.cardTime}>{timeAgo(openNotice.created_at)}</Text> : null}
            <ScrollView style={styles.sheetBody}>
              <Text style={styles.sheetMessage}>{openNotice?.message}</Text>
            </ScrollView>
            <TouchableOpacity style={styles.sheetClose} onPress={() => setOpenNotice(null)} accessibilityRole="button">
              <Text style={styles.sheetCloseText}>Close</Text>
            </TouchableOpacity>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  // 44 dp tall target in the header bar.
  markAllBtn: { minHeight: 44, justifyContent: "center", paddingHorizontal: Spacing.xs },
  markAll: { fontSize: 13, fontWeight: "600", color: Colors.accentInk },

  center: { flex: 1, alignItems: "center", justifyContent: "center" },

  list: { padding: Spacing.lg, paddingBottom: 60, gap: Spacing.sm },

  card: {
    flexDirection: "row",
    gap: Spacing.md,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.md,
  },
  cardUnread: { backgroundColor: Colors.surface },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: Colors.card,
    alignItems: "center",
    justifyContent: "center",
  },
  cardHeaderRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  cardTitle: { fontSize: 14, fontWeight: "700", color: Colors.text, flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: Colors.accent },
  cardMessage: { fontSize: 13, color: Colors.textMuted, marginTop: 2 },
  cardTime: { fontSize: 11, color: Colors.textMuted, marginTop: 6 },
  // Unread cards are the sand surface, where textMuted is under 4.5:1.
  cardTextUnread: { color: Colors.textSecondary },

  empty: { marginTop: 80, alignItems: "center", gap: 10, padding: 32 },
  emptyTitle: { fontSize: 16, fontWeight: "700", color: Colors.text },
  emptyText: { fontSize: 13, color: Colors.textMuted, textAlign: "center" },
  // The primary button: white on the gold warning fill was 3:1.
  retryBtn: {
    marginTop: Spacing.md,
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.lg,
    minHeight: 44,
    justifyContent: "center",
  },
  retryBtnText: { color: Colors.accentText, fontWeight: "700" },

  sheetOverlay: {
    flex: 1,
    backgroundColor: Colors.overlay,
    justifyContent: "center",
    padding: Spacing.lg,
  },
  sheet: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    maxHeight: "80%",
  },
  sheetTitle: { fontSize: 16, fontWeight: "700", color: Colors.text },
  sheetBody: { marginTop: Spacing.md },
  sheetMessage: { fontSize: 14, color: Colors.text, lineHeight: 20 },
  sheetClose: {
    marginTop: Spacing.lg,
    alignSelf: "stretch",
    alignItems: "center",
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accent,
  },
  sheetCloseText: { color: Colors.accentText, fontWeight: "700" },
});
