import { useState, useEffect, useRef, useCallback } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Animated,
  ScrollView,
  TextInput,
  RefreshControl,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import * as Location from "expo-location";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../../constants/theme";
import { apiFetch } from "../../constants/api";
import { getSession } from "../../session";
import { useRiderVerificationGate } from "../../lib/useRiderVerificationGate";
import { callNumber, openNavigation } from "../../lib/openLink";
import CodCollectionBox, { isCodSettled, type CodCollection } from "../../components/CodCollectionBox";
import { haversineKm, fmtDist } from "../../lib/geo";
import { useRetryCountdown, fmtCountdown } from "../../lib/useRetryCountdown";

type StoreStop = {
  allocation_id: string;
  sequence_number: number;
  status: string;
  picked_up: boolean;
  pickup_code_required: boolean;
  picked_up_at: string | null;
  store: {
    id: string;
    name: string;
    address: string;
    latitude: number;
    longitude: number;
    phone: string;
  };
  items: { id: string; product_name: string; quantity: number; unit: string }[];
};

// Order statuses that mean this delivery is over without the rider finishing
// it. Backend spellings vary across endpoints, so match the common forms.
const TERMINAL_NOT_OURS_STATUSES = new Set([
  "cancelled",
  "canceled",
  "order_cancelled",
  "order_canceled",
  "rejected",
  "refunded",
  "failed",
]);

type ActiveOrder = {
  id: string;
  order_code: string;
  status: string;
  total_amount: number;
  /** Cash to collect at the door (0 = prepaid). Absent from older backends — fall back to total_amount. */
  amount_to_collect?: number;
  customer_address: string;
  customer_lat: number;
  customer_lng: number;
  total_stores: number;
  all_picked_up: boolean;
  receiver_name?: string | null;
  receiver_phone?: string | null;
  receiver_address?: string | null;
  delivery_otp_verified?: boolean;
  /** Doorstep UPI QR / cash step — only sent while the backend has it switched on. */
  cod_collection?: CodCollection;
};

