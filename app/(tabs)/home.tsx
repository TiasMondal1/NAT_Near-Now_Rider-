import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Animated,
  RefreshControl,
  AppState,
  Linking,
  type AppStateStatus,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { useIsFocused } from "@react-navigation/native";
import * as Location from "expo-location";
import * as Haptics from "expo-haptics";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH, Motion, Sky } from "../../constants/theme";
import { SkyButton, SkyPill, WeatherBanner, useWeatherBannerMetrics } from "../../components/weather/WeatherBanner";
import { refreshWeather } from "../../lib/weather";
import { useReduceMotion } from "../../lib/motionPrefs";
import { FadeInView, PressableScale } from "../../components/ui";
import { formatPhoneForDisplay } from "../../constants/config";
import { supabase, uniqueTopicSuffix } from "../../lib/supabase";
import { useSupportContacts } from "../../lib/supportContacts";
import { haversineKm, fmtDist } from "../../lib/geo";
import { ANSWER_REQUEST, apiFetch, POLL_REQUEST, withTimeout } from "../../constants/api";
import { getSession } from "../../session";
import { startBackgroundLocationTracking, stopBackgroundLocationTracking } from "../../lib/backgroundLocationTask";
import { restoreRiderRealtimeSession } from "../../lib/riderRealtimeAuth";
import { fetchUnreadNotificationsShared } from "../../lib/unreadNotificationsCache";
import { useRiderOrderPolling } from "../../lib/useRiderOrderPolling";
import { useSmartPoll } from "../../lib/useSmartPoll";
import { fetchRiderProfileShared } from "../../lib/riderVerification";
import { sendRiderLocation } from "../../lib/locationSender";
import { ONLINE_RECHECK_MS, onlineToggleProgressText, setRiderOnline, type OnlineToggleStage } from "../../lib/riderOnline";
import { acceptOutcome } from "../../lib/orderAnswerRules";
import LocationPermissionModal from "../../components/LocationPermissionModal";
import { callNumber } from "../../lib/openLink";
import { openDelivery, openScreen, openTapTarget, resetTo } from "../../lib/navigation";
import { onDemoOrdersChanged } from "../../lib/devTools";
import {
  onOfferPush,
  getOrderAlertPermission,
  requestOrderAlertPermission,
  type OrderAlertPermission,
} from "../../lib/orderRing";
import { registerForOrderPushes } from "../../lib/pushRegistration";
import { useOfferRingHandoff } from "../../lib/useOfferRingHandoff";
import { setOfferCount } from "../../lib/offerBadge";
import { onPendingOfferTap, takePendingOfferTap } from "../../lib/offerRingAlert";
import {
  IGNORED_OFFERS_KEY,
  OFFER_TAP_TTL_MS,
  resolveOfferTap,
  type OfferTap,
  type RingOffer,
} from "../../lib/offerAlertRules";
import { useAlertSetupCard } from "../../lib/alertSetup";

// "Ignore" is a soft, personal, this-device-only dismissal — not a real
// business-level rejection (other riders still see the offer, and it still
// re-expires/reassigns server-side on its own timeout). So it belongs in
// AsyncStorage, not a driver_order_offers status column, which would risk
// colliding with the real accept/expire/reassign state machine there.
// IGNORED_OFFERS_KEY (lib/offerAlertRules.ts) is shared with Ignore on the
// ringing alert, which adds to the same list from the background.
// The rider's answer to the background-location disclosure
// (components/LocationPermissionModal.tsx): "accepted" or "declined". _v2
// because the disclosure was rewritten for Google Play's policy — riders who
// only saw the old text and never allowed background location see the new
// one once.
const LOCATION_DISCLOSURE_KEY = "rider_location_disclosure_v2";
// Going online sends a fresh GPS fix first. A slow GPS used to hold the
// toggle spinner with no limit; after this the last known fix is sent instead.
const GPS_FIX_TIMEOUT_MS = 10_000;

type OfferStoreItem = {
  product_name: string;
  quantity: number;
  unit: string | null;
};

type OfferStore = {
  store_id: string;
  sequence_number: number;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  phone?: string | null;
  item_count?: number;
  items?: OfferStoreItem[];
};

type Offer = {
  offer_id: string;
  order_id: string;
  order_code: string;
  total_amount: number;
  delivery_address: string;
  customer_lat: number;
  customer_lng: number;
  placed_at: string;
  store_count: number;
  stores: OfferStore[];
};

type ActiveOrder = {
  id: string;
  order_code: string;
  status: string;
  total_amount: number;
  delivery_address: string;
  placed_at: string;
};

/**
 * Stop a GPS watcher without letting a failure escape. These calls sit in
 * effect cleanups, where a throw takes down the whole screen: expo-location's
 * web build throws from remove(), so leaving Home while online (logout,
 * session expiry) landed on the crash screen there.
 */
function removeLocationWatch(sub: Location.LocationSubscription | null): void {
  try {
    sub?.remove();
  } catch (err) {
    console.warn("[home] stopping the location watch failed:", err);
  }
}

function formatTime(dateStr: string) {
  const d = new Date(dateStr);
  return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
}

