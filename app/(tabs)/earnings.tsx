import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  RefreshControl,
  ActivityIndicator,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { useIsFocused } from "@react-navigation/native";
import { useOnForeground } from "../../lib/useSmartPoll";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH, Motion } from "../../constants/theme";
import { AnimatedNumber, FadeInView, PressableScale } from "../../components/ui";
import { ScreenHeader } from "../../components/ScreenHeader";
import { WeatherBar } from "../../components/weather/WeatherBanner";
import { apiFetch } from "../../constants/api";
import { getSession } from "../../session";
import { ORDERS_PAGE_SIZE, appendPage, mergeFirstPage } from "../../lib/orderPaging";
import { formatOrderDate } from "../../lib/formatDate";
import {
  earningDate,
  earningsWindow,
  msToNextDay,
  summariseLocally,
  summaryPath,
  todayRows,
  type EarningsRow,
  type EarningsSummary,
  type EarningsSummaryResponse,
} from "../../lib/earnings";

// Fallback only (backend without /earnings/summary): the old full-history
// walk. The backend caps a page at 200; 50 pages = 10k deliveries.
const LEGACY_PAGE_SIZE = 200;
const LEGACY_MAX_PAGES = 50;
// Retry delay when the midnight refetch failed and "Today" still shows yesterday.
const ROLLOVER_RETRY_MS = 60_000;

type OrdersPage = { success: boolean; orders: EarningsRow[]; has_more?: boolean };

/** Every completed order, page by page — what this tab did before the summary endpoint. */
async function walkCompletedHistory(token: string): Promise<EarningsRow[]> {
  let all: EarningsRow[] = [];
  let offset = 0;
  for (let page = 0; page < LEGACY_MAX_PAGES; page++) {
    const res = await apiFetch<OrdersPage>(
      `/delivery-partner/orders?status=completed&limit=${LEGACY_PAGE_SIZE}&offset=${offset}`,
      {},
      token
    );
    if (!res.success) break;
    all = appendPage(all, res.orders);
    offset += res.orders.length;
    if (!res.has_more || res.orders.length === 0) break;
  }
  return all;
}

type Period = "today" | "week" | "all";

const formatRupees = (n: number) => `\u20B9${n.toFixed(0)}`;

/** A delivery count that counts up when it lands; a dash while it is unknown. */
function QuickStatValue({ value, color }: { value: number | undefined; color: string }) {
  if (value == null) return <Text style={[styles.quickStatValue, { color }]}>{"\u2014"}</Text>;
  return <AnimatedNumber style={[styles.quickStatValue, { color }]} value={value} />;
}

