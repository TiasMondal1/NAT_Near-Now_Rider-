import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  View,
  Text,
  StyleSheet,
  Switch,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Animated,
  ScrollView,
  RefreshControl,
  AppState,
  Linking,
  type AppStateStatus,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, useFocusEffect } from "expo-router";
import * as Location from "expo-location";
import * as Haptics from "expo-haptics";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../../constants/theme";
import { formatPhoneForDisplay } from "../../constants/config";
import { supabase } from "../../lib/supabase";
import { useSupportContacts } from "../../lib/supportContacts";
import { haversineKm, fmtDist } from "../../lib/geo";
import { apiFetch } from "../../constants/api";
import { getSession } from "../../session";
import { startBackgroundLocationTracking, stopBackgroundLocationTracking } from "../../lib/backgroundLocationTask";
import { restoreRiderRealtimeSession } from "../../lib/riderRealtimeAuth";
import { fetchUnreadNotificationsShared } from "../../lib/unreadNotificationsCache";
import { useRiderOrderPolling } from "../../lib/useRiderOrderPolling";
import LocationPermissionModal from "../../components/LocationPermissionModal";
import { callNumber } from "../../lib/openLink";
import { onDemoOrdersChanged } from "../../lib/devTools";
import {
  startOrderRing,
  stopOrderRing,
  onOfferPush,
  getOrderAlertPermission,
  requestOrderAlertPermission,
  type OrderAlertPermission,
} from "../../lib/orderRing";
import { registerForOrderPushes } from "../../lib/pushRegistration";