function PickupStopCard({
  stop,
  orderId,
  token,
  isNext,
  onDone,
  driverLat,
  driverLng,
}: {
  stop: StoreStop;
  orderId: string;
  token: string;
  isNext: boolean;
  onDone: () => void;
  driverLat: number | null;
  driverLng: number | null;
}) {
  const [code, setCode] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [codeErr, setCodeErr] = useState("");
  const retryCountdown = useRetryCountdown(() => setCodeErr(""));
  // `verifying` state only disables the button after React commits the
  // re-render — a fast double-tap, or a tap racing the number pad's
  // onSubmitEditing, can fire two verify-code POSTs before that happens
  // (same class of race already fixed for handleAcceptOffer in home.tsx). A
  // ref updates immediately, so this closes the gap synchronously.
  const verifyingRef = useRef(false);

  const verify = async () => {
    if (!/^\d{4}$/.test(code)) {
      setCodeErr("Enter the 4-digit code");
      return;
    }
    if (verifyingRef.current) return;
    verifyingRef.current = true;
    setVerifying(true);
    setCodeErr("");
    try {
      const res = await apiFetch<{ success: boolean }>(
        `/delivery-partner/orders/${orderId}/stores/${stop.allocation_id}/verify-code`,
        { method: "POST", body: { code } },
        token
      );
      if (res.success) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        onDone();
      }
    } catch (e: any) {
      if (e?.retryAfterSeconds) retryCountdown.start(e.retryAfterSeconds);
      setCodeErr(e?.error || e?.message || "Incorrect code — try again");
    } finally {
      verifyingRef.current = false;
      setVerifying(false);
    }
  };

  const openNav = () => {
    const { latitude, longitude } = stop.store;
    openNavigation(latitude, longitude);
  };

  const callStore = () => {
    if (stop.store.phone) callNumber(stop.store.phone);
  };

  const done = stop.picked_up;

  return (
    <View
      style={[
        styles.stopCard,
        done ? styles.stopCardDone : isNext ? styles.stopCardNext : styles.stopCardPending,
      ]}
    >
      <View
        style={[
          styles.stopHeader,
          done ? styles.stopHeaderDone : isNext ? styles.stopHeaderNext : styles.stopHeaderPending,
        ]}
      >
        <View
          style={[
            styles.stopSeq,
            done ? styles.stopSeqDone : isNext ? styles.stopSeqNext : styles.stopSeqPending,
          ]}
        >
          {done ? (
            <MaterialCommunityIcons name="check" size={14} color={Colors.accentText} />
          ) : (
            <Text style={styles.stopSeqText}>{stop.sequence_number}</Text>
          )}
        </View>

        <View style={{ flex: 1 }}>
          <Text style={styles.stopStoreName} numberOfLines={1}>
            {stop.store.name}
          </Text>
          <Text style={styles.stopStoreAddr} numberOfLines={1}>
            {stop.store.address}
          </Text>
          {driverLat != null && driverLng != null && (
            <View style={styles.stopDistBadge}>
              <MaterialCommunityIcons name="map-marker-distance" size={11} color={Colors.accent} />
              <Text style={styles.stopDistText}>
                {fmtDist(haversineKm(driverLat, driverLng, stop.store.latitude, stop.store.longitude))} away
              </Text>
            </View>
          )}
        </View>

        <View style={styles.stopHeaderActions}>
          {stop.store.phone ? (
            <TouchableOpacity style={styles.stopIconBtn} onPress={callStore}>
              <MaterialCommunityIcons name="phone" size={16} color={Colors.accent} />
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity style={styles.stopIconBtn} onPress={openNav}>
            <MaterialCommunityIcons name="navigation-variant" size={16} color={Colors.accent} />
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.stopItems}>
        <Text style={styles.stopItemsLabel}>Items to collect</Text>
        {(stop.items ?? []).map((item) => (
          <View key={item.id} style={styles.stopItemRow}>
            <Text style={styles.stopItemQty}>
              {item.quantity}{item.unit ? ` ${item.unit}` : ""}
            </Text>
            <Text style={styles.stopItemName}>{item.product_name}</Text>
          </View>
        ))}
      </View>

      {isNext && !done && stop.pickup_code_required && (
        <View style={styles.codeSection}>
          <View style={styles.codeRow}>
            <MaterialCommunityIcons name="key-variant" size={16} color={Colors.accent} />
            <Text style={styles.codeLabel}>Enter 4-digit pickup code</Text>
          </View>
          <View style={styles.codeInputRow}>
            <TextInput
              style={styles.codeInput}
              value={code}
              onChangeText={(t) => { setCode(t.replace(/\D/g, "").slice(0, 4)); setCodeErr(""); }}
              keyboardType="number-pad"
              maxLength={4}
              placeholder="_ _ _ _"
              placeholderTextColor={Colors.textMuted}
              onSubmitEditing={verify}
              editable={!retryCountdown.secondsLeft}
            />
            <TouchableOpacity
              style={[
                styles.verifyBtn,
                (verifying || code.length !== 4 || !!retryCountdown.secondsLeft) && styles.verifyBtnDisabled,
              ]}
              onPress={verify}
              disabled={verifying || code.length !== 4 || !!retryCountdown.secondsLeft}
              activeOpacity={0.8}
            >
              {verifying ? (
                <ActivityIndicator color={Colors.accentText} size="small" />
              ) : retryCountdown.secondsLeft ? (
                <Text style={styles.verifyBtnText}>{fmtCountdown(retryCountdown.secondsLeft)}</Text>
              ) : (
                <Text style={styles.verifyBtnText}>Verify</Text>
              )}
            </TouchableOpacity>
          </View>
          {codeErr ? (
            <View style={styles.codeErrRow}>
              <MaterialCommunityIcons name="alert-circle" size={14} color={Colors.danger} />
              <Text style={styles.codeErrText}>
                {codeErr}
                {retryCountdown.secondsLeft ? ` — try again in ${fmtCountdown(retryCountdown.secondsLeft)}` : ""}
              </Text>
            </View>
          ) : null}
        </View>
      )}

      {isNext && !done && !stop.pickup_code_required && (
        <View style={styles.waitingSection}>
          <ActivityIndicator size="small" color={Colors.textMuted} />
          <Text style={styles.waitingText}>Waiting for store to confirm your arrival…</Text>
        </View>
      )}

      {done && stop.picked_up_at ? (
        <View style={styles.stopDoneRow}>
          <MaterialCommunityIcons name="check-circle" size={14} color={Colors.success} />
          <Text style={styles.stopDoneText}>
            Picked up at{" "}
            {new Date(stop.picked_up_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export default function DeliveryScreen() {
  const router = useRouter();
  const { orderId } = useLocalSearchParams<{ orderId: string }>();
  const { checking: verificationChecking, verified: verificationVerified } = useRiderVerificationGate("require-verified");
  const [order, setOrder] = useState<ActiveOrder | null>(null);
  const [stops, setStops] = useState<StoreStop[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [delivering, setDelivering] = useState(false);
  // Synchronous guard: two quick taps on Mark Delivered opened two confirm
  // dialogs, and confirming both sent "delivered" twice — the second one
  // failed and showed an error over a delivery that had actually succeeded.
  const deliveringRef = useRef(false);
  // True while the "Confirm Delivery" dialog is on screen (see markDelivered).
  const confirmOpenRef = useRef(false);
  const [token, setToken] = useState("");
  const [deliveryOtp, setDeliveryOtp] = useState("");
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [otpVerified, setOtpVerified] = useState(false);
  const [otpErr, setOtpErr] = useState("");
  const otpRetryCountdown = useRetryCountdown(() => setOtpErr(""));
  // Same synchronous double-submit guard as PickupStopCard's verifyingRef —
  // otpVerifying state alone can't block a fast double-tap or a tap racing
  // onSubmitEditing before React commits the disabling re-render.
  const otpVerifyingRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [driverLat, setDriverLat] = useState<number | null>(null);
  const [driverLng, setDriverLng] = useState<number | null>(null);
  const [pollStale, setPollStale] = useState(false);
  const consecutivePollFailuresRef = useRef(0);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const slideAnim = useRef(new Animated.Value(30)).current;
  const fadeAnim = useRef(new Animated.Value(0)).current;

  // Fires once per screen even if several polls notice the same thing.
  const orderGoneRef = useRef(false);
  const handleOrderGone = useCallback(
    (message: string) => {
      if (orderGoneRef.current) return;
      orderGoneRef.current = true;
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      Alert.alert("Delivery ended", message, [
        { text: "OK", onPress: () => router.dismissTo("/(tabs)/home") },
      ]);
    },
    [router]
  );

  const loadSequence = useCallback(
    async (t: string, silent = false) => {
      try {
        const res = await apiFetch<{ order: ActiveOrder; stops: StoreStop[] }>(
          `/delivery-partner/orders/${orderId}/pickup-sequence`,
          {},
          t,
          silent ? 0 : 2  // no retries for background polls, keep retries for initial load
        );
        // The order can end without this rider's involvement: cancelled by
        // the customer/admin, or reassigned to another rider. Previously the
        // screen kept showing the pickup sequence and let the rider carry on
        // collecting items. Stop here and send them back to Home.
        if (TERMINAL_NOT_OURS_STATUSES.has(String(res.order?.status ?? "").toLowerCase())) {
          handleOrderGone("This order was cancelled. You've been returned to Home.");
          return;
        }
        setOrder(res.order);
        setStops(res.stops);
        setLoadError(false);
        // Server-persisted verification survives an app relaunch, unlike the
        // local-only otpVerified state — hydrate from it once true so a
        // rider who already verified isn't asked to repeat the OTP.
        if (res.order.delivery_otp_verified) setOtpVerified(true);
        consecutivePollFailuresRef.current = 0;
        setPollStale(false);
        if (!silent) {
          Animated.parallel([
            Animated.timing(slideAnim, { toValue: 0, duration: 350, useNativeDriver: true }),
            Animated.timing(fadeAnim, { toValue: 1, duration: 350, useNativeDriver: true }),
          ]).start();
        }
      } catch (err: any) {
        // 403/404 on an order we were mid-delivery on means it is no longer
        // assigned to this rider (reassigned, or deleted). Not a transient
        // failure — don't just show the "may be outdated" banner.
        if (silent && (err?.status === 403 || err?.status === 404)) {
          handleOrderGone("This order is no longer assigned to you. You've been returned to Home.");
          return;
        }
        if (!silent) {
          // The initial (non-silent) load failing left `order` null forever
          // with no way out but an OS-level back gesture — this screen's own
          // render guard below (`loading || !order`) has no other branch.
          // Every other screen in this app with the same shape (earnings,
          // notifications) has a "Couldn't load — Try Again" state for
          // exactly this; this one didn't. Found 2026-09-01 during a
          // cross-app audit.
          // The full-screen "Couldn't load this order" state below already
          // tells the rider what happened; a second Alert on top was noise.
          setLoadError(true);
        } else {
          // Background polls fail silently by design, but 2+ in a row means the
          // pickup-sequence/OTP state on screen could be stale — surface a
          // banner so a rider mid-delivery on a flaky connection doesn't trust
          // a stopped-updating screen.
          consecutivePollFailuresRef.current += 1;
          if (consecutivePollFailuresRef.current >= 2) setPollStale(true);
        }
      }
      setLoading(false);
      setRefreshing(false);
    },
    [orderId, slideAnim, fadeAnim, handleOrderGone]
  );

  const refreshLocation = useCallback(async () => {
    try {
      // get*, not request*: this runs on a 10s timer, and request* would
      // re-prompt a rider who denied permission on every tick (Android).
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== "granted") return;
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      setDriverLat(loc.coords.latitude);
      setDriverLng(loc.coords.longitude);
    } catch (err) {
      // Non-fatal — the rider can still complete pickup/delivery via the
      // pickup-code/OTP flow below without a live on-screen distance; this
      // just means that one enhancement doesn't render, degrading
      // gracefully instead of crashing the JS thread mid-delivery.
      console.warn("[delivery] location fetch failed:", err);
    }
  }, []);

  useEffect(() => {
    (async () => {
      const session = await getSession();
      if (!session?.token) {
        // getSession() can transiently return null on a SecureStore read
        // glitch even with a valid session cached elsewhere (by design, so
        // the *next* caller retries) — without this, `loading` stays true
        // forever since nothing else in this branch ever flips it, freezing
        // this screen on its spinner with no recovery. Found 2026-08-26
        // during a crash-risk audit; mirrors (tabs)/profile.tsx's handling
        // of the same case.
        //
        // setLoading(false) alone was not enough: the render guard below is
        // `loading || !order`, and `order` is still null, so the spinner
        // stayed. Surface the "Couldn't load — Try Again" state instead;
        // its retry re-reads the session (see onPress) rather than calling
        // loadSequence with an empty token.
        setLoading(false);
        setLoadError(true);
        return;
      }
      setToken(session.token);
      await loadSequence(session.token);
    })();

    // A continuous Location.watchPositionAsync subscription used to run here,
    // alongside (tabs)/home.tsx's own continuous watcher — home.tsx's screen
    // typically stays mounted underneath this pushed route (standard Expo
    // Router stack behavior), so two concurrent OS-level GPS subscriptions
    // doubled location-hardware/battery draw for the whole delivery. This
    // screen only ever used the position for on-screen distance badges (the
    // real backend-facing tracking POST is home.tsx's watcher), so it's been
    // replaced with a one-off read here plus a periodic read piggybacked on
    // the poll interval below — no second continuous subscription needed.
    refreshLocation();

    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [loadSequence, refreshLocation]);

  useEffect(() => {
    if (!token) return;
    pollRef.current = setInterval(() => {
      loadSequence(token, true);
      refreshLocation();
    }, 10000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [token, loadSequence, refreshLocation]);

  // Once the order is delivered, the 10s pickup-sequence poll above has
  // nothing left to do — a rider lingering on the "Order Delivered!" screen
  // would otherwise keep polling indefinitely for no functional reason.
  const isDeliveryComplete = order?.status === "order_delivered" || order?.status === "completed";
  useEffect(() => {
    if (!isDeliveryComplete) return;
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
  }, [isDeliveryComplete]);

  // Payment-step updates from CodCollectionBox (its own fast poll / actions);
  // identity-stable so the box's poll effect isn't restarted every render.
  const onCodChange = useCallback((c: CodCollection) => {
    setOrder((prev) =>
      prev && JSON.stringify(prev.cod_collection) !== JSON.stringify(c) ? { ...prev, cod_collection: c } : prev
    );
  }, []);
  const codStepPending =
    !!order?.cod_collection && (order.amount_to_collect ?? 0) > 0 && !isCodSettled(order.cod_collection);

  const markDelivered = async () => {
    // deliveringRef alone only closed the window once a dialog was CONFIRMED:
    // two quick taps still opened two dialogs, and confirming the second one
    // after the first request finished sent "delivered" again and showed an
    // error over a successful delivery. Allow one open dialog at a time.
    if (deliveringRef.current || confirmOpenRef.current) return;
    confirmOpenRef.current = true;
    const closeConfirm = () => { confirmOpenRef.current = false; };
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    Alert.alert("Confirm Delivery", "Mark this order as delivered to the customer?", [
      { text: "Cancel", style: "cancel", onPress: closeConfirm },
      {
        text: "Yes, Delivered",
        onPress: async () => {
          closeConfirm();
          if (deliveringRef.current) return;
          deliveringRef.current = true;
          setDelivering(true);
          try {
            await apiFetch(`/delivery-partner/orders/${orderId}/delivered`, { method: "POST" }, token);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            await loadSequence(token);
          } catch (err: any) {
            // The server says why ("Order must be picked up before…", "Delivery OTP has not been verified…");
            // a fixed message left riders guessing (R3, near-and-now docs/bug-register-2026-12.md).
            Alert.alert("Couldn't mark delivered", err?.error || err?.message || "Failed to update order status.");
          } finally {
            deliveringRef.current = false;
            setDelivering(false);
          }
        },
      },
    ], { onDismiss: closeConfirm });
  };

  const verifyDeliveryOtp = async () => {
    if (!/^\d{4}$/.test(deliveryOtp)) { setOtpErr("Enter the 4-digit OTP"); return; }
    if (otpVerifyingRef.current) return;
    otpVerifyingRef.current = true;
    setOtpVerifying(true);
    setOtpErr("");
    try {
      const res = await apiFetch<{ success: boolean }>(
        `/delivery-partner/orders/${orderId}/verify-delivery-otp`,
        { method: "POST", body: { otp: deliveryOtp } },
        token
      );
      if (res.success) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setOtpVerified(true);
      }
    } catch (e: any) {
      if (e?.retryAfterSeconds) otpRetryCountdown.start(e.retryAfterSeconds);
      setOtpErr(e?.error || e?.message || "Incorrect OTP — ask customer to check their app");
    } finally {
      otpVerifyingRef.current = false;
      setOtpVerifying(false);
    }
  };

  const openCustomerNav = () => {
    if (!order) return;
    openNavigation(order.customer_lat, order.customer_lng);
  };

  // !verificationVerified closes the narrower gap where verificationChecking
  // is already false (cache warm) but the cached result itself says
  // not-yet-verified — see useRiderVerificationGate's own AppState handling
  // for the broader "went stale while backgrounded" case.
  if (!loading && loadError && !order) {
    return (
      <View style={styles.centered}>
        <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.accent} />
        <Text style={styles.loadErrorText}>Couldn&apos;t load this order</Text>
        <Text style={styles.loadErrorSub}>Check your connection and try again.</Text>
        <TouchableOpacity
          style={styles.loadErrorRetryBtn}
          onPress={async () => {
            setLoadError(false);
            setLoading(true);
            // `token` may be "" if the initial session read failed — re-read
            // it instead of firing an unauthenticated request.
            const t = token || (await getSession())?.token;
            if (!t) { setLoading(false); setLoadError(true); return; }
            if (t !== token) setToken(t);
            loadSequence(t);
          }}
        >
          <Text style={styles.loadErrorRetryText}>Try Again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (verificationChecking || !verificationVerified || loading || !order) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={Colors.accent} size="large" />
      </View>
    );
  }

  const nextIdx = stops.findIndex((s) => !s.picked_up);
  const doneCount = stops.filter((s) => s.picked_up).length;
  const isCompleted = isDeliveryComplete;

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.responsiveWrap}>
      <View style={styles.topBar}>
        <TouchableOpacity style={styles.backBtn} onPress={() => router.back()}>
          <MaterialCommunityIcons name="arrow-left" size={22} color={Colors.text} />
        </TouchableOpacity>
        <View style={styles.topBarCenter}>
          <Text style={styles.topBarTitle}>#{order.order_code}</Text>
          <Text style={styles.topBarSub}>
            {isCompleted ? "Delivered" : order.all_picked_up ? "Delivering" : `${doneCount}/${order.total_stores} stops done`}
          </Text>
        </View>
        {!isCompleted && (
          <View style={styles.amountBadge}>
            <Text style={styles.amountText}>
              {order.amount_to_collect == null
                ? `₹${order.total_amount}`
                : order.amount_to_collect <= 0
                  ? "Prepaid"
                  : order.cod_collection?.status === "paid_upi"
                    ? "Paid (UPI)"
                    : order.cod_collection?.status === "cash_collected"
                      ? "Cash collected"
                      : `Collect ₹${order.amount_to_collect}`}
            </Text>
          </View>
        )}
      </View>

      {pollStale && !isCompleted && (
        <View style={styles.staleBanner}>
          <MaterialCommunityIcons name="wifi-alert" size={14} color={Colors.warning} />
          <Text style={styles.staleBannerText}>Connection issue — this screen may be showing outdated info</Text>
        </View>
      )}

      <Animated.View style={{ flex: 1, opacity: fadeAnim, transform: [{ translateY: slideAnim }] }}>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          automaticallyAdjustKeyboardInsets
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => { setRefreshing(true); loadSequence(token); }}
              tintColor={Colors.accent}
            />
          }
        >
          {isCompleted && (
            <View style={styles.completedWrap}>
              <View style={styles.completedIconWrap}>
                <MaterialCommunityIcons name="check-circle" size={52} color={Colors.success} />
              </View>
              <Text style={styles.completedTitle}>Order Delivered!</Text>
              <TouchableOpacity
                style={styles.primaryBtn}
                // dismissTo, not replace: this screen sits on top of the tabs,
                // and replace() swapped it for a SECOND copy of the tabs while
                // the first stayed mounted underneath. Every finished delivery
                // added another Home, each with its own GPS watcher and polls,
                // and the back button walked through them one by one.
                onPress={() => router.dismissTo("/(tabs)/home")}
              >
                <MaterialCommunityIcons name="home" size={18} color={Colors.accentText} />
                <Text style={styles.primaryBtnText}>Back to Home</Text>
              </TouchableOpacity>
            </View>
          )}

          {!isCompleted && (
            <>
              <Text style={styles.sectionLabel}>
                Pickup Sequence — {order.total_stores} store{order.total_stores !== 1 ? "s" : ""}
              </Text>

              {stops
                // A store can be deleted/deactivated by an admin mid-delivery
                // (a real possibility — see admin store-approval flow), which
                // could leave the pickup-sequence API returning a stop with a
                // null/partial `store`. PickupStopCard reads stop.store.name/
                // address/latitude/phone directly with no guards, so one bad
                // stop previously crashed the entire delivery screen — the
                // worst possible moment, since the rider is mid-order. Found
                // 2026-08-26 during a crash-risk audit.
                .filter((stop) => stop.store)
                .map((stop, i) => (
                  <PickupStopCard
                    key={stop.allocation_id}
                    stop={stop}
                    orderId={orderId!}
                    token={token}
                    isNext={!order.all_picked_up && i === nextIdx}
                    onDone={() => loadSequence(token, true)}
                    driverLat={driverLat}
                    driverLng={driverLng}
                  />
                ))}

              {order.all_picked_up && (
                <View style={styles.deliveryCard}>
                  <View style={styles.deliveryCardHeader}>
                    <View style={styles.deliveryIconWrap}>
                      <MaterialCommunityIcons name="account" size={24} color={Colors.accent} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.deliveryTitle}>
                        {order.receiver_name ? `Deliver to ${order.receiver_name}` : 'Deliver to Customer'}
                      </Text>
                      {order.receiver_name && (
                        <Text style={styles.deliveryAddr}>
                          Order placed for someone else{order.receiver_phone ? ` — ${order.receiver_phone}` : ''}
                        </Text>
                      )}
                      <Text style={styles.deliveryAddr}>{order.receiver_address || order.customer_address}</Text>
                      {driverLat != null && driverLng != null && (
                        <View style={styles.stopDistBadge}>
                          <MaterialCommunityIcons name="map-marker-distance" size={11} color={Colors.accent} />
                          <Text style={styles.stopDistText}>
                            {fmtDist(haversineKm(driverLat, driverLng, order.customer_lat, order.customer_lng))} away
                          </Text>
                        </View>
                      )}
                    </View>
                  </View>

                  {/* Customer OTP verification — customer reads their OTP aloud, rider enters it */}
                  {!otpVerified ? (
                    <View style={styles.deliveryOtpBox}>
                      <View style={styles.deliveryOtpRow}>
                        <MaterialCommunityIcons name="shield-key-outline" size={16} color={Colors.accent} />
                        <Text style={styles.deliveryOtpLabel}>Ask customer for their delivery OTP</Text>
                      </View>
                      <View style={styles.deliveryOtpInputRow}>
                        <TextInput
                          style={styles.deliveryOtpInput}
                          value={deliveryOtp}
                          onChangeText={(t) => { setDeliveryOtp(t.replace(/\D/g, "").slice(0, 4)); setOtpErr(""); }}
                          keyboardType="number-pad"
                          maxLength={4}
                          placeholder="_ _ _ _"
                          placeholderTextColor={Colors.textMuted}
                          onSubmitEditing={verifyDeliveryOtp}
                          editable={!otpRetryCountdown.secondsLeft}
                        />
                        <TouchableOpacity
                          style={[
                            styles.verifyBtn,
                            (otpVerifying || deliveryOtp.length !== 4 || !!otpRetryCountdown.secondsLeft) && styles.verifyBtnDisabled,
                          ]}
                          onPress={verifyDeliveryOtp}
                          disabled={otpVerifying || deliveryOtp.length !== 4 || !!otpRetryCountdown.secondsLeft}
                          activeOpacity={0.8}
                        >
                          {otpVerifying ? (
                            <ActivityIndicator color={Colors.accentText} size="small" />
                          ) : otpRetryCountdown.secondsLeft ? (
                            <Text style={styles.verifyBtnText}>{fmtCountdown(otpRetryCountdown.secondsLeft)}</Text>
                          ) : (
                            <Text style={styles.verifyBtnText}>Verify</Text>
                          )}
                        </TouchableOpacity>
                      </View>
                      {otpErr ? (
                        <View style={styles.deliveryOtpErrRow}>
                          <MaterialCommunityIcons name="alert-circle" size={14} color={Colors.danger} />
                          <Text style={styles.deliveryOtpErrText}>
                            {otpErr}
                            {otpRetryCountdown.secondsLeft ? ` — try again in ${fmtCountdown(otpRetryCountdown.secondsLeft)}` : ""}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ) : (
                    <View style={styles.deliveryOtpVerifiedRow}>
                      <MaterialCommunityIcons name="shield-check" size={16} color={Colors.success} />
                      <Text style={styles.deliveryOtpVerifiedText}>OTP verified — safe to deliver</Text>
                    </View>
                  )}

                  {order.cod_collection && (order.amount_to_collect ?? 0) > 0 && token ? (
                    <CodCollectionBox
                      orderId={orderId!}
                      token={token}
                      amount={order.amount_to_collect!}
                      collection={order.cod_collection}
                      onChange={onCodChange}
                    />
                  ) : null}

                  <View style={styles.deliveryActions}>
                    <TouchableOpacity style={styles.navBtn} onPress={openCustomerNav} activeOpacity={0.8}>
                      <MaterialCommunityIcons name="navigation-variant" size={16} color={Colors.accent} />
                      <Text style={styles.navBtnText}>Navigate</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.primaryBtn, styles.primaryBtnFlex, (!otpVerified || delivering || codStepPending) && styles.primaryBtnDisabled]}
                      onPress={markDelivered}
                      disabled={!otpVerified || delivering || codStepPending}
                      activeOpacity={0.8}
                    >
                      {delivering ? (
                        <ActivityIndicator color={Colors.accentText} size="small" />
                      ) : (
                        <>
                          <MaterialCommunityIcons name="check-circle" size={18} color={Colors.accentText} />
                          <Text style={styles.primaryBtnText}>Mark Delivered</Text>
                        </>
                      )}
                    </TouchableOpacity>
                  </View>
                </View>
              )}

              {!order.all_picked_up && (
                <Text style={styles.hintText}>
                  Complete all store pickups to proceed to delivery
                </Text>
              )}
            </>
          )}

          <View style={{ height: 32 }} />
        </ScrollView>
      </Animated.View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  responsiveWrap: { flex: 1, width: "100%", maxWidth: MAX_CONTENT_WIDTH, alignSelf: "center" },
  safe: { flex: 1, backgroundColor: Colors.bg },
  centered: { flex: 1, backgroundColor: Colors.bg, alignItems: "center", justifyContent: "center" },
  loadErrorText: { fontSize: 16, fontWeight: "700", color: Colors.text, marginTop: 12 },
  loadErrorSub: { fontSize: 13, color: Colors.textMuted, marginTop: 4, textAlign: "center", paddingHorizontal: 32 },
  loadErrorRetryBtn: { marginTop: 20, backgroundColor: Colors.accent, borderRadius: BorderRadius.md, paddingVertical: 10, paddingHorizontal: 24 },
  loadErrorRetryText: { color: Colors.accentText, fontWeight: "700", fontSize: 14 },

  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    backgroundColor: Colors.card,
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  topBarCenter: { flex: 1 },
  topBarTitle: { color: Colors.text, fontSize: 16, fontWeight: "700" },
  topBarSub: { color: Colors.textMuted, fontSize: 12, marginTop: 1 },
  amountBadge: {
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: Colors.accent + "40",
  },
  amountText: { color: Colors.accent, fontSize: 14, fontWeight: "700" },

  staleBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: Colors.warningLight,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
  },
  staleBannerText: { color: Colors.warning, fontSize: 12, fontWeight: "600", flex: 1 },

  scroll: { flex: 1 },
  scrollContent: { padding: Spacing.lg, gap: Spacing.md, paddingBottom: 140 },

  sectionLabel: {
    color: Colors.textMuted,
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 1,
  },

  stopCard: {
    borderRadius: BorderRadius.lg,
    borderWidth: 2,
    overflow: "hidden",
  },
  stopCardDone: { borderColor: Colors.success + "60", backgroundColor: Colors.successLight + "40" },
  stopCardNext: { borderColor: Colors.accent + "60", backgroundColor: Colors.accentLight },
  stopCardPending: { borderColor: Colors.border, backgroundColor: Colors.surface },

  stopHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    padding: Spacing.md,
  },
  stopHeaderDone: { backgroundColor: Colors.success + "20" },
  stopHeaderNext: { backgroundColor: Colors.accent + "15" },
  stopHeaderPending: { backgroundColor: Colors.surfaceLight },

  stopSeq: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  stopSeqDone: { backgroundColor: Colors.success },
  stopSeqNext: { backgroundColor: Colors.accent },
  stopSeqPending: { backgroundColor: Colors.border },
  stopSeqText: { color: Colors.accentText, fontSize: 13, fontWeight: "700" },

  stopStoreName: { color: Colors.text, fontSize: 14, fontWeight: "700" },
  stopStoreAddr: { color: Colors.textMuted, fontSize: 12, marginTop: 1 },
  stopDistBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    marginTop: 4,
    alignSelf: "flex-start",
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  stopDistText: { color: Colors.accent, fontSize: 11, fontWeight: "700" },

  stopHeaderActions: { flexDirection: "row", gap: 6 },
  stopIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },

  stopItems: {
    padding: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.border + "60",
  },
  stopItemsLabel: {
    color: Colors.textMuted,
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 8,
  },
  stopItemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 2,
  },
  stopItemQty: { color: Colors.accent, fontSize: 13, fontWeight: "700", minWidth: 40 },
  stopItemName: { color: Colors.textSecondary, fontSize: 13, flex: 1 },

  codeSection: {
    padding: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.border + "60",
    gap: 8,
  },
  codeRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  codeLabel: { color: Colors.text, fontSize: 14, fontWeight: "600" },
  codeInputRow: { flexDirection: "row", gap: 10 },
  codeInput: {
    flex: 1,
    height: 50,
    borderWidth: 2,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    textAlign: "center",
    fontSize: 24,
    fontWeight: "700",
    letterSpacing: 8,
    color: Colors.text,
    backgroundColor: Colors.bg,
  },
  verifyBtn: {
    paddingHorizontal: 20,
    height: 50,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accent,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: Colors.accent,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 6,
    elevation: 3,
  },
  verifyBtnDisabled: { opacity: 0.5 },
  verifyBtnText: { color: Colors.accentText, fontSize: 15, fontWeight: "700" },
  codeErrRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  codeErrText: { color: Colors.danger, fontSize: 13 },

  waitingSection: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.border + "60",
  },
  waitingText: { color: Colors.textMuted, fontSize: 13, flex: 1 },

  stopDoneRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.sm,
  },
  stopDoneText: { color: Colors.success, fontSize: 12, fontWeight: "600" },

  deliveryCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1.5,
    borderColor: Colors.accent + "40",
    padding: Spacing.lg,
    gap: Spacing.md,
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 1,
    shadowRadius: 8,
    elevation: 3,
  },
  deliveryCardHeader: { flexDirection: "row", alignItems: "flex-start", gap: Spacing.md },
  deliveryIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  deliveryTitle: { color: Colors.text, fontSize: 16, fontWeight: "700" },
  deliveryAddr: { color: Colors.textSecondary, fontSize: 13, marginTop: 2, lineHeight: 18 },
  deliveryOtpBox: {
    marginTop: Spacing.md,
    padding: Spacing.sm,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.accentLight + "22",
    borderWidth: 1,
    borderColor: Colors.accent,
    gap: Spacing.xs,
  },
  deliveryOtpRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  deliveryOtpLabel: { color: Colors.text, fontSize: 13, fontWeight: "700" },
  deliveryOtpInputRow: { flexDirection: "row", gap: Spacing.sm, marginTop: 4 },
  deliveryOtpInput: {
    flex: 1,
    height: 46,
    borderRadius: BorderRadius.sm,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.surface,
    color: Colors.text,
    fontSize: 22,
    fontWeight: "800",
    letterSpacing: 8,
    textAlign: "center",
  },
  deliveryOtpErrRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 4 },
  deliveryOtpErrText: { color: Colors.danger, fontSize: 12 },
  deliveryOtpVerifiedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: Spacing.md,
    padding: Spacing.sm,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.success + "18",
  },
  deliveryOtpVerifiedText: { color: Colors.success, fontSize: 13, fontWeight: "700" },
  deliveryActions: { flexDirection: "row", gap: Spacing.sm, marginTop: Spacing.md },
  navBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: Spacing.md,
    height: 50,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.bg,
  },
  navBtnText: { color: Colors.text, fontSize: 14, fontWeight: "600" },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    height: 50,
    paddingHorizontal: Spacing.md,
    shadowColor: Colors.accent,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 6,
    elevation: 4,
  },
  primaryBtnFlex: { flex: 1 },
  primaryBtnDisabled: { opacity: 0.6 },
  primaryBtnText: { color: Colors.accentText, fontSize: 15, fontWeight: "700" },

  hintText: {
    color: Colors.textMuted,
    fontSize: 13,
    textAlign: "center",
    fontStyle: "italic",
  },

  completedWrap: {
    alignItems: "center",
    paddingVertical: Spacing.xl * 2,
    gap: Spacing.md,
  },
  completedIconWrap: {
    width: 90,
    height: 90,
    borderRadius: 45,
    backgroundColor: Colors.successLight,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.sm,
  },
  completedTitle: { color: Colors.text, fontSize: 26, fontWeight: "800" },
});
