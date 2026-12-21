import { useState, useEffect, useRef, useCallback } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Animated,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  TextInput,
  RefreshControl,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Stack, useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import * as Location from "expo-location";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH, Typography } from "../../constants/theme";
import { PressableScale } from "../../components/ui";
import { ANSWER_REQUEST, apiFetch, POLL_REQUEST, withTimeout } from "../../constants/api";
import { getSession } from "../../session";
import { useRiderVerificationGate } from "../../lib/useRiderVerificationGate";
import { useSmartPoll } from "../../lib/useSmartPoll";
import { callNumber, openNavigation } from "../../lib/openLink";
import CodCollectionBox, { isCodSettled, type CodCollection } from "../../components/CodCollectionBox";
import { RideWeatherWarning } from "../../components/weather/RideWeatherWarning";
import { haversineKm, fmtDist } from "../../lib/geo";
import { useRetryCountdown, fmtCountdown } from "../../lib/useRetryCountdown";
import { goBackOr, holdDeliveryRequest, openHome, useHardwareBack } from "../../lib/navigation";
import { isDeliveredStatus, shouldReadBack, unconfirmedStepMessage } from "../../lib/orderAnswerRules";
import { quantityText } from "../../lib/orderText";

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
  onBusyChange,
  readBack,
}: {
  stop: StoreStop;
  orderId: string;
  token: string;
  isNext: boolean;
  onDone: () => void;
  /** Re-reads the pickup sequence (and shows it); null when that read fails. */
  readBack: () => Promise<{ stops: StoreStop[] } | null>;
  driverLat: number | null;
  driverLng: number | null;
  /** Tells the screen a pickup-code check is in flight, so back waits for it. */
  onBusyChange?: (key: string, busy: boolean) => void;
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
    onBusyChange?.(stop.allocation_id, true);
    setCodeErr("");
    try {
      const res = await apiFetch<{ success: boolean }>(
        `/delivery-partner/orders/${orderId}/stores/${stop.allocation_id}/verify-code`,
        { method: "POST", body: { code }, ...ANSWER_REQUEST },
        token
      );
      if (res.success) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        onDone();
      }
    } catch (e: any) {
      if (e?.retryAfterSeconds) retryCountdown.start(e.retryAfterSeconds);
      if (shouldReadBack(e)) {
        // No answer: the store may already show this stop as collected (the
        // server keeps going after the app stops waiting). Look before
        // saying anything; a timeout must never read as "Incorrect code".
        const fresh = await readBack();
        if (fresh?.stops.some((s) => s.allocation_id === stop.allocation_id && s.picked_up)) {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          return;
        }
        setCodeErr(unconfirmedStepMessage("pickup"));
        return;
      }
      setCodeErr(e?.error || e?.message || "Incorrect code — try again");
    } finally {
      verifyingRef.current = false;
      setVerifying(false);
      onBusyChange?.(stop.allocation_id, false);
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
            <Text style={styles.stopItemQty}>{quantityText(item)}</Text>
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
  const { orderId } = useLocalSearchParams<{ orderId: string }>();
  // This screen's gate polls while it is on top; the tabs layout's gate
  // underneath goes quiet while covered (both are focus-gated), so a
  // suspension mid-delivery is still noticed, by one gate, not two.
  const {
    checking: verificationChecking,
    verified: verificationVerified,
    checkFailed: verificationCheckFailed,
    refresh: refreshVerification,
  } = useRiderVerificationGate("require-verified");
  // "Couldn't verify" Try again: shows it is working, and one check at a time.
  const [verifyRetrying, setVerifyRetrying] = useState(false);
  const retryVerification = async () => {
    if (verifyRetrying) return;
    setVerifyRetrying(true);
    try {
      await refreshVerification({ fresh: true });
    } finally {
      setVerifyRetrying(false);
    }
  };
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
  // Set once the order ended without this rider: stops the poll below.
  const [pollStopped, setPollStopped] = useState(false);
  const slideAnim = useRef(new Animated.Value(30)).current;
  const fadeAnim = useRef(new Animated.Value(0)).current;

  // Back never drops a delivery mid-request. While Mark Delivered, the
  // delivery OTP, a pickup code or a cash/QR step is waiting for the server,
  // back (arrow, Android button, iOS swipe) is held: leaving hid the answer,
  // so a failed "delivered" went unseen. Otherwise back pops to the screen
  // underneath, or goes Home when this screen was opened with nothing under
  // it (a push tap on a cold start).
  const [busyParts, setBusyParts] = useState<Record<string, boolean>>({});
  const markBusy = useCallback((key: string, busy: boolean) => {
    setBusyParts((prev) => (!!prev[key] === busy ? prev : { ...prev, [key]: busy }));
  }, []);
  const markCodBusy = useCallback((busy: boolean) => markBusy("cod", busy), [markBusy]);
  const requestInFlight = delivering || otpVerifying || Object.values(busyParts).some(Boolean);
  const requestInFlightRef = useRef(requestInFlight);
  requestInFlightRef.current = requestInFlight;
  // A Home/Profile push tap would close this screen the same way: hold those
  // taps too (lib/navigation.ts openTapTarget) until the answer is in.
  useEffect(() => (requestInFlight ? holdDeliveryRequest() : undefined), [requestInFlight]);
  const leave = useCallback(() => {
    if (!requestInFlightRef.current) goBackOr("/(tabs)/home");
  }, []);
  useHardwareBack(() => {
    leave();
    return true;
  });

  // Fires once per screen even if several polls notice the same thing.
  const orderGoneRef = useRef(false);
  const handleOrderGone = useCallback(
    (message: string) => {
      if (orderGoneRef.current) return;
      orderGoneRef.current = true;
      setPollStopped(true);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      Alert.alert("Delivery ended", message, [
        { text: "OK", onPress: openHome },
      ]);
    },
    []
  );

  // Returns what it read (null when the read failed or the order ended), so
  // a step whose answer was lost can check whether it went through.
  const loadSequence = useCallback(
    async (t: string, silent = false): Promise<{ order: ActiveOrder; stops: StoreStop[] } | null> => {
      let loaded: { order: ActiveOrder; stops: StoreStop[] } | null = null;
      try {
        // Background polls: 12 s, no second wait after a timeout (the next
        // tick asks again); the first load keeps the default retries.
        const res = await apiFetch<{ order: ActiveOrder; stops: StoreStop[] }>(
          `/delivery-partner/orders/${orderId}/pickup-sequence`,
          silent ? { ...POLL_REQUEST } : {},
          t
        );
        // The order can end without this rider's involvement: cancelled by
        // the customer/admin, or reassigned to another rider. Previously the
        // screen kept showing the pickup sequence and let the rider carry on
        // collecting items. Stop here and send them back to Home.
        if (TERMINAL_NOT_OURS_STATUSES.has(String(res.order?.status ?? "").toLowerCase())) {
          handleOrderGone("This order was cancelled. You've been returned to Home.");
          return null;
        }
        loaded = { order: res.order, stops: res.stops };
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
          return null;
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
      return loaded;
    },
    [orderId, slideAnim, fadeAnim, handleOrderGone]
  );

  const refreshLocation = useCallback(async () => {
    try {
      // get*, not request*: this runs on a 10s timer, and request* would
      // re-prompt a rider who denied permission on every tick (Android).
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== "granted") return;
      // Bounded: this runs inside the poll, which waits for it before the next tick.
      const loc = await withTimeout(Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }), 10_000);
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
  }, [loadSequence, refreshLocation]);

  // Once the order is delivered, the 10s pickup-sequence poll below has
  // nothing left to do — a rider lingering on the "Order Delivered!" screen
  // would otherwise keep polling indefinitely for no functional reason.
  const isDeliveryComplete = order?.status === "order_delivered" || order?.status === "completed";
  // Pickup sequence + on-screen distance every 10 s: one round at a time (a
  // tick is skipped while the last one waits), paused in the background, and
  // refreshed at once on return to the app.
  const pollSequence = useCallback(
    () => Promise.all([loadSequence(token, true), refreshLocation()]),
    [token, loadSequence, refreshLocation]
  );
  useSmartPoll(pollSequence, { intervalMs: 10_000, enabled: !!token && !isDeliveryComplete && !pollStopped });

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
            await apiFetch(`/delivery-partner/orders/${orderId}/delivered`, { method: "POST", ...ANSWER_REQUEST }, token);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            await loadSequence(token);
          } catch (err: any) {
            if (shouldReadBack(err)) {
              // No answer (or a 5xx): the delivery may have been recorded
              // anyway. Read the order back; if it is delivered, the
              // delivered screen shows and nothing else needs saying. A
              // timeout used to show "Request timed out" over a finished
              // delivery, and a second tap then errored too.
              const fresh = await loadSequence(token, true);
              if (fresh && isDeliveredStatus(fresh.order.status)) {
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                return;
              }
              Alert.alert("Couldn't mark delivered", unconfirmedStepMessage("delivered"));
              return;
            }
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
        { method: "POST", body: { otp: deliveryOtp }, ...ANSWER_REQUEST },
        token
      );
      if (res.success) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setOtpVerified(true);
      }
    } catch (e: any) {
      if (e?.retryAfterSeconds) otpRetryCountdown.start(e.retryAfterSeconds);
      if (shouldReadBack(e)) {
        // Same as Mark Delivered: look before saying it failed. loadSequence
        // marks the OTP verified when the server has it so.
        const fresh = await loadSequence(token, true);
        if (fresh?.order.delivery_otp_verified) {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          return;
        }
        setOtpErr(unconfirmedStepMessage("otp"));
        return;
      }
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

  // The spinner and error states get the same top bar as the screen, so
  // there is always a way out: they had none (iOS has no back button), and
  // opened from a push tap with nothing underneath the screen was a dead end.
  const stateTopBar = (
    <View style={styles.topBar}>
      <TouchableOpacity
        style={styles.backBtn}
        onPress={leave}
        accessibilityRole="button"
        accessibilityLabel="Back"
      >
        <MaterialCommunityIcons name="arrow-left" size={22} color={Colors.text} />
      </TouchableOpacity>
      <View style={styles.topBarCenter}>
        <Text style={styles.topBarTitle}>{order ? `#${order.order_code}` : "Delivery"}</Text>
      </View>
    </View>
  );

  // !verificationVerified closes the narrower gap where verificationChecking
  // is already false (cache warm) but the cached result itself says
  // not-yet-verified — see useRiderVerificationGate's own AppState handling
  // for the broader "went stale while backgrounded" case.
  if (!loading && loadError && !order) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.responsiveWrap}>
          {stateTopBar}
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
        </View>
      </SafeAreaView>
    );
  }

  // The gate never redirects on a failed check, and with no cached verdict
  // (a cold start from a "new order" push on a weak link) this screen used to
  // sit on its spinner for good. Same retry state as the tabs layout's.
  if (!verificationChecking && !verificationVerified && verificationCheckFailed) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.responsiveWrap}>
          {stateTopBar}
          <View style={styles.centered}>
            <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.accent} />
            <Text style={styles.loadErrorText}>Couldn&apos;t verify your account</Text>
            <Text style={styles.loadErrorSub}>Check your connection and try again.</Text>
            <TouchableOpacity
              style={[styles.loadErrorRetryBtn, verifyRetrying && { opacity: 0.7 }]}
              onPress={() => void retryVerification()}
              disabled={verifyRetrying}
              accessibilityRole="button"
              accessibilityState={{ busy: verifyRetrying, disabled: verifyRetrying }}
            >
              {verifyRetrying ? (
                <ActivityIndicator color={Colors.accentText} size="small" />
              ) : (
                <Text style={styles.loadErrorRetryText}>Try Again</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </SafeAreaView>
    );
  }

  if (verificationChecking || !verificationVerified || loading || !order) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.responsiveWrap}>
          {stateTopBar}
          <View style={styles.centered}>
            <ActivityIndicator color={Colors.accent} size="large" />
          </View>
        </View>
      </SafeAreaView>
    );
  }

  const nextIdx = stops.findIndex((s) => !s.picked_up);
  const doneCount = stops.filter((s) => s.picked_up).length;
  const isCompleted = isDeliveryComplete;
  // Nothing left to collect: the header chip turns green ("paid"), like the
  // paid row in CodCollectionBox. "Collect ₹X" and the raw total stay saffron.
  const paidState =
    order.amount_to_collect != null &&
    (order.amount_to_collect <= 0 ||
      order.cod_collection?.status === "paid_upi" ||
      order.cod_collection?.status === "cash_collected");

  return (
    <SafeAreaView style={styles.safe}>
      <Stack.Screen options={{ gestureEnabled: !requestInFlight }} />
      {/* With edge-to-edge Android no longer resizes the window, so the
          doorstep OTP and pickup code fields stayed under the keyboard.
          KeyboardAvoidingView measures its own frame relative to its parent,
          so it must sit directly under the SafeAreaView: nested below the
          top bar its padding came out short by the bar and banner heights.
          Android only: iOS already uses automaticallyAdjustKeyboardInsets on
          the ScrollView, and doing both left blank scroll space under the content. */}
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "android" ? "padding" : undefined}
      >
      <View style={styles.responsiveWrap}>
      <View style={styles.topBar}>
        <TouchableOpacity
          style={[styles.backBtn, requestInFlight && { opacity: 0.4 }]}
          onPress={leave}
          disabled={requestInFlight}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <MaterialCommunityIcons name="arrow-left" size={22} color={Colors.text} />
        </TouchableOpacity>
        <View style={styles.topBarCenter}>
          <Text style={styles.topBarTitle}>#{order.order_code}</Text>
          <Text style={styles.topBarSub}>
            {isCompleted ? "Delivered" : order.all_picked_up ? "Delivering" : `${doneCount}/${order.total_stores} stops done`}
          </Text>
        </View>
        {!isCompleted && (
          <View style={[styles.amountBadge, paidState && styles.amountBadgePaid]}>
            <Text style={[styles.amountText, paidState && styles.amountTextPaid]}>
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
          <MaterialCommunityIcons name="wifi-alert" size={14} color={Colors.warningText} />
          <Text style={styles.staleBannerText}>Connection issue — this screen may be showing outdated info</Text>
        </View>
      )}
      {!isCompleted && <RideWeatherWarning />}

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
              <PressableScale
                style={styles.primaryBtn}
                // openHome (dismissTo), not replace: this screen sits on top of the tabs,
                // and replace() swapped it for a SECOND copy of the tabs while
                // the first stayed mounted underneath. Every finished delivery
                // added another Home, each with its own GPS watcher and polls,
                // and the back button walked through them one by one.
                onPress={openHome}
              >
                <MaterialCommunityIcons name="home" size={18} color={Colors.accentText} />
                <Text style={styles.primaryBtnText}>Back to Home</Text>
              </PressableScale>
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
                    readBack={() => loadSequence(token, true)}
                    driverLat={driverLat}
                    driverLng={driverLng}
                    onBusyChange={markBusy}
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
                      onBusyChange={markCodBusy}
                    />
                  ) : null}

                  <View style={styles.deliveryActions}>
                    <TouchableOpacity style={styles.navBtn} onPress={openCustomerNav} activeOpacity={0.8}>
                      <MaterialCommunityIcons name="navigation-variant" size={16} color={Colors.accent} />
                      <Text style={styles.navBtnText}>Navigate</Text>
                    </TouchableOpacity>
                    <PressableScale
                      containerStyle={styles.primaryBtnFlex}
                      style={[styles.primaryBtn, (!otpVerified || delivering || codStepPending) && styles.primaryBtnDisabled]}
                      onPress={markDelivered}
                      disabled={!otpVerified || delivering || codStepPending}
                      accessibilityState={{ busy: delivering, disabled: !otpVerified || delivering || codStepPending }}
                    >
                      {delivering ? (
                        <ActivityIndicator color={Colors.accentText} size="small" />
                      ) : (
                        <>
                          <MaterialCommunityIcons name="check-circle" size={18} color={Colors.accentText} />
                          <Text style={styles.primaryBtnText} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
                            Mark Delivered
                          </Text>
                        </>
                      )}
                    </PressableScale>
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
      </KeyboardAvoidingView>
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

  // Same bar, back button and title as components/ScreenHeader (stack).
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    backgroundColor: Colors.card,
  },
  backBtn: { width: 44, height: 44, borderRadius: BorderRadius.md, alignItems: "center", justifyContent: "center" },
  topBarCenter: { flex: 1 },
  topBarTitle: { ...Typography.heading, color: Colors.text },
  topBarSub: { color: Colors.textMuted, fontSize: 12, marginTop: 1 },
  amountBadge: {
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
  },
  amountText: { color: Colors.accentInk, fontSize: 14, fontWeight: "700" },
  // Paid / prepaid / cash collected: green, like the paid row in the card below.
  amountBadgePaid: { backgroundColor: Colors.successLight, borderColor: Colors.successBorder },
  amountTextPaid: { color: Colors.successText },

  staleBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: Colors.warningLight,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
  },
  staleBannerText: { color: Colors.warningText, fontSize: 12, fontWeight: "600", flex: 1 },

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
  stopCardDone: { borderColor: Colors.successBorder, backgroundColor: Colors.successLight },
  stopCardNext: { borderColor: Colors.accentBorder, backgroundColor: Colors.accentLight },
  stopCardPending: { borderColor: Colors.border, backgroundColor: Colors.surface },

  stopHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    padding: Spacing.md,
  },
  stopHeaderDone: { backgroundColor: Colors.successLight },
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
  stopDistText: { color: Colors.accentInk, fontSize: 11, fontWeight: "700" },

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
  stopItemQty: { color: Colors.accentInk, fontSize: 13, fontWeight: "700", minWidth: 40 },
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
    backgroundColor: Colors.card,
  },
  verifyBtn: {
    paddingHorizontal: 20,
    height: 50,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accent,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  verifyBtnDisabled: { opacity: 0.5 },
  verifyBtnText: { color: Colors.accentText, fontSize: 15, fontWeight: "700" },
  codeErrRow: { flexDirection: "row", alignItems: "center", gap: 4 },
  codeErrText: { color: Colors.dangerText, fontSize: 13 },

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
  stopDoneText: { color: Colors.successText, fontSize: 12, fontWeight: "600" },

  deliveryCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1.5,
    borderColor: Colors.accentBorder,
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
  deliveryOtpErrText: { color: Colors.dangerText, fontSize: 12 },
  deliveryOtpVerifiedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: Spacing.md,
    padding: Spacing.sm,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.successLight,
  },
  deliveryOtpVerifiedText: { color: Colors.successText, fontSize: 13, fontWeight: "700" },
  deliveryActions: { flexDirection: "row", gap: Spacing.sm, marginTop: Spacing.md },
  navBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    // Narrow, so "Mark Delivered" beside it fits on one line at 360dp.
    paddingHorizontal: Spacing.sm,
    height: 50,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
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
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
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