// "Ignore" is a soft, personal, this-device-only dismissal — not a real
// business-level rejection (other riders still see the offer, and it still
// re-expires/reassigns server-side on its own timeout). So it belongs in
// AsyncStorage, not a driver_order_offers status column, which would risk
// colliding with the real accept/expire/reassign state machine there.
const IGNORED_OFFERS_KEY = "rider_ignored_offer_ids";
// The rider's answer to the background-location disclosure
// (components/LocationPermissionModal.tsx): "accepted" or "declined". _v2
// because the disclosure was rewritten for Google Play's policy — riders who
// only saw the old text and never allowed background location see the new
// one once.
const LOCATION_DISCLOSURE_KEY = "rider_location_disclosure_v2";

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
  const router = useRouter();
  const [isOnline, setIsOnline] = useState(false);
  const [driverStatus, setDriverStatus] = useState<string>("");
  // Mirrors lib/riderVerification.ts's isRiderVerified() precedence
  // (is_approved is the backend source of truth; status=active is also
  // accepted) instead of trusting status alone — status and is_approved are
  // normally kept in lockstep by every known mutation path (admin
  // revoke, demoteRiderIfDocsIncomplete), but this is a second, independent
  // check rather than relying on that always staying true forever. Defaults
  // true since the whole screen is gated behind `loading` until the first
  // profile fetch below sets the real value.
  const [isApproved, setIsApproved] = useState(true);
  const [toggling, setToggling] = useState(false);
  // Synchronous guard, same reason as acceptingRef below: two taps on Go
  // Online in one frame both passed the `toggling` state check and sent the
  // status change twice.
  const togglingRef = useRef(false);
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
  const supportContacts = useSupportContacts(token);
  const [userName, setUserName] = useState("");
  const [driverPos, setDriverPos] = useState<{ lat: number; lng: number } | null>(null);
  const [verifiedBanner, setVerifiedBanner] = useState(false);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const verifiedBannerAnim = useRef(new Animated.Value(0)).current;
  const statusPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const notificationsPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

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
  const fadeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (isOnline) {
      const pulse = Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 1.4, duration: 800, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 800, useNativeDriver: true }),
        ])
      );
      pulse.start();
      return () => pulse.stop();
    }
  }, [isOnline, pulseAnim]);

  useEffect(() => {
    Animated.timing(fadeAnim, { toValue: 1, duration: 400, useNativeDriver: true }).start();
  }, [fadeAnim]);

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

  useEffect(() => {
    if (!token) return;
    fetchUnreadCount();
    notificationsPollRef.current = setInterval(fetchUnreadCount, 30000);
    return () => {
      if (notificationsPollRef.current) clearInterval(notificationsPollRef.current);
    };
  }, [token, fetchUnreadCount]);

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
  const fetchProfile = useCallback(async (t: string) => {
    try {
      const profileRes = await apiFetch<{ success: boolean; profile: { is_online: boolean; status: string; is_approved?: boolean } }>(
        "/delivery-partner/profile",
        {},
        t
      );
      setIsOnline(profileRes.profile.is_online);
      setDriverStatus(profileRes.profile.status ?? "");
      setIsApproved(profileRes.profile.is_approved !== false);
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
        router.replace("/phone");
        return;
      }
      setToken(session.token);
      setUserName(session.user?.name || "");

      await fetchProfile(session.token);
      setLoading(false);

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
    };
  }, [refreshPermissionState, router, fetchProfile]);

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
  useEffect(() => {
    if (!driverStatus || !token) {
      if (statusPollRef.current) { clearInterval(statusPollRef.current); statusPollRef.current = null; }
      return;
    }

    const checkVerification = async () => {
      try {
        const profileRes = await apiFetch<{ success: boolean; profile: { is_online: boolean; status: string; is_approved?: boolean } }>(
          "/delivery-partner/profile", {}, token
        );
        applyProfileUpdate(profileRes.profile.status ?? "", profileRes.profile.is_approved);
      } catch {}
    };

    statusPollRef.current = setInterval(checkVerification, driverStatus === "active" ? 60_000 : 10_000);
    return () => {
      if (statusPollRef.current) { clearInterval(statusPollRef.current); statusPollRef.current = null; }
    };
  }, [driverStatus, token, applyProfileUpdate]);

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
        .channel(`rider-status:${driverUserId}`)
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
    try {
      await apiFetch(
        "/delivery-partner/location",
        { method: "POST", body: { latitude: lat, longitude: lng, heading, speed, accuracy, timestamp } },
        token
      );
    } catch {}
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
    try {
      const res = await apiFetch<{ success: boolean; offers: Offer[] }>(
        "/delivery-partner/available-orders",
        {},
        token,
        0   // no retries on polls — fail fast, next cycle will retry
      );
      consecutiveOffersFailuresRef.current = 0;
      updatePollingDegraded();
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

  const fetchActiveOrder = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<{ success: boolean; orders: ActiveOrder[] }>(
        "/delivery-partner/orders?status=active",
        {},
        token,
        0   // no retries on polls
      );
      consecutiveActiveOrderFailuresRef.current = 0;
      updatePollingDegraded();
      if (res.success) {
        setActiveOrder(res.orders?.[0] ?? null);
      }
    } catch {
      consecutiveActiveOrderFailuresRef.current++;
      updatePollingDegraded();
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
  useEffect(() => {
    if (!isOnline || !token) {
      stopBackgroundLocationTracking().catch(() => {});
      return;
    }

    const handleAppState = (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        stopBackgroundLocationTracking().catch(() => {});
        sendLastKnownLocation();
        fetchOffers();
      } else if (nextState === 'background') {
        startBackgroundLocationTracking().catch(() => {});
      }
    };

    const sub = AppState.addEventListener('change', handleAppState);
    return () => {
      sub.remove();
      stopBackgroundLocationTracking().catch(() => {});
    };
  }, [isOnline, token, sendLastKnownLocation, fetchOffers]);

  // Active-order + offers polling (lib/useRiderOrderPolling.ts). It used to be
  // one effect here that depended on the activeOrder object, which every poll
  // replaces, so it re-ran and re-fetched after every response.
  const clearOffers = useCallback(() => setOffers([]), []);
  useRiderOrderPolling({
    token,
    isOnline,
    activeOrder,
    fetchActiveOrder,
    fetchOffers,
    clearOffers,
    offersPollRef: pollRef,
  });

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
        .channel(`offers:${driverId}`)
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
  // announce it, so refetch the moment one appears, is accepted or ends.
  // The listener is never called in a production build.
  useEffect(
    () =>
      onDemoOrdersChanged(() => {
        fetchActiveOrder();
        if (isOnline) fetchOffers();
      }),
    [isOnline, fetchOffers, fetchActiveOrder]
  );

  // A request's push landed while the app is open: show it now.
  useEffect(() => onOfferPush(() => void fetchOffers()), [fetchOffers]);

  // The order ring (lib/orderRing.ts): repeats from the moment a request is
  // waiting until the rider accepts or ignores it, or it is taken or expires.
  // It stops the instant Accept is tapped rather than when the server
  // answers; if accepting fails and the request is still there, it resumes.
  const shouldRing = isOnline && !hasActiveOrder && visibleOffers.length > 0 && !accepting;
  useEffect(() => {
    if (!shouldRing) return;
    startOrderRing();
    return stopOrderRing;
  }, [shouldRing]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await Promise.all([fetchOffers(), fetchActiveOrder(), token ? fetchProfile(token) : Promise.resolve()]);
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
    setIsOnline(value);
    setToggling(true);
    try {
      await apiFetch("/delivery-partner/status", { method: "PATCH", body: { is_online: value } }, token, 0);
      if (value) {
        // Send current location immediately so the dispatch algorithm can see the rider.
        // Fall back to last known position if getCurrentPositionAsync fails (GPS off, etc.)
        try {
          const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
          setDriverPos({ lat: loc.coords.latitude, lng: loc.coords.longitude });
          await sendLocation(loc.coords.latitude, loc.coords.longitude, loc.coords.heading ?? null, loc.coords.speed ?? null, loc.coords.accuracy ?? null, loc.timestamp ?? null);
        } catch {
          await sendLastKnownLocation();
        }
        fetchOffers();
        fetchActiveOrder();
      }
    } catch {
      setIsOnline(!value);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      togglingRef.current = false;
      setToggling(false);
    }
  };

  const handleAcceptOffer = async (offerId: string) => {
    if (acceptingRef.current) return;
    acceptingRef.current = true;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setAccepting(offerId);
    try {
      const res = await apiFetch<{ result: string; order_id?: string }>(
        `/delivery-partner/offers/${offerId}/accept`,
        { method: "POST" },
        token
      );
      if (res.result === "accepted" && res.order_id) {
        await fetchActiveOrder();
        setOffers([]);
        router.push({ pathname: "/delivery/[orderId]", params: { orderId: res.order_id } });
      }
    } catch (err: any) {
      // apiFetch throws (not returns) on any non-2xx response, with the
      // backend's JSON body spread onto the thrown Error — so the
      // "already_taken"/"driver_not_eligible" cases the backend returns as
      // 409/403 (deliveryPartner.controller.ts's acceptOffer) never reached
      // the `res.result === "already_taken"` check above, which only ever
      // saw a 2xx success body. Every "someone else took it first" race —
      // the single most likely failure during a live order-offer race —
      // fell into a bare catch showing a generic "Failed to accept order"
      // instead of the message this code was written to show.
      if (err?.result === "already_taken") {
        Alert.alert("Too slow!", "Another driver accepted this order first.");
        await fetchOffers();
      } else if (err?.result === "driver_not_eligible") {
        Alert.alert("Can't accept", err?.error || "Go online to accept orders.");
        await fetchOffers();
      } else if (err?.result === "order_not_available" || err?.result === "offer_not_found") {
        // Order was cancelled (or the offer otherwise expired) after it was
        // broadcast to this rider — driver_order_offers has no guaranteed
        // cleanup on cancellation, so the card can still be sitting on
        // screen. Refetch so it actually disappears instead of staying
        // pinned as a permanently-unacceptable "available" order.
        Alert.alert("Order unavailable", err?.error || "This order is no longer available.");
        await fetchOffers();
      } else {
        Alert.alert("Error", "Failed to accept order. Please try again.");
      }
    } finally {
      acceptingRef.current = false;
      setAccepting(null);
    }
  };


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
      <SafeAreaView style={styles.safe}>
      <Animated.View style={[styles.content, { opacity: fadeAnim }]}>
        <View style={styles.header}>
          <View style={{ flex: 1 }}>
            <Text style={styles.greetingSub}>
              {new Date().getHours() < 12
                ? "Good morning"
                : new Date().getHours() < 17
                ? "Good afternoon"
                : "Good evening"}
            </Text>
            <Text style={styles.greeting}>
              {userName ? userName.split(" ")[0] : "Partner"}
            </Text>
          </View>
          <View style={styles.headerRight}>
            <TouchableOpacity
              style={styles.bellBtn}
              onPress={() => router.push("/notifications")}
              activeOpacity={0.7}
            >
              <MaterialCommunityIcons name="bell-outline" size={22} color={Colors.textMuted} />
              {unreadNotifications > 0 && (
                <View style={styles.bellBadge}>
                  <Text style={styles.bellBadgeText}>
                    {unreadNotifications > 9 ? "9+" : unreadNotifications}
                  </Text>
                </View>
              )}
            </TouchableOpacity>
            <View style={styles.statusChip}>
              {toggling ? (
                <ActivityIndicator size="small" color={Colors.textMuted} style={{ width: 8, height: 8 }} />
              ) : (
                <Animated.View
                  style={[
                    styles.statusDot,
                    {
                      backgroundColor: isOnline ? Colors.online : Colors.offline,
                      transform: [{ scale: isOnline ? pulseAnim : 1 }],
                    },
                  ]}
                />
              )}
              <Text style={[styles.statusLabel, { color: toggling ? Colors.textMuted : isOnline ? Colors.online : Colors.offline }]}>
                {toggling ? (isOnline ? "Going online…" : "Going offline…") : isOnline ? "Online" : "Offline"}
              </Text>
            </View>
            <Switch
              value={isOnline}
              onValueChange={handleToggle}
              disabled={toggling || (!isOnline && !canGoOnline)}
              trackColor={{ false: Colors.border, true: Colors.accentLight }}
              thumbColor={toggling || (!isOnline && !canGoOnline) ? Colors.textMuted : isOnline ? Colors.accent : Colors.textMuted}
            />
          </View>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={Colors.accent} />
          }
        >
          {profileError && !driverStatus && (
            <TouchableOpacity
              style={styles.profileErrorBanner}
              onPress={() => token && fetchProfile(token)}
              activeOpacity={0.8}
            >
              <MaterialCommunityIcons name="wifi-alert" size={18} color={Colors.accent} />
              <Text style={styles.profileErrorText}>
                Couldn&apos;t load your account status. Tap to retry.
              </Text>
            </TouchableOpacity>
          )}
          {alertPermission && !alertPermission.granted && (
            <TouchableOpacity
              style={styles.profileErrorBanner}
              onPress={handleEnableAlerts}
              activeOpacity={0.8}
              accessibilityRole="button"
            >
              <MaterialCommunityIcons name="bell-off-outline" size={18} color={Colors.accent} />
              <Text style={styles.profileErrorText}>
                Notifications are off, so you won&apos;t hear order requests when the app is closed. Tap to turn on.
              </Text>
            </TouchableOpacity>
          )}
          {isOnline && backgroundLocationGranted === false && (
            <TouchableOpacity
              style={styles.profileErrorBanner}
              onPress={() => setShowLocationPermissionModal(true)}
              activeOpacity={0.8}
              accessibilityRole="button"
            >
              <MaterialCommunityIcons name="map-marker-off-outline" size={18} color={Colors.accent} />
              <Text style={styles.profileErrorText}>
                Your location stops updating when the app is closed. Tap to allow it during deliveries.
              </Text>
            </TouchableOpacity>
          )}
          {isOnline && !activeOrder && visibleOffers.length > 0 ? (
            <View style={styles.bannerCompact}>
              <Animated.View style={[styles.statusDot, { backgroundColor: Colors.online, transform: [{ scale: pulseAnim }] }]} />
              <Text style={styles.bannerCompactText}>
                {visibleOffers.length} order request
                {visibleOffers.length !== 1 ? "s" : ""} available
              </Text>
            </View>
          ) : (
            <View style={[styles.statusBanner, isOnline ? styles.bannerOnline : styles.bannerOffline]}>
              <View style={[styles.bannerIcon, isOnline ? styles.bannerIconOnline : styles.bannerIconOffline]}>
                <MaterialCommunityIcons
                  name={isOnline ? "truck-fast" : "power-standby"}
                  size={28}
                  color={isOnline ? Colors.accent : Colors.textMuted}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.bannerTitle}>{isOnline ? "You're Online" : "You're Offline"}</Text>
                <Text style={styles.bannerSubtext}>
                  {isOnline ? "Waiting for orders..." : "Go online to receive orders"}
                </Text>
              </View>
              {!isOnline && canGoOnline && (
                <TouchableOpacity
                  style={[styles.goOnlineBtn, toggling && { opacity: 0.5 }]}
                  onPress={() => handleToggle(true)}
                  disabled={toggling}
                  activeOpacity={0.8}
                >
                  {toggling ? (
                    <ActivityIndicator size="small" color={Colors.accentText} />
                  ) : (
                    <Text style={styles.goOnlineBtnText}>Go Online</Text>
                  )}
                </TouchableOpacity>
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

          {/* Shown when status flips to active — either newly verified or reinstated after suspension */}
          {verifiedBanner && (
            <Animated.View style={[styles.verifiedBanner, { opacity: verifiedBannerAnim }]}>
              <MaterialCommunityIcons name="check-circle" size={20} color="#fff" />
              <Text style={styles.verifiedBannerText}>
                Your account is active! You can now go online.
              </Text>
            </Animated.View>
          )}

          {/* Non-active status warning */}
          {driverStatus && driverStatus !== "active" && (
            <View style={styles.statusWarning}>
              <MaterialCommunityIcons
                name={driverStatus === "pending_verification" ? "clock-outline" : "alert-circle-outline"}
                size={20}
                color={Colors.danger}
              />
              <View style={{ flex: 1 }}>
                {driverStatus === "pending_verification" ? (
                  <>
                    <Text style={styles.statusWarningText}>
                      Your account is pending verification. Please connect to admin to get verified.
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
            <TouchableOpacity
              style={styles.activeCard}
              onPress={() => router.push({ pathname: "/delivery/[orderId]", params: { orderId: activeOrder.id } })}
              activeOpacity={0.85}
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
            </TouchableOpacity>
          )}

          {/* Offer cards */}
          {isOnline && !activeOrder && visibleOffers.length > 0 && (
            <>
              {visibleOffers.map((offer) => {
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
                  <View key={offer.offer_id} style={styles.offerCard}>
                    <View style={styles.offerHeader}>
                      <Text style={styles.offerCode}>#{offer.order_code}</Text>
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
                      <Text style={styles.offerAmount}>₹{offer.total_amount}</Text>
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
                      <TouchableOpacity
                        style={[styles.acceptBtn, accepting === offer.offer_id && styles.acceptBtnDisabled]}
                        onPress={() => handleAcceptOffer(offer.offer_id)}
                        disabled={!!accepting}
                        activeOpacity={0.7}
                      >
                        {accepting === offer.offer_id ? (
                          <ActivityIndicator color={Colors.accentText} />
                        ) : (
                          <>
                            <MaterialCommunityIcons name="check" size={18} color={Colors.accentText} />
                            <Text style={styles.acceptBtnText}>Accept</Text>
                          </>
                        )}
                      </TouchableOpacity>
                    </View>

                    <Text style={styles.offerTime}>
                      Received {formatTime(offer.placed_at)} · First to accept wins
                    </Text>
                  </View>
                );
              })}
            </>
          )}

          {isOnline && !activeOrder && visibleOffers.length === 0 && (
            pollingDegraded ? (
              <View style={styles.emptyState}>
                <View style={[styles.emptyIconWrap, { backgroundColor: Colors.warningLight }]}>
                  <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.warning} />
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
        </ScrollView>
      </Animated.View>
      </SafeAreaView>
    </>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  loadingContainer: { flex: 1, backgroundColor: Colors.bg, alignItems: "center", justifyContent: "center" },
  content: { flex: 1, width: "100%", maxWidth: MAX_CONTENT_WIDTH, alignSelf: "center" },

  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    paddingBottom: Spacing.md + 4,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
  },
  greetingSub: { color: Colors.textMuted, fontSize: 13, fontWeight: "500", marginBottom: 2 },
  greeting: { color: Colors.text, fontSize: 22, fontWeight: "800" },
  headerRight: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  bellBtn: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  bellBadge: {
    position: "absolute",
    top: 2,
    right: 2,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: Colors.danger,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 3,
  },
  bellBadgeText: { color: "#fff", fontSize: 9, fontWeight: "700" },
  statusChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: Colors.surface,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  statusLabel: { fontSize: 12, fontWeight: "600" },

  scroll: { flex: 1 },
  scrollContent: { padding: Spacing.lg, gap: Spacing.md },

  statusBanner: {
    flexDirection: "row",
    alignItems: "center",
    padding: Spacing.lg,
    borderRadius: BorderRadius.lg,
    gap: Spacing.md,
  },
  bannerOnline: { backgroundColor: Colors.accentLight, borderWidth: 1, borderColor: Colors.accent + "30" },
  bannerOffline: { backgroundColor: Colors.surface, borderWidth: 1, borderColor: Colors.border },
  bannerIcon: { width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center" },
  bannerIconOnline: { backgroundColor: Colors.bg },
  bannerIconOffline: { backgroundColor: Colors.surfaceLight },
  bannerTitle: { color: Colors.text, fontSize: 16, fontWeight: "700" },
  bannerSubtext: { color: Colors.textSecondary, fontSize: 13, marginTop: 2 },
  goOnlineBtn: {
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    shadowColor: Colors.accent,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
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
  },
  goOfflineBtnText: { color: Colors.offline, fontSize: 13, fontWeight: "700" },

  activeCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    borderColor: Colors.accent + "30",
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
    borderColor: Colors.accent + "40",
    padding: Spacing.lg,
    shadowColor: Colors.accent,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.1,
    shadowRadius: 12,
    elevation: 4,
    gap: Spacing.sm,
  },
  offerHeader: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  offerCode: { color: Colors.text, fontSize: 16, fontWeight: "700", flex: 1 },
  offerStoreBadge: {
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  offerStoreBadgeText: { color: Colors.accent, fontSize: 12, fontWeight: "600" },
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
  offerStoreSeqText: { color: Colors.accent, fontSize: 11, fontWeight: "700" },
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
  offerStoreDistText: { color: Colors.accent, fontSize: 11, fontWeight: "700" },
  offerStoreMetaRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 3 },
  offerStoreMeta: { color: Colors.textMuted, fontSize: 11 },
  offerStoreCallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: Colors.accentLight,
    borderWidth: 1,
    borderColor: Colors.accent + "40",
    borderRadius: BorderRadius.round,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  offerStoreCallText: { color: Colors.accent, fontSize: 11, fontWeight: "700" },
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
  ignoreBtnText: { color: Colors.textMuted, fontSize: 14, fontWeight: "600" },
  acceptBtn: {
    flex: 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    height: 50,
    shadowColor: Colors.accent,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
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
  emptyTitle: { color: Colors.text, fontSize: 17, fontWeight: "700" },
  emptySub: { color: Colors.textMuted, fontSize: 14, marginTop: 6, textAlign: "center" },

  statusWarning: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    backgroundColor: Colors.danger + "15",
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.danger + "40",
    padding: Spacing.md,
  },
  profileErrorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    marginBottom: Spacing.md,
  },
  profileErrorText: { flex: 1, color: Colors.text, fontSize: 13, fontWeight: "600" },
  statusWarningText: {
    color: Colors.danger,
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
    color: Colors.accent,
    fontSize: 13,
    fontWeight: "700",
  },
  verifiedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: Colors.online,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
  },
  verifiedBannerText: {
    color: "#fff",
    fontSize: 14,
    fontWeight: "600",
    flex: 1,
  },

  bannerCompact: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.accent + "30",
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
  },
  bannerCompactText: {
    color: Colors.accent,
    fontSize: 13,
    fontWeight: "700",
  },
});