export default function HomeScreen() {
  // The weather banner folds as the list scrolls (components/weather).
  const scrollY = useRef(new Animated.Value(0)).current;
  // One native-driven handler for the screen's life (a new one per render re-attaches it).
  const onScroll = useMemo(() => Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: true }), [scrollY]);
  const banner = useWeatherBannerMetrics();
  const [isOnline, setIsOnline] = useState(false);
  const [driverStatus, setDriverStatus] = useState<string>("");
  // Mirrors lib/riderVerification.ts's isRiderVerified() precedence
  // (is_approved is the backend source of truth; status=active is also
  // accepted) instead of trusting status alone — status and is_approved are
  // normally kept in lockstep by every known mutation path (admin
  // revoke, demoteRiderIfDocsIncomplete), but this is a second, independent
  // check rather than relying on that always staying true forever. Defaults
  // true; until the first profile fetch below sets the real value,
  // driverStatus is "" so canGoOnline is false anyway.
  const [isApproved, setIsApproved] = useState(true);
  const [toggling, setToggling] = useState(false);
  // Synchronous guard, same reason as acceptingRef below: two taps on Go
  // Online in one frame both passed the `toggling` state check and sent the
  // status change twice.
  const togglingRef = useRef(false);
  // The value being asked for while a toggle runs. isOnline itself changes
  // only once the server confirms: GPS, the background task and the offers
  // poll all key on it, and the old optimistic flip ran them (or stopped
  // them) for a change that then failed.
  const [pendingOnline, setPendingOnline] = useState<boolean | null>(null);
  const [toggleStage, setToggleStage] = useState<OnlineToggleStage | null>(null);
  // Reads the status again a little after an unconfirmed toggle (a change
  // that lands late). Cleared on unmount.
  const onlineRecheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [activeOrder, setActiveOrder] = useState<ActiveOrder | null>(null);
  // Effects key on this, not on the object, which every poll replaces.
  const hasActiveOrder = !!activeOrder;
  const [accepting, setAccepting] = useState<string | null>(null);
  // Synchronous in-flight guard: `accepting` state only disables the button
  // after React commits the re-render, so a fast double-tap can fire
  // handleAcceptOffer twice before that happens. A ref updates immediately.
  const acceptingRef = useRef(false);
  const [ignoredOfferIds, setIgnoredOfferIds] = useState<Set<string>>(new Set());
  const [showLocationPermissionModal, setShowLocationPermissionModal] = useState(false);
  // null = not known (not checked yet, or the platform can't say).
  const [backgroundLocationGranted, setBackgroundLocationGranted] = useState<boolean | null>(null);
  const [alertPermission, setAlertPermission] = useState<OrderAlertPermission | null>(null);
  const alertsWereOffRef = useRef(false);
  // Guards the persist effect below from firing (and overwriting real
  // storage with an empty set) before the initial AsyncStorage read below
  // has actually completed.
  const ignoredOffersLoadedRef = useRef(false);
  // Both polls previously swallowed every failure into an empty catch {},
  // so a rider online during a degraded-but-reachable backend saw the exact
  // same "No orders right now" as someone genuinely idle, with no way to
  // tell them apart. Tracked with refs (not state) so a single transient
  // blip doesn't re-render/flicker a warning — only shown after 2
  // consecutive failures on either poll.
  const consecutiveOffersFailuresRef = useRef(0);
  const consecutiveActiveOrderFailuresRef = useRef(0);
  const [pollingDegraded, setPollingDegraded] = useState(false);
  const [token, setToken] = useState("");
  // For the order fetches: an answer for a token that is no longer the
  // session's (signed out, another rider) is dropped.
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // Each offers / active-order fetch takes a number; an answer older than
  // one already shown is dropped (poll, Realtime, push and accept all fetch,
  // and a slow early answer could otherwise bring back a dead card).
  const offersSeqRef = useRef({ next: 0, shown: 0 });
  const activeSeqRef = useRef({ next: 0, shown: 0 });
  const supportContacts = useSupportContacts(token);
  const [userName, setUserName] = useState("");
  const [driverPos, setDriverPos] = useState<{ lat: number; lng: number } | null>(null);
  const [verifiedBanner, setVerifiedBanner] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const verifiedBannerAnim = useRef(new Animated.Value(0)).current;
  const isFocused = useIsFocused();

  const visibleOffers = useMemo(
    () => offers.filter((o) => !ignoredOfferIds.has(o.offer_id)),
    [offers, ignoredOfferIds]
  );

  // Deliberately stricter than isRiderVerified() (which accepts EITHER
  // is_approved===true OR status==="active" alone) — this requires BOTH,
  // since status and is_approved are normally kept in lockstep by every
  // known mutation path (admin revoke, demoteRiderIfDocsIncomplete) and an
  // AND is the safer default for gating a live, order-accepting action. See
  // the isApproved state declaration above for why this second check exists.
  const canGoOnline = driverStatus === "active" && isApproved;

  const locationSub = useRef<Location.LocationSubscription | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const realtimeChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const statusRealtimeChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const reduceMotion = useReduceMotion();

  // The online dot breathes; held still with the phone's "Reduce motion" on.
  useEffect(() => {
    if (isOnline && !reduceMotion) {
      const pulse = Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 1.4, duration: 800, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 800, useNativeDriver: true }),
        ])
      );
      pulse.start();
      return () => {
        pulse.stop();
        pulseAnim.setValue(1);
      };
    }
  }, [isOnline, reduceMotion, pulseAnim]);

  // Restore this device's previously-ignored offer ids so a dismissed offer
  // doesn't reappear after an app restart (previously this state was
  // in-memory only and reset every launch).
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(IGNORED_OFFERS_KEY);
        if (raw) {
          const ids: string[] = JSON.parse(raw);
          if (Array.isArray(ids)) setIgnoredOfferIds(new Set(ids));
        }
      } catch {
        // Malformed or unreadable storage — fall back to an empty set
      } finally {
        ignoredOffersLoadedRef.current = true;
      }
    })();
  }, []);

  useEffect(() => {
    if (!ignoredOffersLoadedRef.current) return;
    AsyncStorage.setItem(IGNORED_OFFERS_KEY, JSON.stringify([...ignoredOfferIds])).catch(() => {
      // Non-critical — worst case an ignored offer reappears after restart
    });
  }, [ignoredOfferIds]);

  const fetchUnreadCount = useCallback(async () => {
    if (!token) return;
    try {
      // Shared with useProfileChangeOutcomeGate.ts's own poll of the same
      // endpoint (short-TTL de-duped cache — see unreadNotificationsCache.ts)
      // so this tab's 30s badge poll and that root-layout 20s poll don't both
      // hit the backend independently when their ticks land close together.
      const data = await fetchUnreadNotificationsShared(token);
      setUnreadNotifications(Array.isArray(data) ? data.length : 0);
    } catch {
      // Non-critical — leave the badge count as-is on failure
    }
  }, [token]);

  // Refetch the instant this tab regains focus — e.g. coming back from the
  // notifications screen after "mark all read". Without this the badge only
  // updated on the next 30s poll tick, so it looked stuck/broken for up to
  // half a minute after clearing every notification.
  useFocusEffect(
    useCallback(() => {
      fetchUnreadCount();
    }, [fetchUnreadCount])
  );

  // Badge poll, only while Home is on screen and the app is in the foreground
  // (the focus effect above fetches on mount, on return and on a new token).
  // It kept polling under the delivery screen before.
  useSmartPoll(fetchUnreadCount, { intervalMs: 30_000, enabled: !!token && isFocused });

  // Synchronous guard against overlapping calls — requestBackgroundPermissionsAsync
  // routes to the OS Settings app on Android 11+, which backgrounds this app and
  // fires an AppState 'active' event on return. That used to unmount/remount the
  // whole (tabs) tree (see useRiderVerificationGate.ts's matching fix) and re-run
  // this component's mount effect, which could call this function again while the
  // original call was still awaiting the OS response — expo-location rejects a
  // second concurrent permission request ("Different authorization request is
  // already in progress"), and with no try/catch anywhere in this chain that
  // surfaced as an unhandled-rejection crash right after granting "Allow all the
  // time". State (not a ref) isn't used here since nothing needs to re-render off it.
  const requestingLocationPermissionRef = useRef(false);

  // What the two banners on Home are based on. Re-read whenever the app
  // comes back to the front, because both are changed in the system Settings.
  const refreshPermissionState = useCallback(async () => {
    const bg = await Location.getBackgroundPermissionsAsync().catch(() => null);
    setBackgroundLocationGranted(bg ? bg.status === "granted" : null);
    const alerts = await getOrderAlertPermission();
    setAlertPermission(alerts);
    if (alerts?.granted && alertsWereOffRef.current) {
      // Turned on in Settings since we last looked: the push token was never
      // sent for this login, so send it now.
      registerForOrderPushes({ prompt: false }).catch(() => {});
    }
    alertsWereOffRef.current = alerts ? !alerts.granted : false;
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshPermissionState();
    });
    return () => sub.remove();
  }, [refreshPermissionState]);

  // Called ONLY from the disclosure's "Allow location access" button. Google
  // Play requires the in-app disclosure to come directly before the system's
  // background-location request, every time — so nothing else in the app may
  // call requestBackgroundPermissionsAsync.
  const requestLocationPermissions = useCallback(async () => {
    if (requestingLocationPermissionRef.current) return;
    requestingLocationPermissionRef.current = true;
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== "granted") {
        Alert.alert("Permission needed", "Location permission is required.");
        return;
      }
      // Requested only after foreground is already granted, and separately
      // from it (Android 11+ refuses to ask for both at once). Denial isn't
      // fatal: foreground tracking still works while the app is open, this
      // only unlocks tracking while backgrounded.
      const bg = await Location.requestBackgroundPermissionsAsync();
      if (bg.status !== "granted" && !bg.canAskAgain) {
        // Refused before: Android no longer shows its own screen.
        Alert.alert(
          "Allow all the time",
          'To keep sharing your location during a delivery, open Settings → Permissions → Location and choose "Allow all the time".',
          [
            { text: "Not now", style: "cancel" },
            { text: "Open Settings", onPress: () => void Linking.openSettings().catch(() => {}) },
          ]
        );
      }
    } catch (err) {
      console.warn("[home] requestLocationPermissions failed:", err);
    } finally {
      requestingLocationPermissionRef.current = false;
      void refreshPermissionState();
    }
  }, [refreshPermissionState]);

  const handleLocationModalAllow = useCallback(async () => {
    setShowLocationPermissionModal(false);
    // Awaited (previously fire-and-forget) — a remount racing this write
    // (see the AppState fix above) could otherwise still read the answer as
    // missing and show the disclosure again right after the rider already
    // went through it and the OS dialog.
    await AsyncStorage.setItem(LOCATION_DISCLOSURE_KEY, "accepted").catch(() => {});
    requestLocationPermissions();
  }, [requestLocationPermissions]);

  // "Not now" or the back button: remembered, and no permission is requested.
  // The banner on Home lets the rider open the disclosure again later.
  const handleLocationModalDecline = useCallback(() => {
    setShowLocationPermissionModal(false);
    AsyncStorage.setItem(LOCATION_DISCLOSURE_KEY, "declined").catch(() => {});
  }, []);

  const handleEnableAlerts = useCallback(async () => {
    const current = await getOrderAlertPermission();
    if (current?.granted) {
      setAlertPermission(current);
      return;
    }
    // Android only shows its dialog while it may still ask; after that the
    // switch lives in Settings.
    const result = current?.canAskAgain ? await requestOrderAlertPermission() : null;
    if (result?.granted) {
      setAlertPermission(result);
      alertsWereOffRef.current = false;
      registerForOrderPushes({ prompt: false }).catch(() => {});
      return;
    }
    Linking.openSettings().catch(() => {});
  }, []);

  // True when the last profile fetch failed. Without it a failed fetch left
  // driverStatus "" — Switch disabled, no "Go Online" button, no message and
  // nothing ever retried: a healthy-looking "You're Offline" card the rider
  // could do nothing with.
  const [profileError, setProfileError] = useState(false);
  // Shared with the status poll and the verification gate (one request when
  // they ask together). `fresh` (pull to refresh, Retry) never reuses an
  // answer that was already on its way.
  const fetchProfile = useCallback(async (t: string, fresh = false) => {
    try {
      const profile = await fetchRiderProfileShared(t, fresh ? { startedAfter: Date.now() } : undefined);
      if (!profile) throw new Error("No profile in the answer");
      setIsOnline(!!profile.is_online);
      setDriverStatus(profile.status ?? "");
      setIsApproved(profile.is_approved !== false);
      setProfileError(false);
    } catch {
      setProfileError(true);
    }
  }, []);

  useEffect(() => {
    (async () => {
      const session = await getSession();
      if (!session?.token) {
        setLoading(false);
        resetTo("/phone");
        return;
      }
      setToken(session.token);
      setUserName(session.user?.name || "");
      // Paint now and let the account status fill in: the whole tab used to
      // wait on the profile request, after the splash and the tabs gate had
      // each waited on the network already. The status card says "Checking
      // your status…" meanwhile, and Go Online stays hidden until it is known.
      setLoading(false);

      await fetchProfile(session.token);

      // The background-location disclosure, shown until the rider answers
      // it — and not at all once "Allow all the time" is already granted.
      // Riders only ever reach this screen once verified
      // (resolveAuthenticatedRoute gates it), so this is their first Home
      // visit. Runs AFTER first paint: previously the whole Home tab sat on
      // a spinner until the rider answered the OS permission dialogs.
      //
      // Nothing here asks the OS for location by itself. It used to
      // re-request (foreground AND background) on every later visit when
      // permission was missing, with no disclosure in front of it — which
      // is what Google Play's policy forbids.
      const answered = await AsyncStorage.getItem(LOCATION_DISCLOSURE_KEY).catch(() => null);
      const bg = await Location.getBackgroundPermissionsAsync().catch(() => null);
      if (!answered && bg && bg.status !== "granted") setShowLocationPermissionModal(true);
      void refreshPermissionState();
    })();

    return () => {
      removeLocationWatch(locationSub.current);
      // The offers poll interval is cleared by useRiderOrderPolling's own cleanup.
      if (heartbeatRef.current) clearInterval(heartbeatRef.current);
      if (onlineRecheckRef.current) clearTimeout(onlineRecheckRef.current);
    };
  }, [refreshPermissionState, fetchProfile]);

  // Mirrors driverStatus for the realtime handler below, which is set up
  // once per token (not re-subscribed on every status change) and so needs
  // a way to read the *current* status without closing over a stale one.
  const driverStatusRef = useRef(driverStatus);
  useEffect(() => {
    driverStatusRef.current = driverStatus;
  }, [driverStatus]);

  const applyActiveStatus = useCallback(() => {
    setDriverStatus("active");
    setVerifiedBanner(true);
    Animated.sequence([
      Animated.timing(verifiedBannerAnim, { toValue: 1, duration: 350, useNativeDriver: true }),
      Animated.delay(4000),
      Animated.timing(verifiedBannerAnim, { toValue: 0, duration: 350, useNativeDriver: true }),
    ]).start(() => setVerifiedBanner(false));
  }, [verifiedBannerAnim]);

  // Applies a fresh status/is_approved pair from either the poll below or
  // the realtime subscription. Keeping is_approved live *after* the rider
  // goes active (not just during the pre-active poll) closes a gap where
  // canGoOnline could stay stale-true if an admin ever revoked approval on
  // an already-active rider — no known mutation path does that today, but
  // this makes the screen correct if one ever does, at effectively zero
  // ongoing cost since it rides the realtime subscription that's already
  // open rather than adding new polling.
  const applyProfileUpdate = useCallback(
    (newStatus: string, newIsApproved: boolean | undefined) => {
      setIsApproved(newIsApproved !== false);
      if (newStatus === "active" && driverStatusRef.current !== "active") {
        applyActiveStatus();
      } else if (newStatus && newStatus !== driverStatusRef.current) {
        setDriverStatus(newStatus);
      }
    },
    [applyActiveStatus]
  );

  // Poll the account status: every 10 s while it is anything other than active
  // (pending_verification -> active when approved, suspended/offboarded ->
  // active when reinstated), and every 60 s while active, so a suspension
  // reaches an app that stays open. The realtime channel in the next effect
  // never fires: delivery_partners is not in the realtime publication, and
  // adding it would stream every location ping (each one writes last_seen).
  // It used to be trusted alone once active, so a suspended rider's app kept
  // showing them active until restarted (B8, near-and-now docs/bug-register-2026-12.md).
  //
  // One request at a time (useSmartPoll skips a tick while the last one
  // waits), paused in the background, and shared with the verification gate's
  // profile read when their ticks land together.
  const checkVerification = useCallback(async () => {
    if (!token) return;
    try {
      const profile = await fetchRiderProfileShared(token);
      if (profile) applyProfileUpdate(profile.status ?? "", profile.is_approved ?? undefined);
    } catch {}
  }, [token, applyProfileUpdate]);
  useSmartPoll(checkVerification, {
    intervalMs: driverStatus === "active" ? 60_000 : 10_000,
    enabled: !!driverStatus && !!token,
  });

  // Realtime: near-instant notice the moment an admin changes this rider's
  // status or approval, whether or not they're currently active — subscribed
  // once per token (not torn down/rebuilt on every status change, unlike the
  // poll above) since it's push-based and cheap to leave open indefinitely.
  // Needs a real Supabase Auth session, since Realtime's RLS check only ever
  // evaluates auth.uid() — this app's own custom phone-OTP login never
  // populates that, so the backend mints a narrowly-scoped bridge session at
  // login solely for this (see riderAuthBridge.service.ts /
  // partner_own_record RLS policy). If that mint failed, session.supabaseSession
  // is simply absent and this is skipped — the poll above still covers the
  // pre-active case; a rider without a bridge session who goes on to have
  // approval revoked while already active won't find out until they
  // background/foreground or remount this screen, same as before this fix.
  useEffect(() => {
    if (!token) return;

    let cancelled = false;
    restoreRiderRealtimeSession(supabase).then((driverUserId) => {
      if (cancelled || !driverUserId) return;

      statusRealtimeChannelRef.current = supabase
        .channel(`rider-status:${driverUserId}:${uniqueTopicSuffix()}`)
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "delivery_partners",
            filter: `user_id=eq.${driverUserId}`,
          },
          (payload) => {
            const row = payload.new as { status?: string; is_approved?: boolean };
            applyProfileUpdate(row?.status ?? "", row?.is_approved);
          }
        )
        .subscribe();
    });

    return () => {
      cancelled = true;
      if (statusRealtimeChannelRef.current) void supabase.removeChannel(statusRealtimeChannelRef.current);
      statusRealtimeChannelRef.current = null;
    };
  }, [token, applyProfileUpdate]);

  // timestamp is the GPS fix's own capture time (ms since epoch), not when
  // it's sent — lets the backend reject a stale cached fix even though it
  // would otherwise look "fresh" via driver_locations.updated_at (server
  // receipt time). See deliveryPartner.controller.ts's updateLocation.
  const sendLocation = useCallback(async (lat: number, lng: number, heading: number | null, speed: number | null, accuracy: number | null, timestamp: number | null) => {
    if (!token) return;
    // One POST open at a time; while it waits a newer fix replaces the queued
    // one (lib/locationSender.ts). Never rejects.
    await sendRiderLocation(token, { latitude: lat, longitude: lng, heading, speed, accuracy, timestamp });
  }, [token]);

  // Send last known location — used by heartbeat and AppState foreground handler
  const sendLastKnownLocation = useCallback(async () => {
    try {
      const loc = await Location.getLastKnownPositionAsync();
      if (loc) {
        sendLocation(loc.coords.latitude, loc.coords.longitude, loc.coords.heading ?? null, loc.coords.speed ?? null, loc.coords.accuracy ?? null, loc.timestamp ?? null);
      }
    } catch {}
  }, [sendLocation]);

  useEffect(() => {
    if (!isOnline || !token) {
      removeLocationWatch(locationSub.current);
      locationSub.current = null;
      if (heartbeatRef.current) { clearInterval(heartbeatRef.current); heartbeatRef.current = null; }
      return;
    }

    // If this effect is cleaned up while the awaits below are in flight
    // (fast online→offline toggle, or the setIsOnline rollback in
    // handleToggle), the subscription would otherwise arrive AFTER cleanup
    // ran and be stored for an offline rider — GPS at High accuracy and
    // location POSTs would keep running until the effect next re-ran.
    let cancelled = false;
    (async () => {
      try {
        // A rider can flip "Go Online" without foreground location
        // permission ever having been granted (dismissed the in-app modal,
        // denied the OS prompt, or revoked it later in Settings) —
        // watchPositionAsync throws when not authorized. This call was
        // unguarded here even though the byte-for-byte identical call in
        // app/delivery/[orderId].tsx was already fixed the same way after a
        // real crash report. Found 2026-08-26 during a crash-risk audit.
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== "granted" || cancelled) return;
        const sub = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.High, distanceInterval: 50, timeInterval: 10000 },
          (loc) => {
            setDriverPos({ lat: loc.coords.latitude, lng: loc.coords.longitude });
            sendLocation(loc.coords.latitude, loc.coords.longitude, loc.coords.heading ?? null, loc.coords.speed ?? null, loc.coords.accuracy ?? null, loc.timestamp ?? null);
          }
        );
        if (cancelled) {
          removeLocationWatch(sub);
          return;
        }
        locationSub.current = sub;
      } catch (err) {
        // Non-fatal — degrade gracefully (no live position sent) instead of
        // crashing the JS thread while the rider is online.
        console.warn("[home] location watch failed:", err);
      }
    })();

    // Heartbeat: re-send last known position every 60 s so the dispatch system
    // keeps seeing this driver even when they're stationary.
    heartbeatRef.current = setInterval(sendLastKnownLocation, 60000);

    return () => {
      cancelled = true;
      removeLocationWatch(locationSub.current);
      locationSub.current = null;
      if (heartbeatRef.current) { clearInterval(heartbeatRef.current); heartbeatRef.current = null; }
    };
  }, [isOnline, token, sendLocation, sendLastKnownLocation]);

  // A single combined "is polling actually working" flag, recomputed after
  // every attempt on either poll — 2 consecutive failures on either one
  // marks it degraded; a single success on either clears it, since one
  // working poll means the backend is reachable, not that both endpoints
  // failed.
  const updatePollingDegraded = useCallback(() => {
    setPollingDegraded(
      consecutiveOffersFailuresRef.current >= 2 || consecutiveActiveOrderFailuresRef.current >= 2
    );
  }, []);

  const fetchOffers = useCallback(async () => {
    if (!token) return;
    const seq = ++offersSeqRef.current.next;
    try {
      // Poll profile: 12 s, no second wait after a timeout (the next cycle
      // retries), and 30 s on a link that keeps timing out so offers still
      // arrive on a slow but working network.
      const res = await apiFetch<{ success: boolean; offers: Offer[] }>(
        "/delivery-partner/available-orders",
        { ...POLL_REQUEST },
        token
      );
      consecutiveOffersFailuresRef.current = 0;
      updatePollingDegraded();
      // Older than an answer already shown, or for a login that has ended.
      if (seq < offersSeqRef.current.shown || tokenRef.current !== token) return;
      offersSeqRef.current.shown = seq;
      if (res.success) {
        setIgnoredOfferIds((prev) => {
          // Prune stale ignored IDs (offers that are no longer in the server
          // list). Skip when the response is empty: a transient empty page
          // (e.g. offers filtered while a status PATCH is in flight) wiped
          // the whole set and resurrected dismissed offers on the next poll.
          const serverOffers = res.offers || [];
          if (serverOffers.length === 0 || prev.size === 0) return prev;
          const serverIds = new Set(serverOffers.map((o) => o.offer_id));
          const pruned = new Set([...prev].filter((id) => serverIds.has(id)));
          return pruned.size === prev.size ? prev : pruned;
        });
        setOffers(res.offers || []);
      }
    } catch {
      consecutiveOffersFailuresRef.current++;
      updatePollingDegraded();
    }
  }, [token, updatePollingDegraded]);

  // Returns the active order it read (null: none), or undefined when the read
  // failed: the accept handler decides from it whether a lost accept went through.
  const fetchActiveOrder = useCallback(async (): Promise<ActiveOrder | null | undefined> => {
    if (!token) return undefined;
    const seq = ++activeSeqRef.current.next;
    try {
      const res = await apiFetch<{ success: boolean; orders: ActiveOrder[] }>(
        "/delivery-partner/orders?status=active",
        { ...POLL_REQUEST },
        token
      );
      consecutiveActiveOrderFailuresRef.current = 0;
      updatePollingDegraded();
      if (!res.success) return undefined;
      const current = res.orders?.[0] ?? null;
      if (seq >= activeSeqRef.current.shown && tokenRef.current === token) {
        activeSeqRef.current.shown = seq;
        setActiveOrder(current);
      }
      return current;
    } catch {
      consecutiveActiveOrderFailuresRef.current++;
      updatePollingDegraded();
      return undefined;
    }
  }, [token, updatePollingDegraded]);

  // While online, hand location tracking off to the background TaskManager
  // task the moment the app leaves the foreground, and take it back when it
  // returns — foreground already tracks via watchPositionAsync (for the live
  // map + immediate sends), and running both at once would just double-send.
  // This is the actual fix for the "Always" permission being requested but
  // never used: previously foreground-only watchPositionAsync + a JS
  // setInterval heartbeat both froze the moment the app was backgrounded or
  // the phone locked, so a locked-screen rider mid-delivery went stale in
  // driver_locations. startBackgroundLocationTracking is a no-op if the
  // rider never granted "Always" — falls back to the pre-existing
  // foreground-only behavior with no crash or extra prompt.
  // Set from useRiderOrderPolling below (declared later in this component).
  const refreshOffersRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!isOnline || !token) {
      stopBackgroundLocationTracking().catch(() => {});
      return;
    }

    const handleAppState = (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        stopBackgroundLocationTracking().catch(() => {});
        sendLastKnownLocation();
        // Through the offers poll's guard, so it never opens a second
        // request next to one the poll has pending.
        refreshOffersRef.current();
      } else if (nextState === 'background') {
        startBackgroundLocationTracking().catch(() => {});
      }
    };

    const sub = AppState.addEventListener('change', handleAppState);
    return () => {
      sub.remove();
      stopBackgroundLocationTracking().catch(() => {});
    };
  }, [isOnline, token, sendLastKnownLocation]);

  // Active-order + offers polling (lib/useRiderOrderPolling.ts). It used to be
  // one effect here that depended on the activeOrder object, which every poll
  // replaces, so it re-ran and re-fetched after every response.
  const clearOffers = useCallback(() => setOffers([]), []);
  const { refreshOffers, refreshActiveOrder } = useRiderOrderPolling({
    token,
    isOnline,
    activeOrder,
    fetchActiveOrder,
    fetchOffers,
    clearOffers,
    offersPollRef: pollRef,
  });
  refreshOffersRef.current = refreshOffers;

  // Realtime subscription: fire fetchOffers the instant a new offer row lands
  // in driver_order_offers for this driver — no waiting for the next poll cycle.
  useEffect(() => {
    if (!isOnline || !token || hasActiveOrder) {
      if (realtimeChannelRef.current) void supabase.removeChannel(realtimeChannelRef.current);
      realtimeChannelRef.current = null;
      return;
    }

    // Needs a real Supabase Auth session, same reason as the rider-status
    // effect above: driver_order_offers' RLS policy scopes each driver to
    // their own rows via auth.uid() (migration 20260915000000), so without
    // restoring the bridge session first, this client's auth.uid() would be
    // NULL and the subscription would silently receive nothing. `cancelled`
    // guards against isOnline flipping false again (or the effect re-running
    // for another dep) while this await is in flight — without it, a channel
    // created after cancellation was orphaned: subscribed and live, but
    // never assigned anywhere the cleanup below could find and unsubscribe it.
    let cancelled = false;
    restoreRiderRealtimeSession(supabase).then((driverId) => {
      if (cancelled || !driverId) return;

      realtimeChannelRef.current = supabase
        .channel(`offers:${driverId}:${uniqueTopicSuffix()}`)
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "driver_order_offers",
            filter: `driver_id=eq.${driverId}`,
          },
          () => {
            // New offer just inserted — fetch immediately
            fetchOffers();
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          }
        )
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "driver_order_offers",
            filter: `driver_id=eq.${driverId}`,
          },
          (payload) => {
            // Another driver won the order (or this one expired for another reason)
            // — drop it from the list immediately instead of waiting up to 15s for
            // the next poll, so a driver can't tap Accept on an order that's gone.
            const updated = payload.new as { id: string; status: string };
            if (updated.status !== "pending") {
              setOffers((prev) => prev.filter((o) => o.offer_id !== updated.id));
            }
          }
        )
        .subscribe();
    });

    return () => {
      cancelled = true;
      if (realtimeChannelRef.current) void supabase.removeChannel(realtimeChannelRef.current);
      realtimeChannelRef.current = null;
    };
  }, [isOnline, token, fetchOffers, hasActiveOrder]);

  // Developer tools (lib/devTools.ts): a demo order has no Realtime row to
  // announce it, so refetch the moment one appears, is accepted or ends
  // (answered by the demo interceptor, no network). The tools' "Refresh"
  // sends real requests, so it goes through the polls' guards: no second
  // request next to a pending poll whose older answer could land last. Fires
  // only while the tools are unlocked on this phone.
  useEffect(
    () =>
      onDemoOrdersChanged((change) => {
        if (change === "refresh") {
          refreshActiveOrder();
          if (isOnline) refreshOffersRef.current();
          return;
        }
        fetchActiveOrder();
        if (isOnline) fetchOffers();
      }),
    [isOnline, fetchOffers, fetchActiveOrder, refreshActiveOrder]
  );

  // A request's push landed while the app is open: show it now.
  useEffect(() => onOfferPush(() => void fetchOffers()), [fetchOffers]);

  // The order ring (lib/orderRing.ts): repeats from the moment a request is
  // waiting until the rider accepts or ignores it, or it is taken or expires.
  // It stops the instant Accept is tapped rather than when the server
  // answers; if accepting fails and the request is still there, it resumes.
  // On screen that is the in-app ring; off screen (phone locked, another
  // app) the ringing notification on the lock screen, handed over by
  // lib/useOfferRingHandoff.ts.
  const shouldRing = isOnline && !hasActiveOrder && visibleOffers.length > 0 && !accepting;
  const ringOffers = useMemo<RingOffer[]>(() => {
    if (!shouldRing) return [];
    return visibleOffers.map((o) => {
      const first = o.stores?.[0];
      return {
        offer_id: o.offer_id,
        order_id: o.order_id,
        order_code: o.order_code,
        total_amount: o.total_amount,
        store_count: o.store_count,
        stores: o.stores,
        distance:
          driverPos && first ? fmtDist(haversineKm(driverPos.lat, driverPos.lng, first.latitude, first.longitude)) : null,
      };
    });
  }, [shouldRing, visibleOffers, driverPos]);
  useOfferRingHandoff(ringOffers);

  // The Home tab's badge: Home keeps ringing under the other tabs, and they
  // said nothing about why (lib/offerBadge.ts).
  useEffect(() => {
    setOfferCount(ringOffers.length);
  }, [ringOffers.length]);
  useEffect(() => () => setOfferCount(0), []);

  // Offers that left the server list after they were seen (answered, taken,
  // expired, or the rider went offline): an Accept tapped on the ring for one
  // of them is dropped at once instead of waiting out its 90 s.
  const seenOfferIdsRef = useRef(new Set<string>());
  const goneOfferIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const current = new Set(offers.map((o) => o.offer_id));
    seenOfferIdsRef.current.forEach((id) => {
      if (!current.has(id)) goneOfferIdsRef.current.add(id);
    });
    seenOfferIdsRef.current = current;
  }, [offers]);

  // A press on the ringing alert (lib/offerRingAlert.ts). Ignore hides that
  // offer here as well (the alert already saved it); a tap or Accept brings
  // Home forward, where the request is, and Accept is applied below to the
  // offer that rang, never to another one.
  const [offerTap, setOfferTap] = useState<OfferTap | null>(null);
  useEffect(() => {
    const pull = () => {
      const tap = takePendingOfferTap();
      if (!tap) return;
      if (tap.action === "ignore") {
        const id = tap.offerId;
        if (id) setIgnoredOfferIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
        return;
      }
      openTapTarget({ kind: "home" });
      setOfferTap(tap);
    };
    pull();
    return onPendingOfferTap(pull);
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    // Not awaited: a slow weather service must not hold the spinner (or the offers) up.
    void refreshWeather(true);
    await Promise.all([fetchOffers(), fetchActiveOrder(), token ? fetchProfile(token, true) : Promise.resolve()]);
    setRefreshing(false);
  };

  const handleToggle = async (value: boolean) => {
    if (togglingRef.current) return;
    // Only going ONLINE requires an active/approved profile. Going offline
    // must always be allowed — otherwise a rider whose approval is revoked
    // while online is stuck "Online" with GPS, heartbeat and the background
    // task running and no UI to stop them.
    if (value && !canGoOnline) return;
    // Going offline mid-delivery used to silently tear down GPS tracking (the
    // foreground watchPositionAsync effect and the background TaskManager task
    // are both keyed on isOnline alone) — freezing the customer's live tracking
    // map for the rest of a real, still-active delivery with zero warning.
    // Block it here instead: a rider can still stop receiving new offers by
    // completing the current delivery first, same as every other "closed for
    // business" gate in this app.
    if (!value && activeOrder) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      Alert.alert(
        "Active Delivery in Progress",
        "You can't go offline while you have an active delivery — this would stop your live location from reaching the customer. Complete or hand off this delivery first."
      );
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    togglingRef.current = true;
    if (onlineRecheckRef.current) {
      clearTimeout(onlineRecheckRef.current);
      onlineRecheckRef.current = null;
    }
    setPendingOnline(value);
    setToggleStage(null);
    setToggling(true);
    try {
      // Bounded attempts, then a read-back of the real status
      // (lib/riderOnlineRules.ts): about 27 s at worst, with progress text.
      const result = await setRiderOnline({ isOnline: value, token, onProgress: setToggleStage });
      if (result.ok) {
        setIsOnline(result.isOnline);
        if (value) {
          // Send current location immediately so the dispatch algorithm can see the rider.
          // Fall back to last known position if getCurrentPositionAsync fails (GPS off, etc.)
          try {
            const loc = await withTimeout(
              Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
              GPS_FIX_TIMEOUT_MS
            );
            setDriverPos({ lat: loc.coords.latitude, lng: loc.coords.longitude });
            await sendLocation(loc.coords.latitude, loc.coords.longitude, loc.coords.heading ?? null, loc.coords.speed ?? null, loc.coords.accuracy ?? null, loc.timestamp ?? null);
          } catch {
            await sendLastKnownLocation();
          }
          fetchOffers();
          fetchActiveOrder();
        }
        return;
      }
      // Show the status the server confirmed (not blindly the old one), and
      // say what happened: the switch used to flip back with only a buzz.
      if (result.isOnline !== null) setIsOnline(result.isOnline);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Alert.alert(value ? "Couldn't go online" : "Couldn't go offline", result.message);
      if (!result.refused) {
        // The change may still land after the read-back: look again shortly.
        const t = token;
        onlineRecheckRef.current = setTimeout(() => {
          onlineRecheckRef.current = null;
          if (!togglingRef.current) void fetchProfile(t, true);
        }, ONLINE_RECHECK_MS);
      }
    } finally {
      togglingRef.current = false;
      setToggling(false);
      setPendingOnline(null);
      setToggleStage(null);
    }
  };

  const handleAcceptOffer = async (offer: Offer) => {
    const offerId = offer.offer_id;
    if (acceptingRef.current) return;
    acceptingRef.current = true;
    // A tap buzz only; the success buzz waits for the server's yes (it used
    // to fire before the request, even for an accept that then failed).
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setAccepting(offerId);
    const openAccepted = (orderId: string) => {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setOffers([]);
      openDelivery(orderId);
    };
    try {
      const res = await apiFetch<{ result: string; order_id?: string }>(
        `/delivery-partner/offers/${offerId}/accept`,
        // Never re-sent; slow-link mode so a slow link still gets the answer.
        { method: "POST", ...ANSWER_REQUEST },
        token
      );
      if (res.result === "accepted" && res.order_id) {
        await fetchActiveOrder();
        openAccepted(res.order_id);
      }
    } catch (err: any) {
      // apiFetch throws (not returns) on any non-2xx response, with the
      // backend's JSON body spread onto the thrown Error — so the
      // "already_taken"/"driver_not_eligible" cases the backend returns as
      // 409/403 (deliveryPartner.controller.ts's acceptOffer) arrive here.
      //
      // Before any "failed" or "Too slow!", read the active order back: an
      // accept whose answer was lost may have gone through (the server keeps
      // working after the app stops waiting), and a repeat tap for it is
      // refused as already_taken / driver_not_eligible. One extra GET, on
      // failure only (lib/orderAnswerRules.ts).
      const current = await fetchActiveOrder();
      const outcome = acceptOutcome(err, current === undefined ? undefined : current?.id ?? null, offer.order_id);
      if (outcome === "accepted") {
        openAccepted(offer.order_id);
        return;
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      if (outcome === "taken") {
        Alert.alert("Too slow!", "Another driver accepted this order first.");
      } else if (outcome === "not_eligible") {
        Alert.alert("Can't accept", err?.error || "Go online to accept orders.");
      } else if (outcome === "gone") {
        // Order was cancelled (or the offer otherwise expired) after it was
        // broadcast to this rider — driver_order_offers has no guaranteed
        // cleanup on cancellation, so the card can still be sitting on
        // screen. The refetch below makes it actually disappear.
        Alert.alert("Order unavailable", err?.error || "This order is no longer available.");
      } else if (outcome === "unsure") {
        Alert.alert(
          "Couldn't confirm",
          `Couldn't confirm order #${offer.order_code} was accepted. If it is still shown here, tap Accept again.`
        );
      } else {
        const status = typeof err?.status === "number" ? err.status : 0;
        Alert.alert(
          "Couldn't accept",
          status >= 400 && status < 500 && err?.error ? err.error : "Failed to accept order. Please try again."
        );
      }
      // Every failure refreshes the list, so a dead card does not stay up.
      await fetchOffers();
    } finally {
      acceptingRef.current = false;
      setAccepting(null);
    }
  };

  // Accept tapped on the ringing alert: sent once its offer is on Home, with
  // the same guards and answers as the Accept button. Waits (up to
  // OFFER_TAP_TTL_MS) while the offers load after the app opened.
  const handleAcceptOfferRef = useRef(handleAcceptOffer);
  handleAcceptOfferRef.current = handleAcceptOffer;
  useEffect(() => {
    if (!offerTap || accepting) return;
    const decision = resolveOfferTap(offerTap, offers, goneOfferIdsRef.current);
    if (decision.kind === "wait") {
      const tap = offerTap;
      const timer = setTimeout(
        () => setOfferTap((cur) => (cur === tap ? { ...tap } : cur)),
        Math.max(0, tap.at + OFFER_TAP_TTL_MS - Date.now()) + 50
      );
      return () => clearTimeout(timer);
    }
    setOfferTap(null);
    if (decision.kind === "drop") {
      if (decision.reason === "gone" || decision.reason === "expired") {
        Alert.alert("Request no longer available", "Another rider took this order, or it was cancelled.");
      }
      return;
    }
    if (hasActiveOrder) return;
    void handleAcceptOfferRef.current(decision.offer);
  }, [offerTap, offers, accepting, hasActiveOrder]);

  const alertSetupCard = useAlertSetupCard();
  const statusText = toggling ? (pendingOnline ? "Going online…" : "Going offline…") : isOnline ? "Online" : "Offline";

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator color={Colors.accent} size="large" />
      </View>
    );
  }

  return (
    <>
      <LocationPermissionModal
        visible={showLocationPermissionModal}
        onAllow={handleLocationModalAllow}
        onDecline={handleLocationModalDecline}
      />
      {/* No top edge: the sky draws under the status bar, and the list
          scrolls under the banner, which folds to its weather strip. The bell
          and the online status sit on the sky. The header Switch is gone: the
          status card's Go Online / Go Offline buttons are the one control (it
          duplicated them, and its 125dp row clipped the name at 360dp). */}
      <SafeAreaView style={styles.safe} edges={["left", "right"]}>
      <WeatherBanner
        point={driverPos ? { latitude: driverPos.lat, longitude: driverPos.lng } : null}
        name={userName ? userName.split(" ")[0] : "Partner"}
        scrollY={scrollY}
        active={isFocused}
        actions={
          <>
            <SkyPill accessibilityLabel={`Status: ${statusText}`}>
              {toggling ? (
                <ActivityIndicator size="small" color={Sky.text} style={styles.statusSpinner} />
              ) : (
                <Animated.View
                  style={[
                    styles.statusDot,
                    {
                      backgroundColor: isOnline ? Sky.online : Sky.offline,
                      transform: [{ scale: isOnline ? pulseAnim : 1 }],
                    },
                  ]}
                />
              )}
              <Text style={styles.skyStatusLabel} numberOfLines={1}>
                {statusText}
              </Text>
            </SkyPill>
            <SkyButton
              // navigate with a tap guard: a double tap pushed two Inboxes.
              onPress={() => openScreen("/notifications")}
              accessibilityLabel={unreadNotifications > 0 ? `Notifications, ${unreadNotifications} unread` : "Notifications"}
            >
              <MaterialCommunityIcons name="bell-outline" size={22} color={Sky.text} />
              {unreadNotifications > 0 && (
                <View style={styles.bellBadge}>
                  <Text style={styles.bellBadgeText}>
                    {unreadNotifications > 9 ? "9+" : unreadNotifications}
                  </Text>
                </View>
              )}
            </SkyButton>
          </>
        }
      />
      <View style={styles.content}>
        <Animated.ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingTop: banner.height + Spacing.md }]}
          showsVerticalScrollIndicator={false}
          // Native-driven: folding the banner costs the JS thread nothing.
          onScroll={onScroll}
          scrollEventThrottle={16}
          // Settles with the banner open or folded, never half way; past the
          // fold the list scrolls freely.
          snapToOffsets={[0, banner.collapse]}
          snapToEnd={false}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handleRefresh}
              tintColor={Colors.accent}
              colors={[Colors.accent]}
              // Android: the spinner appears below the banner, not behind it.
              progressViewOffset={banner.height}
            />
          }
        >
          {profileError && !driverStatus && (
            <FadeInView>
              <TouchableOpacity
                style={styles.profileErrorBanner}
                onPress={() => token && fetchProfile(token, true)}
                activeOpacity={0.8}
                accessibilityRole="button"
              >
                <MaterialCommunityIcons name="wifi-alert" size={18} color={Colors.warningText} />
                <Text style={styles.profileErrorText}>
                  Couldn&apos;t load your account status. Tap to retry.
                </Text>
              </TouchableOpacity>
            </FadeInView>
          )}
          {alertPermission && !alertPermission.granted && (
            <FadeInView>
            <TouchableOpacity
              style={styles.profileErrorBanner}
              onPress={handleEnableAlerts}
              activeOpacity={0.8}
              accessibilityRole="button"
            >
              <MaterialCommunityIcons name="bell-off-outline" size={18} color={Colors.warningText} />
              <Text style={styles.profileErrorText}>
                Notifications are off, so you won&apos;t hear order requests when the app is closed. Tap to turn on.
              </Text>
            </TouchableOpacity>
            </FadeInView>
          )}
          {alertSetupCard.show && alertPermission?.granted !== false && (
            <FadeInView style={styles.profileErrorBanner}>
              <TouchableOpacity
                style={styles.alertSetupMain}
                onPress={() => openScreen("/alert-setup")}
                activeOpacity={0.8}
                accessibilityRole="button"
              >
                <MaterialCommunityIcons name="cellphone-cog" size={18} color={Colors.warningText} />
                <Text style={styles.profileErrorText}>
                  Set up order alerts so requests ring on the lock screen ({alertSetupCard.missing} phone setting
                  {alertSetupCard.missing === 1 ? "" : "s"} to check). Tap to fix.
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={alertSetupCard.dismiss}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityRole="button"
                accessibilityLabel="Hide order alert setup"
              >
                <MaterialCommunityIcons name="close" size={18} color={Colors.warningText} />
              </TouchableOpacity>
            </FadeInView>
          )}
          {isOnline && backgroundLocationGranted === false && (
            <FadeInView>
            <TouchableOpacity
              style={styles.profileErrorBanner}
              onPress={() => setShowLocationPermissionModal(true)}
              activeOpacity={0.8}
              accessibilityRole="button"
            >
              <MaterialCommunityIcons name="map-marker-off-outline" size={18} color={Colors.warningText} />
              <Text style={styles.profileErrorText}>
                Your location stops updating when the app is closed. Tap to allow it during deliveries.
              </Text>
            </TouchableOpacity>
            </FadeInView>
          )}
          <FadeInView delay={Motion.stagger}>
          {isOnline && !activeOrder && visibleOffers.length > 0 ? (
            <View style={styles.bannerCompact}>
              <Animated.View style={[styles.statusDot, { backgroundColor: Colors.online, transform: [{ scale: pulseAnim }] }]} />
              <Text style={[styles.bannerCompactText, { flex: 1 }]}>
                {visibleOffers.length} order request
                {visibleOffers.length !== 1 ? "s" : ""} available
              </Text>
              {/* The header Switch used to be the only way offline while
                  requests showed here; it moved off Home's header. */}
              <TouchableOpacity
                onPress={() => handleToggle(false)}
                disabled={toggling}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={[styles.compactOfflineBtn, toggling && { opacity: 0.5 }]}
                accessibilityRole="button"
                accessibilityState={{ busy: toggling, disabled: toggling }}
              >
                {toggling ? (
                  <ActivityIndicator size="small" color={Colors.offline} />
                ) : (
                  <Text style={styles.goOfflineBtnText}>Go Offline</Text>
                )}
              </TouchableOpacity>
            </View>
          ) : (
            <View style={[styles.statusBanner, isOnline ? styles.bannerOnline : styles.bannerOffline]}>
              <View style={[styles.bannerIcon, isOnline ? styles.bannerIconOnline : styles.bannerIconOffline]}>
                <MaterialCommunityIcons
                  name={isOnline ? "truck-fast" : "power-standby"}
                  size={28}
                  color={isOnline ? Colors.success : Colors.textMuted}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.bannerTitle}>{isOnline ? "You're Online" : "You're Offline"}</Text>
                <Text style={styles.bannerSubtext}>
                  {toggling && toggleStage
                    ? onlineToggleProgressText(toggleStage)
                    : !driverStatus && !profileError
                    ? "Checking your status…"
                    : isOnline
                    ? "Waiting for orders..."
                    : "Go online to receive orders"}
                </Text>
              </View>
              {!isOnline && canGoOnline && (
                <PressableScale
                  style={[styles.goOnlineBtn, toggling && { opacity: 0.5 }]}
                  onPress={() => handleToggle(true)}
                  disabled={toggling}
                  accessibilityState={{ busy: toggling, disabled: toggling }}
                >
                  {toggling ? (
                    <ActivityIndicator size="small" color={Colors.accentText} />
                  ) : (
                    <Text style={styles.goOnlineBtnText}>Go Online</Text>
                  )}
                </PressableScale>
              )}
              {/* Previously only the top-right Switch could take a rider offline
                  while online — no explicit "Go Offline" action existed, unlike
                  the symmetric "Go Online" button shown while offline above. */}
              {isOnline && (
                <TouchableOpacity
                  style={[styles.goOfflineBtn, toggling && { opacity: 0.5 }]}
                  onPress={() => handleToggle(false)}
                  disabled={toggling}
                  activeOpacity={0.8}
                >
                  {toggling ? (
                    <ActivityIndicator size="small" color={Colors.offline} />
                  ) : (
                    <Text style={styles.goOfflineBtnText}>Go Offline</Text>
                  )}
                </TouchableOpacity>
              )}
            </View>
          )}
          </FadeInView>

          {/* Shown when status flips to active — either newly verified or reinstated after suspension */}
          {verifiedBanner && (
            <Animated.View style={[styles.verifiedBanner, { opacity: verifiedBannerAnim }]}>
              <MaterialCommunityIcons name="check-circle" size={20} color={Colors.accentText} />
              <Text style={styles.verifiedBannerText}>
                Your account is active! You can now go online.
              </Text>
            </Animated.View>
          )}

          {/* Non-active status warning */}
          {driverStatus && driverStatus !== "active" && (
            <View style={[styles.statusWarning, driverStatus === "pending_verification" && styles.statusPending]}>
              <MaterialCommunityIcons
                name={driverStatus === "pending_verification" ? "clock-outline" : "alert-circle-outline"}
                size={20}
                color={driverStatus === "pending_verification" ? Colors.warningText : Colors.dangerText}
              />
              <View style={{ flex: 1 }}>
                {driverStatus === "pending_verification" ? (
                  <>
                    <Text style={[styles.statusWarningText, styles.statusPendingText]}>
                      Your account is waiting for approval. Call support if it&apos;s taking long.
                    </Text>
                    <View style={{ gap: 6, marginTop: 8 }}>
                      {supportContacts.map((admin) => (
                        <TouchableOpacity
                          key={admin.phone}
                          style={[styles.adminContactBtn, { marginTop: 0 }]}
                          onPress={() => callNumber(admin.phone)}
                          activeOpacity={0.7}
                        >
                          <MaterialCommunityIcons name="phone" size={14} color={Colors.accent} />
                          <Text style={styles.adminContactText}>
                            {admin.name} · {formatPhoneForDisplay(admin.phone)}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </>
                ) : (
                  <Text style={styles.statusWarningText}>
                    {driverStatus === "suspended"
                      ? "Your account has been suspended. Contact support for assistance."
                      : driverStatus === "offboarded"
                      ? "Your account is no longer active."
                      : `Account status: ${driverStatus}. Contact support.`}
                  </Text>
                )}
              </View>
            </View>
          )}

          {/* Active order resumption card */}
          {activeOrder && (
            <FadeInView delay={Motion.stagger * 2}>
            <PressableScale
              style={styles.activeCard}
              onPress={() => openDelivery(activeOrder.id)}
              accessibilityLabel={`Active delivery #${activeOrder.order_code}. Open`}
            >
              <View style={styles.activeCardInner}>
                <View style={styles.activeCardRow}>
                  <View style={styles.activeIconWrap}>
                    <MaterialCommunityIcons name="truck-fast" size={24} color={Colors.accent} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.activeCardTitle}>Active Delivery — #{activeOrder.order_code}</Text>
                    <Text style={styles.activeCardSub} numberOfLines={1}>{activeOrder.delivery_address}</Text>
                  </View>
                  <View style={styles.activeArrow}>
                    <MaterialCommunityIcons name="chevron-right" size={20} color={Colors.accent} />
                  </View>
                </View>
              </View>
            </PressableScale>
            </FadeInView>
          )}

          {/* Offer cards */}
          {isOnline && !activeOrder && visibleOffers.length > 0 && (
            <>
              {visibleOffers.map((offer, offerIndex) => {
                // A malformed/partial offer (e.g. a store deactivated after
                // the offer was created but before it expired) previously
                // crashed the whole Home screen — the one screen an online
                // rider spends most of their shift on — since offer.stores
                // was indexed/reduced/mapped with no guard against it being
                // missing or containing a falsy entry. Found 2026-08-26
                // during a crash-risk audit.
                const stores = (offer.stores ?? []).filter(Boolean);
                const firstStore = stores[0];
                const lastStore = stores[stores.length - 1];
                const d2store =
                  driverPos && firstStore
                    ? fmtDist(haversineKm(driverPos.lat, driverPos.lng, firstStore.latitude, firstStore.longitude))
                    : null;
                const d2cust =
                  lastStore
                    ? fmtDist(haversineKm(lastStore.latitude, lastStore.longitude, offer.customer_lat, offer.customer_lng))
                    : null;
                const totalItems = stores.reduce((sum, s) => sum + (s.item_count ?? s.items?.length ?? 0), 0);

                return (
                  <FadeInView key={offer.offer_id} delay={Math.min(offerIndex, 3) * Motion.stagger} style={styles.offerCard}>
                    {/* Code and amount only: with the chips in this row the
                        code wrapped at the hyphen on a 360dp phone. */}
                    <View style={styles.offerHeader}>
                      <Text style={styles.offerCode} numberOfLines={1}>#{offer.order_code}</Text>
                      <Text style={styles.offerAmount}>₹{offer.total_amount}</Text>
                    </View>
                    <View style={styles.offerBadgeRow}>
                      <View style={styles.offerStoreBadge}>
                        <Text style={styles.offerStoreBadgeText}>
                          {offer.store_count} store{offer.store_count !== 1 ? "s" : ""}
                        </Text>
                      </View>
                      {totalItems > 0 && (
                        <View style={styles.offerStoreBadge}>
                          <Text style={styles.offerStoreBadgeText}>
                            {totalItems} item{totalItems !== 1 ? "s" : ""}
                          </Text>
                        </View>
                      )}
                    </View>

                    {(d2store || d2cust) && (
                      <View style={styles.offerDistRow}>
                        {d2store && (
                          <Text style={styles.offerDist}>
                            <MaterialCommunityIcons name="bike" size={12} color={Colors.textMuted} />
                            {" "}{d2store} to store
                          </Text>
                        )}
                        {d2store && d2cust && (
                          <MaterialCommunityIcons name="arrow-right" size={12} color={Colors.textMuted} />
                        )}
                        {d2cust && (
                          <Text style={styles.offerDist}>
                            <MaterialCommunityIcons name="account" size={12} color={Colors.textMuted} />
                            {" "}{d2cust} to customer
                          </Text>
                        )}
                      </View>
                    )}

                    <View style={styles.offerStoreList}>
                      {stores.map((s) => {
                        const dist = driverPos
                          ? fmtDist(haversineKm(driverPos.lat, driverPos.lng, s.latitude, s.longitude))
                          : null;
                        const itemCount = s.item_count ?? s.items?.length ?? 0;
                        return (
                          <View key={s.store_id} style={styles.offerStoreRow}>
                            <View style={styles.offerStoreSeq}>
                              <Text style={styles.offerStoreSeqText}>{s.sequence_number}</Text>
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={styles.offerStoreName}>{s.name || "Store"}</Text>
                              <Text style={styles.offerStoreAddr} numberOfLines={1}>{s.address}</Text>
                              <View style={styles.offerStoreMetaRow}>
                                {itemCount > 0 && (
                                  <Text style={styles.offerStoreMeta}>
                                    {itemCount} item{itemCount !== 1 ? "s" : ""} to pick
                                  </Text>
                                )}
                                {s.phone && (
                                  <TouchableOpacity
                                    style={styles.offerStoreCallBtn}
                                    onPress={() => { if (s.phone) callNumber(s.phone); }}
                                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                  >
                                    <MaterialCommunityIcons name="phone" size={11} color={Colors.accent} />
                                    <Text style={styles.offerStoreCallText}>{s.phone}</Text>
                                  </TouchableOpacity>
                                )}
                              </View>
                            </View>
                            {dist && (
                              <View style={styles.offerStoreDistBadge}>
                                <MaterialCommunityIcons name="map-marker-distance" size={11} color={Colors.accent} />
                                <Text style={styles.offerStoreDistText}>{dist}</Text>
                              </View>
                            )}
                          </View>
                        );
                      })}
                    </View>

                    <View style={styles.offerDropRow}>
                      <MaterialCommunityIcons name="map-marker" size={14} color={Colors.danger} />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.offerDropAddr} numberOfLines={2}>{offer.delivery_address}</Text>
                        {/* Customer name/phone deliberately not shown here — this is a
                            not-yet-accepted offer. The backend stopped sending them for
                            exactly this reason (any online rider could browse every pending
                            offer and see/call the customer before committing to deliver);
                            they're shown on the active-delivery screen instead, once
                            accepted. Found 2026-10-01 (bug_fixes doc, item 7). */}
                      </View>
                    </View>

                    <View style={styles.offerActionRow}>
                      <TouchableOpacity
                        style={styles.ignoreBtn}
                        onPress={() => {
                          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                          setIgnoredOfferIds((prev) => new Set([...prev, offer.offer_id]));
                        }}
                        disabled={accepting === offer.offer_id}
                        activeOpacity={0.7}
                      >
                        <Text style={styles.ignoreBtnText}>Ignore</Text>
                      </TouchableOpacity>
                      <PressableScale
                        containerStyle={styles.acceptBtnSlot}
                        style={[styles.acceptBtn, accepting === offer.offer_id && styles.acceptBtnDisabled]}
                        onPress={() => handleAcceptOffer(offer)}
                        disabled={!!accepting}
                        accessibilityState={{ busy: accepting === offer.offer_id, disabled: !!accepting }}
                      >
                        {accepting === offer.offer_id ? (
                          <ActivityIndicator color={Colors.accentText} />
                        ) : (
                          <>
                            <MaterialCommunityIcons name="check" size={18} color={Colors.accentText} />
                            <Text style={styles.acceptBtnText}>Accept</Text>
                          </>
                        )}
                      </PressableScale>
                    </View>

                    <Text style={styles.offerTime}>
                      {/* placed_at is when the customer ordered, not when this offer arrived. */}
                      Placed {formatTime(offer.placed_at)} · First to accept wins
                    </Text>
                  </FadeInView>
                );
              })}
            </>
          )}

          {isOnline && !activeOrder && visibleOffers.length === 0 && (
            pollingDegraded ? (
              <View style={styles.emptyState}>
                <View style={[styles.emptyIconWrap, styles.emptyIconWarn]}>
                  <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.warningText} />
                </View>
                <Text style={styles.emptyTitle}>Having trouble reaching the server</Text>
                <Text style={styles.emptySub}>We&apos;ll keep retrying — check your connection if this doesn&apos;t clear up</Text>
              </View>
            ) : (
              <View style={styles.emptyState}>
                <View style={styles.emptyIconWrap}>
                  <MaterialCommunityIcons name="map-marker-check" size={40} color={Colors.accent} />
                </View>
                <Text style={styles.emptyTitle}>No orders right now</Text>
                <Text style={styles.emptySub}>New orders appear here automatically</Text>
              </View>
            )
          )}

          <View style={{ height: 20 }} />
        </Animated.ScrollView>
      </View>
      </SafeAreaView>
    </>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  loadingContainer: { flex: 1, backgroundColor: Colors.bg, alignItems: "center", justifyContent: "center" },
  content: { flex: 1, width: "100%", maxWidth: MAX_CONTENT_WIDTH, alignSelf: "center" },

  statusSpinner: { width: 8, height: 8 },
  bellBadge: {
    position: "absolute",
    top: 4,
    right: 4,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: Colors.dangerStrong,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 3,
  },
  bellBadgeText: { color: Colors.accentText, fontSize: 9, fontWeight: "700" },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  skyStatusLabel: { color: Sky.text, fontSize: 12, fontWeight: "700" },

  scroll: { flex: 1 },
  scrollContent: { padding: Spacing.lg, gap: Spacing.md },

  statusBanner: {
    flexDirection: "row",
    alignItems: "center",
    padding: Spacing.lg,
    borderRadius: BorderRadius.lg,
    gap: Spacing.md,
  },
  // Online is a positive state: green, never the saffron brand colour.
  bannerOnline: { backgroundColor: Colors.successLight, borderWidth: 1, borderColor: Colors.successBorder },
  bannerOffline: { backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border },
  bannerIcon: { width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center" },
  bannerIconOnline: { backgroundColor: Colors.card },
  bannerIconOffline: { backgroundColor: Colors.surfaceLight },
  bannerTitle: { color: Colors.text, fontSize: 16, fontWeight: "700" },
  bannerSubtext: { color: Colors.textSecondary, fontSize: 13, marginTop: 2 },
  goOnlineBtn: {
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    minHeight: 44,
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  goOnlineBtnText: { color: Colors.accentText, fontSize: 13, fontWeight: "700" },
  goOfflineBtn: {
    backgroundColor: "transparent",
    borderWidth: 1.5,
    borderColor: Colors.offline,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    minHeight: 44,
    justifyContent: "center",
  },
  goOfflineBtnText: { color: Colors.dangerText, fontSize: 13, fontWeight: "700" },

  activeCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
    overflow: "hidden",
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 1,
    shadowRadius: 12,
    elevation: 4,
  },
  activeCardInner: { padding: Spacing.lg },
  activeCardRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md },
  activeIconWrap: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },
  activeCardTitle: { color: Colors.text, fontSize: 15, fontWeight: "700" },
  activeCardSub: { color: Colors.textSecondary, fontSize: 13, marginTop: 2 },
  activeArrow: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },

  sectionTitle: { color: Colors.text, fontSize: 18, fontWeight: "700" },

  offerCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.xl,
    borderWidth: 1.5,
    borderColor: Colors.accentBorder,
    padding: Spacing.lg,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 4,
    gap: Spacing.sm,
  },
  offerHeader: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  offerCode: { color: Colors.text, fontSize: 16, fontWeight: "700", flex: 1 },
  offerBadgeRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  offerStoreBadge: {
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  offerStoreBadgeText: { color: Colors.accentInk, fontSize: 12, fontWeight: "600" },
  offerAmount: { color: Colors.text, fontSize: 16, fontWeight: "800" },
  offerDistRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  offerDist: { color: Colors.textMuted, fontSize: 13 },
  offerStoreList: { gap: 6 },
  offerStoreRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  offerStoreSeq: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    marginTop: 1,
  },
  offerStoreSeqText: { color: Colors.accentInk, fontSize: 11, fontWeight: "700" },
  offerStoreName: { color: Colors.text, fontSize: 14, fontWeight: "600" },
  offerStoreAddr: { color: Colors.textMuted, fontSize: 12, marginTop: 1 },
  offerStoreDistBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 7,
    paddingVertical: 3,
    flexShrink: 0,
  },
  offerStoreDistText: { color: Colors.accentInk, fontSize: 11, fontWeight: "700" },
  offerStoreMetaRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 3 },
  offerStoreMeta: { color: Colors.textMuted, fontSize: 11 },
  offerStoreCallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: Colors.accentLight,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  offerStoreCallText: { color: Colors.accentInk, fontSize: 11, fontWeight: "700" },
  offerDropRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    backgroundColor: Colors.surface,
    borderRadius: BorderRadius.sm,
    padding: Spacing.sm,
  },
  offerDropAddr: { color: Colors.textSecondary, fontSize: 13, flex: 1 },
  offerActionRow: {
    flexDirection: "row",
    gap: 10,
  },
  ignoreBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    height: 50,
    borderRadius: BorderRadius.md,
    borderWidth: 1.5,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  // textSecondary on the sand button (textMuted is under 4.5:1 there).
  ignoreBtnText: { color: Colors.textSecondary, fontSize: 14, fontWeight: "600" },
  acceptBtnSlot: { flex: 2 },
  acceptBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    height: 50,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 4,
  },
  acceptBtnDisabled: { opacity: 0.6 },
  acceptBtnText: { color: Colors.accentText, fontSize: 15, fontWeight: "700" },
  offerTime: { color: Colors.textMuted, fontSize: 11, textAlign: "center" },

  emptyState: { alignItems: "center", paddingVertical: Spacing.xl },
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
  emptyTitle: { color: Colors.text, fontSize: 17, fontWeight: "700" },
  emptySub: { color: Colors.textMuted, fontSize: 14, marginTop: 6, textAlign: "center" },

  statusWarning: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    backgroundColor: Colors.dangerLight,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.dangerBorder,
    padding: Spacing.md,
  },
  statusPending: { backgroundColor: Colors.warningLight, borderColor: Colors.warningBorder },
  statusPendingText: { color: Colors.warningText },
  profileErrorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    // A warning, not good news: these were on the green success tint. No
    // marginBottom: the ScrollView's gap already spaces them.
    backgroundColor: Colors.warningLight,
    borderWidth: 1,
    borderColor: Colors.warningBorder,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
  },
  profileErrorText: { flex: 1, color: Colors.warningText, fontSize: 13, fontWeight: "600" },
  alertSetupMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  statusWarningText: {
    color: Colors.dangerText,
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 18,
  },
  adminContactBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 8,
    alignSelf: "flex-start",
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  adminContactText: {
    color: Colors.accentInk,
    fontSize: 13,
    fontWeight: "700",
  },
  verifiedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    // The darker green: white 14 px text on the leaf green is only 4.3:1.
    backgroundColor: Colors.successText,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
  },
  verifiedBannerText: {
    color: Colors.accentText,
    fontSize: 14,
    fontWeight: "600",
    flex: 1,
  },

  bannerCompact: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: Colors.successLight,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.successBorder,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
  },
  bannerCompactText: {
    color: Colors.successText,
    fontSize: 13,
    fontWeight: "700",
  },
  compactOfflineBtn: {
    borderWidth: 1.5,
    borderColor: Colors.offline,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.card,
    paddingHorizontal: Spacing.sm,
    minHeight: 32,
    justifyContent: "center",
  },
});