export default function EarningsScreen() {
  // Totals for all three periods, plus the deliveries of the last 7 days
  // (the Today and Last 7 Days lists), from one /earnings/summary call.
  const [summary, setSummary] = useState<EarningsSummary | null>(null);
  const [recent, setRecent] = useState<EarningsRow[]>([]);
  const [todayStart, setTodayStart] = useState(() => earningsWindow(Date.now()).todayStart);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [token, setToken] = useState("");
  const [period, setPeriod] = useState<Period>("today");
  const periodRef = useRef(period);
  periodRef.current = period;

  // The All Time list, paged on demand (first page when the rider opens that
  // period, more on scroll) instead of downloading every delivery up front.
  const [allOrders, setAllOrders] = useState<EarningsRow[]>([]);
  const allOrdersRef = useRef(allOrders);
  allOrdersRef.current = allOrders;
  const [allHasMore, setAllHasMore] = useState(false);
  const [allLoaded, setAllLoaded] = useState(false);
  const allLoadedRef = useRef(false);
  const [allLoading, setAllLoading] = useState(false);
  const [allError, setAllError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const allSeqRef = useRef(0);
  // Set once the backend answers 404 for /earnings/summary (it predates the
  // endpoint): this run then uses the old full-history walk for everything.
  const legacyBackendRef = useRef(false);

  useEffect(() => {
    (async () => {
      const session = await getSession();
      if (session?.token) {
        setToken(session.token);
      } else {
        // getSession() can transiently return null on a SecureStore read
        // glitch even with a valid session cached elsewhere — without this,
        // `token` never gets set, fetchSummary() (the only place that
        // flips `loading` to false) never runs, and this screen spins
        // forever. Found 2026-08-26 during a crash-risk audit.
        setLoading(false);
      }
    })();
  }, []);

  // Totals + the 7-day rows: one /earnings/summary call. One at a time; a
  // focus or pull-to-refresh landing while it runs is absorbed by it (it
  // clears `refreshing` when it ends).
  const summaryInFlightRef = useRef(false);
  const fetchSummary = useCallback(async () => {
    if (!token) {
      // Pull-to-refresh sets `refreshing` before calling this; bail out
      // without clearing it and the spinner never stops.
      setRefreshing(false);
      return;
    }
    if (summaryInFlightRef.current) return;
    summaryInFlightRef.current = true;
    // A fresh window on every fetch, so "Today" moves on at midnight.
    const win = earningsWindow(Date.now());
    try {
      if (!legacyBackendRef.current) {
        try {
          const res = await apiFetch<EarningsSummaryResponse>(summaryPath(win), {}, token);
          // Filter the Today list with the boundary the server actually used.
          const serverToday = res.window ? Date.parse(res.window.today_start) : NaN;
          setSummary(res.summary);
          setRecent(res.recent ?? []);
          setTodayStart(Number.isFinite(serverToday) ? serverToday : win.todayStart);
          setLoadError(false);
          return;
        } catch (err: any) {
          if (err?.status !== 404) throw err;
          legacyBackendRef.current = true;
        }
      }
      // Backend without the endpoint: download everything and add it up here,
      // as this tab used to. The All Time list then has every delivery too.
      const all = await walkCompletedHistory(token);
      const local = summariseLocally(all, win);
      setSummary(local.summary);
      setRecent(local.recent);
      setTodayStart(win.todayStart);
      setAllOrders(all);
      setAllHasMore(false);
      allLoadedRef.current = true;
      setAllLoaded(true);
      setAllError(false);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      summaryInFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, [token]);

  /** Newest page of the All Time list. `keepOlderPages` (focus refresh) keeps pages already scrolled to. */
  const loadAllFirstPage = useCallback(
    async (keepOlderPages: boolean) => {
      if (!token || legacyBackendRef.current) return;
      const seq = ++allSeqRef.current;
      setAllLoading(true);
      try {
        const res = await apiFetch<OrdersPage>(
          `/delivery-partner/orders?status=completed&limit=${ORDERS_PAGE_SIZE}`,
          {},
          token
        );
        if (seq !== allSeqRef.current) return;
        if (res.success) {
          if (keepOlderPages && allOrdersRef.current.length > ORDERS_PAGE_SIZE) {
            setAllOrders((prev) => mergeFirstPage(prev, res.orders));
          } else {
            setAllOrders(res.orders);
            setAllHasMore(!!res.has_more);
          }
          allLoadedRef.current = true;
          setAllLoaded(true);
          setAllError(false);
        }
      } catch {
        if (seq === allSeqRef.current) setAllError(true);
      } finally {
        if (seq === allSeqRef.current) setAllLoading(false);
      }
    },
    [token]
  );

  /** Next older page of the All Time list (FlatList onEndReached). */
  const loadMoreAll = useCallback(async () => {
    if (!token || !allHasMore || loadingMoreRef.current || legacyBackendRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const seq = allSeqRef.current;
    try {
      const res = await apiFetch<OrdersPage>(
        `/delivery-partner/orders?status=completed&limit=${ORDERS_PAGE_SIZE}&offset=${allOrdersRef.current.length}`,
        {},
        token
      );
      if (seq !== allSeqRef.current) return; // the list was reloaded meanwhile
      if (res.success) {
        setAllOrders((prev) => appendPage(prev, res.orders));
        setAllHasMore(!!res.has_more);
      }
    } catch {
      // The next scroll to the end tries again.
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [token, allHasMore]);

  // First focus, the token arriving (the callback changes) and every
  // re-focus: one summary call, plus the All Time list's newest page if the
  // rider has already opened it. No separate mount effect — that doubled the
  // first load.
  const refreshOnReturn = useCallback(() => {
    if (!token) return;
    void fetchSummary();
    if (allLoadedRef.current) void loadAllFirstPage(true);
  }, [token, fetchSummary, loadAllFirstPage]);
  useFocusEffect(refreshOnReturn);
  // Returning to the app does not re-focus the tab: left open overnight,
  // "Today" kept showing yesterday until the rider switched tabs.
  const isFocused = useIsFocused();
  useOnForeground(refreshOnReturn, isFocused);
  // Left open on this tab past midnight (app in the foreground, so neither
  // focus nor foreground fires): refetch so yesterday stops showing as Today.
  // Re-armed whenever the window moves (todayStart changes after the fetch).
  // If that refetch fails (offline at 00:00) todayStart does not move, so
  // each firing bumps rolloverTick to re-arm, and while the shown day is
  // still yesterday's and the load failed it retries every minute instead of
  // waiting a whole day.
  const [rolloverTick, setRolloverTick] = useState(0);
  useEffect(() => {
    if (!isFocused || !token) return;
    const now = Date.now();
    const staleDay = loadError && todayStart < earningsWindow(now).todayStart;
    const t = setTimeout(
      () => {
        refreshOnReturn();
        setRolloverTick((n) => n + 1);
      },
      staleDay ? ROLLOVER_RETRY_MS : msToNextDay(now) + 1_000
    );
    return () => clearTimeout(t);
  }, [isFocused, token, todayStart, loadError, rolloverTick, refreshOnReturn]);

  // The All Time list loads the first time that period is opened.
  useEffect(() => {
    if (period === "all" && token && !allLoadedRef.current) void loadAllFirstPage(false);
  }, [period, token, loadAllFirstPage]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void fetchSummary();
    if (periodRef.current === "all") void loadAllFirstPage(false);
  }, [fetchSummary, loadAllFirstPage]);

  const todayList = useMemo(() => todayRows(recent, todayStart), [recent, todayStart]);
  const filteredOrders = period === "today" ? todayList : period === "week" ? recent : allOrders;

  const bucket = summary?.[period];
  const filteredEarnings = bucket?.earnings ?? 0;
  const deliveryCount = bucket?.deliveries ?? 0;
  // Deliveries with no payout row (from before payouts were recorded) add ₹0
  // to the total but are left out of the average's divisor — counting them
  // would drag "Avg ₹/delivery" down and look like underpayment.
  const payoutKnownCount = bucket?.payout_known ?? 0;
  const legacyOrderCount = deliveryCount - payoutKnownCount;
  // The first summary failed: totals are unknown, not zero. Show "—" and one
  // error with Try again (in the header) instead of "₹0 · 0 deliveries",
  // which read as real zero earnings.
  const totalsUnavailable = loadError && !summary;
  const showListError = period === "all" && allError && allOrders.length === 0;
  const listPending = period === "all" && !allLoaded && !allError;
  const unknown = "\u2014";
  const retryAll = () => {
    void fetchSummary();
    if (period === "all") void loadAllFirstPage(false);
  };


  if (loading) {
    return (
      <SafeAreaView style={styles.centered}>
        <ActivityIndicator color={Colors.accent} size="large" />
      </SafeAreaView>
    );
  }

  // Everything above the list scrolls with it (ListHeaderComponent): as a
  // fixed block it took about 420dp, leaving a 360x640 phone one row of
  // history and a strip-sized pull-to-refresh.
  const listHeader = (
      <FadeInView>
        <ScreenHeader title="Earnings" />

        {totalsUnavailable && (
          <View style={styles.errorNotice} accessibilityRole="alert">
            <MaterialCommunityIcons name="wifi-alert" size={18} color={Colors.warningText} />
            <View style={{ flex: 1 }}>
              <Text style={styles.errorNoticeTitle}>Couldn&apos;t load earnings</Text>
              <Text style={styles.errorNoticeText}>Check your connection and try again.</Text>
            </View>
            <TouchableOpacity style={styles.errorNoticeButton} onPress={retryAll} activeOpacity={0.85}>
              <Text style={styles.errorNoticeButtonText}>Try again</Text>
            </TouchableOpacity>
          </View>
        )}

        {loadError && summary && (
          <View style={styles.staleBanner}>
            <MaterialCommunityIcons name="wifi-alert" size={14} color={Colors.warningText} />
            <Text style={styles.staleBannerText}>Connection issue — figures may be outdated</Text>
          </View>
        )}

        <View style={styles.periodRow}>
          {(["today", "week", "all"] as const).map((p) => (
            <PressableScale
              key={p}
              containerStyle={styles.periodTabSlot}
              style={[styles.periodTab, period === p && styles.periodTabActive]}
              onPress={() => setPeriod(p)}
              accessibilityRole="tab"
              accessibilityState={{ selected: period === p }}
            >
              <Text style={[styles.periodTabText, period === p && styles.periodTabTextActive]}>
                {p === "today" ? "Today" : p === "week" ? "Last 7 Days" : "All Time"}
              </Text>
            </PressableScale>
          ))}
        </View>

        <View style={styles.summaryCard}>
          <View style={styles.summaryTop}>
            <View style={styles.summaryIconWrap}>
              <MaterialCommunityIcons name="wallet" size={24} color={Colors.accent} />
            </View>
            <View>
              <Text style={styles.summaryLabel}>
                {period === "today" ? "Today's Earnings" : period === "week" ? "Last 7 Days" : "Total Earnings"}
              </Text>
              {/* Counts up to the figure once it lands (and between periods). */}
              {totalsUnavailable ? (
                <Text style={styles.summaryValue}>{unknown}</Text>
              ) : (
                <AnimatedNumber style={styles.summaryValue} value={filteredEarnings} format={formatRupees} />
              )}
            </View>
          </View>
          <View style={styles.summaryDivider} />
          <View style={styles.summaryBottom}>
            <View style={styles.summaryMeta}>
              <MaterialCommunityIcons name="package-variant-closed" size={16} color={Colors.textMuted} />
              <Text style={styles.summaryMetaText}>
                {totalsUnavailable
                  ? `${unknown} deliveries`
                  : `${deliveryCount} ${deliveryCount === 1 ? "delivery" : "deliveries"}`}
              </Text>
            </View>
            {payoutKnownCount > 0 && (
              <View style={styles.summaryMeta}>
                {/* Neutral: a plain average, not a trend, and green is only for online/delivered/verified/paid. */}
                <MaterialCommunityIcons name="calculator-variant-outline" size={16} color={Colors.textMuted} />
                <Text style={styles.summaryMetaText}>
                  Avg {"\u20B9"}{(filteredEarnings / payoutKnownCount).toFixed(0)}/delivery
                </Text>
              </View>
            )}
          </View>
          {legacyOrderCount > 0 && (
            <Text style={styles.legacyNote}>
              {legacyOrderCount} {legacyOrderCount === 1 ? "delivery" : "deliveries"} shown as {"\u20B9"}0 {"\u2014"} payout data unavailable for {legacyOrderCount === 1 ? "it" : "them"}, excluded from the average.
            </Text>
          )}
        </View>

        <View style={styles.quickStatsRow}>
          <View style={[styles.quickStat, { backgroundColor: Colors.accentLight }]}>
            <QuickStatValue value={summary?.today.deliveries} color={Colors.accentInk} />
            <Text style={styles.quickStatLabel}>Today</Text>
          </View>
          {/* Neutral, not warning orange: nothing is wrong with this figure. */}
          <View style={[styles.quickStat, { backgroundColor: Colors.surfaceLight }]}>
            <QuickStatValue value={summary?.week.deliveries} color={Colors.text} />
            <Text style={styles.quickStatLabel}>Last 7 Days</Text>
          </View>
          <View style={[styles.quickStat, { backgroundColor: Colors.successLight }]}>
            <QuickStatValue value={summary?.all.deliveries} color={Colors.successText} />
            <Text style={styles.quickStatLabel}>Total</Text>
          </View>
        </View>

        <Text style={styles.sectionTitle}>Delivery History</Text>
      </FadeInView>
  );

  return (
    // No top edge: the weather bar draws under the status bar.
    <SafeAreaView style={styles.safe} edges={["left", "right"]}>
      <WeatherBar active={isFocused} />
      <View style={styles.responsiveWrap}>
      <FlatList
        data={filteredOrders}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={listHeader}
        // Relative dates and the Today filter re-render when the day moves on.
        extraData={todayStart}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.accent} />
        }
        // All Time pages in as the rider scrolls; Today / Last 7 Days are complete already.
        onEndReached={period === "all" ? () => void loadMoreAll() : undefined}
        onEndReachedThreshold={0.5}
        ListFooterComponent={
          period === "all" && loadingMore ? (
            <ActivityIndicator color={Colors.accent} style={{ marginVertical: Spacing.lg }} />
          ) : null
        }
        renderItem={({ item, index }) => (
          // Keyed by order id: each row fades in once. Only the first 8 are
          // staggered; rows paged in later start at once instead of waiting.
          <FadeInView delay={index < 8 ? index * Motion.stagger : 0}>
            <View style={styles.card}>
              <View style={styles.cardRow}>
                <View style={styles.cardIconWrap}>
                  <MaterialCommunityIcons name="check-circle" size={18} color={Colors.success} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.orderCode}>#{item.order_code || "---"}</Text>
                  <Text style={styles.storeName}>
                    {item.stores?.name || "Store"}
                  </Text>
                </View>
                <View style={styles.earningWrap}>
                  <Text style={styles.earning}>
                    {item.payout_amount != null ? `+${"\u20B9"}${item.payout_amount.toFixed(0)}` : "\u2014"}
                  </Text>
                </View>
              </View>
              <View style={styles.cardDateRow}>
                <MaterialCommunityIcons name="clock-outline" size={12} color={Colors.textMuted} />
                {/* Was formatOrderDate(item.placed_at) — showed the order's placement date
                    while Today/Week bucketing and totals above key off earningDate()
                    (payout_created_at, falling back to placed_at only for legacy
                    orders with no payout row). A delivery paid out today but placed
                    days earlier was correctly counted in "Today's Earnings" yet
                    showed the older placement date here — confusing, not a math bug.
                    Found 2026-09-09. */}
                <Text style={styles.date}>{formatOrderDate(earningDate(item).toISOString())}</Text>
              </View>
            </View>
          </FadeInView>
        )}
        ListEmptyComponent={
          listPending || (period === "all" && allLoading && allOrders.length === 0) ? (
            <ActivityIndicator color={Colors.accent} style={{ marginTop: Spacing.xl }} />
          ) : totalsUnavailable && period !== "all" ? null : showListError ? (
            <View style={styles.emptyContainer}>
              <View style={[styles.emptyIconWrap, styles.emptyIconWarn]}>
                <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.warningText} />
              </View>
              <Text style={styles.emptyText}>Couldn&apos;t load earnings</Text>
              <Text style={styles.emptySub}>Check your connection and try again.</Text>
              <TouchableOpacity style={styles.retryBtn} onPress={retryAll}>
                <Text style={styles.retryBtnText}>Try Again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.emptyContainer}>
              <View style={styles.emptyIconWrap}>
                <MaterialCommunityIcons
                  name="cash-remove"
                  size={40}
                  color={Colors.accent}
                />
              </View>
              <Text style={styles.emptyText}>
                {period === "today" ? "No earnings today" : period === "week" ? "No earnings this week" : "No earnings yet"}
              </Text>
              <Text style={styles.emptySub}>
                Complete deliveries to start earning
              </Text>
            </View>
          )
        }
      />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  responsiveWrap: { flex: 1, width: "100%", maxWidth: MAX_CONTENT_WIDTH, alignSelf: "center" },
  safe: {
    flex: 1,
    backgroundColor: Colors.bg,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.bg,
  },
  staleBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: Colors.warningLight,
    marginHorizontal: Spacing.lg,
    marginBottom: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
    borderRadius: BorderRadius.md,
  },
  staleBannerText: { color: Colors.warningText, fontSize: 12, fontWeight: "600", flex: 1 },
  errorNotice: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    backgroundColor: Colors.warningLight,
    borderWidth: 1,
    borderColor: Colors.warningBorder,
    borderRadius: BorderRadius.md,
    marginHorizontal: Spacing.lg,
    marginBottom: Spacing.md,
    padding: Spacing.md,
  },
  errorNoticeTitle: { color: Colors.text, fontSize: 14, fontWeight: "700" },
  errorNoticeText: { color: Colors.textSecondary, fontSize: 12, marginTop: 2 },
  errorNoticeButton: {
    minHeight: 40,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
    borderWidth: 1.5,
    borderColor: Colors.accent,
    backgroundColor: Colors.card,
    alignItems: "center",
    justifyContent: "center",
  },
  errorNoticeButtonText: { color: Colors.accentInk, fontSize: 14, fontWeight: "700" },

  periodRow: {
    flexDirection: "row",
    paddingHorizontal: Spacing.lg,
    gap: Spacing.sm,
    marginBottom: Spacing.md,
  },
  periodTabSlot: { flex: 1 },
  periodTab: {
    paddingVertical: 10,
    minHeight: 44,
    justifyContent: "center",
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
    alignItems: "center",
  },
  periodTabActive: {
    backgroundColor: Colors.accent,
    borderColor: Colors.accent,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 6,
    elevation: 4,
  },
  periodTabText: {
    color: Colors.textMuted,
    fontSize: 13,
    fontWeight: "600",
  },
  periodTabTextActive: {
    color: Colors.accentText,
  },

  summaryCard: {
    marginHorizontal: Spacing.lg,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
    marginBottom: Spacing.md,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 3,
  },
  summaryTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
  },
  summaryIconWrap: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },
  summaryLabel: {
    color: Colors.textMuted,
    fontSize: 12,
    fontWeight: "600",
    letterSpacing: 0.5,
    textTransform: "uppercase",
    marginBottom: 2,
  },
  summaryValue: {
    color: Colors.text,
    fontSize: 32,
    fontWeight: "800",
    // Fixed-width digits so the figure does not wobble while it counts up.
    fontVariant: ["tabular-nums"],
  },
  summaryDivider: {
    height: 1,
    backgroundColor: Colors.border,
    marginVertical: Spacing.md,
  },
  summaryBottom: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  summaryMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  summaryMetaText: {
    color: Colors.textMuted,
    fontSize: 13,
    fontWeight: "500",
  },
  legacyNote: {
    color: Colors.textMuted,
    fontSize: 11,
    marginTop: Spacing.sm,
    lineHeight: 15,
  },

  quickStatsRow: {
    flexDirection: "row",
    paddingHorizontal: Spacing.lg,
    gap: Spacing.sm,
    marginBottom: Spacing.lg,
  },
  quickStat: {
    flex: 1,
    borderRadius: BorderRadius.md,
    paddingVertical: Spacing.md,
    alignItems: "center",
  },
  quickStatValue: {
    fontSize: 22,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
  },
  quickStatLabel: {
    // On tinted tiles: textMuted is under 4.5:1 there.
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: "600",
    marginTop: 2,
  },

  sectionTitle: {
    color: Colors.textSecondary,
    fontSize: 13,
    fontWeight: "700",
    letterSpacing: 1,
    paddingHorizontal: Spacing.lg,
    marginBottom: Spacing.sm,
    textTransform: "uppercase",
  },
  // No side padding here: the header (in the list) pads its own rows, so the
  // cards carry the side margin instead.
  list: {
    paddingBottom: Spacing.lg,
    gap: Spacing.sm,
  },
  card: {
    marginHorizontal: Spacing.lg,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    borderWidth: 1,
    borderColor: Colors.border,
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 1,
    shadowRadius: 4,
    elevation: 1,
  },
  cardRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    marginBottom: 6,
  },
  cardIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: Colors.successLight,
    alignItems: "center",
    justifyContent: "center",
  },
  orderCode: {
    color: Colors.text,
    fontSize: 15,
    fontWeight: "700",
  },
  storeName: {
    color: Colors.textSecondary,
    fontSize: 13,
    marginTop: 1,
  },
  earningWrap: {
    backgroundColor: Colors.successLight,
    borderRadius: BorderRadius.sm,
    paddingHorizontal: Spacing.sm,
    paddingVertical: 4,
  },
  earning: {
    color: Colors.successText,
    fontSize: 16,
    fontWeight: "700",
  },
  cardDateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingLeft: 46,
  },
  date: {
    color: Colors.textMuted,
    fontSize: 12,
  },
  emptyContainer: {
    alignItems: "center",
    justifyContent: "center",
    paddingTop: 60,
  },
  emptyIconWrap: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.md,
  },
  emptyIconWarn: { backgroundColor: Colors.warningLight },
  emptyText: {
    color: Colors.text,
    fontSize: 17,
    fontWeight: "700",
  },
  emptySub: {
    color: Colors.textMuted,
    fontSize: 13,
    marginTop: 4,
  },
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
});
