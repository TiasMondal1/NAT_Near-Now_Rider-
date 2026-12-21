import { useState, useRef, useEffect } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
  ActivityIndicator,
  Alert,
  Animated,
  ScrollView,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../constants/theme";
import { apiFetch } from "../constants/api";
import { clearSession, saveSession } from "../session";
import { resolveAuthenticatedRoute } from "../lib/riderVerification";
import { goBackOr, resetTo, useHardwareBack } from "../lib/navigation";
import {
  describeVerifyFailure,
  POST_LOGIN_REQUEST,
  registrationCheckFromError,
  SEND_OTP_TIMEOUT_MS,
  sendOtpErrorMessage,
  STILL_UNREACHABLE,
  VerifyAttemptsFailed,
  verifyOtpWithRetry,
  type RegistrationCheck,
} from "../lib/otpVerify";

const OTP_LENGTH = 6;

type VerifyOtpResponse = {
  success: boolean;
  mode?: string;
  token?: string;
  phone?: string;
  signupTicket?: string;
  supabaseSession?: { access_token: string; refresh_token: string };
  user?: {
    id: string;
    name: string;
    role: "customer" | "shopkeeper" | "delivery_partner";
    phone?: string;
    email?: string;
  };
};

function toStoredSupabaseSession(supabaseSession?: { access_token: string; refresh_token: string }) {
  return supabaseSession
    ? { accessToken: supabaseSession.access_token, refreshToken: supabaseSession.refresh_token }
    : undefined;
}

async function hasRegisteredRiderProfile(token: string): Promise<boolean> {
  // Bounded (12 s, one quick retry on a fast failure only): this runs after
  // the code was accepted, and a default GET could hold the spinner ~47 s.
  const profileRes = await apiFetch<{
    success?: boolean;
    profile?: {
      user_id?: string;
      name?: string;
      status?: string | null;
      verification_document?: string | null;
      address?: string | null;
    };
  }>("/delivery-partner/profile", { ...POST_LOGIN_REQUEST }, token);

  const profile = profileRes?.profile;
  if (!profileRes?.success || !profile) return false;

  // Registration and document upload are separate steps. A rider profile
  // created by /signup/complete counts as registered even before KYC upload.
  // Only `user_id` is checked (not `name`, which comes from a separate
  // app_users join in getProfile) — `user_id` is always populated directly
  // from the authenticated session's own riderId regardless of whether that
  // join succeeds, so it's the reliable signal here. Found 2026-07-31: a
  // production issue where that app_users join was silently failing made
  // `name` always undefined, so requiring it here permanently rejected every
  // real, registered rider as "not registered" — see getProfile's own fix.
  return Boolean(profile.user_id);
}

/** hasRegisteredRiderProfile as registered / not_registered / unknown (no answer, 5xx). */
async function checkRegistration(token: string): Promise<RegistrationCheck> {
  try {
    return (await hasRegisteredRiderProfile(token)) ? "registered" : "not_registered";
  } catch (err) {
    console.warn("[otp] hasRegisteredRiderProfile check failed:", err);
    return registrationCheckFromError(err);
  }
}

/** A verified "new user" login whose registration check got no answer: kept in memory only. */
type PendingLogin = { res: VerifyOtpResponse & { token: string } };

export default function OTPScreen() {
  const params = useLocalSearchParams<{ phone: string; flow?: "new" | "existing" }>();
  const phone = params.phone;
  const flow = params.flow;

  const [digits, setDigits] = useState<string[]>(Array(OTP_LENGTH).fill(""));
  const [loading, setLoading] = useState(false);
  const [countdown, setCountdown] = useState(60);
  const inputsRef = useRef<(TextInput | null)[]>(Array(OTP_LENGTH).fill(null));
  // React state alone can't guard against a double-submit: `loading` doesn't
  // take effect until the next render commits, so a fast double-tap (or the
  // auto-submit effect below firing right alongside a manual tap) can pass
  // the `loading` check twice before the button actually disables. Same
  // pattern/fix as the accept-offer race in the rider home screen.
  const verifyingRef = useRef(false);
  // Same guard for Resend: a double tap sent (and billed) two OTP SMS.
  const resendingRef = useRef(false);
  const [resending, setResending] = useState(false);
  // Shown under the boxes (was a blocking Alert that also always cleared the
  // code, even after a timeout where the code was still good).
  const [error, setError] = useState<string | undefined>();
  // "You're signed in, but we couldn't reach Near & Now": Try again repeats
  // only the account lookup, never the (already used) code.
  const [pendingLogin, setPendingLogin] = useState<PendingLogin | null>(null);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);

  // Back goes to the phone screen (pop, or replace when the stack is gone),
  // never out of the app. Ignored while the code is being checked: the answer
  // would route the rider on from under the phone screen.
  useHardwareBack(() => {
    if (!verifyingRef.current && !openingRef.current) goBackOr("/phone");
    return true;
  });

  const fadeAnim = useRef(new Animated.Value(0)).current;
  const slideAnim = useRef(new Animated.Value(40)).current;

  useEffect(() => {
    Animated.parallel([
      Animated.timing(fadeAnim, { toValue: 1, duration: 500, useNativeDriver: true }),
      Animated.spring(slideAnim, { toValue: 0, tension: 50, friction: 8, useNativeDriver: true }),
    ]).start();
  }, [fadeAnim, slideAnim]);

  // Single interval that stops itself at zero. Keying the effect on
  // `countdown` recreated the interval every second.
  const countdownActive = countdown > 0;
  useEffect(() => {
    if (!countdownActive) return;
    const timer = setInterval(() => {
      setCountdown((c) => {
        if (c <= 1) {
          clearInterval(timer);
          return 0;
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [countdownActive]);

  const otp = digits.join("");
  const isComplete = otp.length === OTP_LENGTH;

  // Auto-submit when all 6 digits are filled (handles autofill + manual entry)
  useEffect(() => {
    if (isComplete && !loading) {
      Keyboard.dismiss();
      handleVerify(otp);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otp]);

  const handleDigitChange = (index: number, value: string) => {
    const only = value.replace(/[^0-9]/g, "");
    if (error) setError(undefined);

    if (only.length > 1) {
      // SMS autofill or paste — distribute across all boxes from position 0
      const next = Array(OTP_LENGTH).fill("");
      for (let i = 0; i < OTP_LENGTH; i++) next[i] = only[i] ?? "";
      setDigits(next);
      inputsRef.current[Math.min(only.length - 1, OTP_LENGTH - 1)]?.focus();
      return;
    }

    const next = [...digits];
    next[index] = only;
    setDigits(next);

    if (only && index < OTP_LENGTH - 1) {
      inputsRef.current[index + 1]?.focus();
    }
  };

  const handleKeyPress = (index: number, key: string) => {
    if (key === "Backspace" && !digits[index] && index > 0) {
      inputsRef.current[index - 1]?.focus();
    }
  };

  const rejectUnregisteredExistingUser = async () => {
    await clearSession();
    Alert.alert(
      "Not registered",
      "This phone number is not registered as a delivery partner. Please use New User Registration first.",
      // resetTo: a replace swapped only this screen, leaving [phone, phone].
      [{ text: "OK", onPress: () => resetTo("/phone") }]
    );
  };

  // A registered rider who came in through "New User": log them in instead of
  // opening signup again.
  const finishRegisteredLogin = async (res: VerifyOtpResponse & { token: string }) => {
    try {
      await saveSession({
        token: res.token,
        supabaseSession: toStoredSupabaseSession(res.supabaseSession),
        user: {
          ...res.user!,
          role: "delivery_partner",
        },
        needsSignupCompletion: false,
      });
      // resetTo: the phone screen stays out of history, so back on
      // Home leaves the app instead of flashing the login screen.
      resetTo(await resolveAuthenticatedRoute(res.token));
    } catch (routeErr) {
      // Session is already saved by this point (or saveSession itself
      // failed, in which case the session-restore on next app launch
      // will retry) — a routing-resolution failure here means we
      // genuinely don't know where to send them, but they ARE
      // logged in. Land on a safe, always-reachable screen instead
      // of reporting a fake OTP failure and clearing their code.
      console.warn("[otp] post-login route resolution failed:", routeErr);
      resetTo("/(tabs)/home");
    }
  };

  // Keep the OTP token — signup/complete needs it (returns 403 without auth).
  // Mark incomplete so splash/root layout force /signup until registration finishes.
  const openSignup = async (res: VerifyOtpResponse) => {
    if (res.token && res.user) {
      await saveSession({
        token: res.token,
        user: {
          ...res.user,
          role: "delivery_partner",
          phone: res.user.phone || phone,
        },
        needsSignupCompletion: true,
        signupTicket: res.signupTicket || "",
      });
    } else {
      await clearSession();
    }

    resetTo({
      pathname: "/signup",
      params: {
        phone: res.phone || phone,
        signupTicket: res.signupTicket || "",
      },
    });
  };

  /**
   * The "New User" flow after the code was accepted. The token is only saved
   * once the registration check gives a clean answer: an unknown result used
   * to fall back to signup after two slow tries, a dead end for a rider who
   * is already registered (and the forced signup could not be left).
   * "unknown" means nothing was saved or opened; the caller offers Try again.
   */
  const continueNewUserLogin = async (res: VerifyOtpResponse): Promise<"done" | "unknown"> => {
    if (res.token && res.user?.role === "delivery_partner") {
      const registration = await checkRegistration(res.token);
      if (registration === "registered") {
        await finishRegisteredLogin({ ...res, token: res.token });
        return "done";
      }
      if (registration === "unknown") return "unknown";
    }
    await openSignup(res);
    return "done";
  };

  const handleVerify = async (code = otp) => {
    if (code.length !== OTP_LENGTH || verifyingRef.current || pendingLogin) return;
    verifyingRef.current = true;
    setLoading(true);
    setError(undefined);
    try {
      // A try that gets no answer is sent once more with the same code
      // (lib/otpVerify.ts); an HTTP answer is never repeated.
      const { res } = await verifyOtpWithRetry((timeoutMs) =>
        apiFetch<VerifyOtpResponse>("/api/auth/verify-otp", {
          method: "POST",
          body: { phone, otp: code, role: "delivery_partner", name: "Delivery Partner" },
          timeoutMs,
          retries: 0,
        })
      );

      const mode = String(res.mode || "").toLowerCase();
      const isSignupMode = mode === "signup" || Boolean(res.signupTicket && !res.token);
      const isDeliveryPartner = res.user?.role === "delivery_partner";

      // ── New registration flow ──────────────────────────────────────────
      if (flow === "new") {
        if ((await continueNewUserLogin(res)) === "unknown" && res.token) {
          // Signed in, account not reachable: stay here (token in memory
          // only) with a Try again that repeats just the lookup.
          setPendingLogin({ res: { ...res, token: res.token } });
        }
        return;
      }

      // ── Existing user login flow ───────────────────────────────────────
      // Unregistered phones must not log in — force New User Registration.
      if (isSignupMode || !res.token || !isDeliveryPartner) {
        await rejectUnregisteredExistingUser();
        return;
      }

      // The OTP is already verified at this point (res.token was issued by
      // the backend for this exact phone+role) — only a *clean, successful*
      // check that genuinely finds no profile should reject the login as
      // "not registered". A THROWN error here (transient network/timeout)
      // must not be treated the same way — that previously bounced a real,
      // fully-registered rider to "Not registered, use New User
      // Registration" (via the outer catch's generic error) purely because
      // of a network blip, which is actively misleading given their OTP
      // and account are both genuinely valid. On a throw, proceed with
      // login instead — resolveAuthenticatedRoute below will correctly
      // route them once real data is reachable, and falls back safely if
      // it isn't.
      let registered = true;
      try {
        registered = await hasRegisteredRiderProfile(res.token);
      } catch (checkErr) {
        console.warn("[otp] hasRegisteredRiderProfile check failed, proceeding with login:", checkErr);
      }
      if (!registered) {
        await rejectUnregisteredExistingUser();
        return;
      }

      await saveSession({
        token: res.token,
        supabaseSession: toStoredSupabaseSession(res.supabaseSession),
        user: {
          ...res.user!,
          role: "delivery_partner",
        },
        needsSignupCompletion: false,
      });
      // Registered but unverified → pending-verification (docs). Verified → home.
      try {
        resetTo(await resolveAuthenticatedRoute(res.token));
      } catch (routeErr) {
        // Session is already saved above — a routing-resolution failure
        // here (e.g. the profile fetch inside checkRiderVerification
        // timing out) means we genuinely don't know which screen to send
        // them to, but they ARE logged in. Land on a safe, always-reachable
        // screen instead of reporting a fake OTP/verification failure and
        // clearing their code — this is the exact failure mode a real user
        // reported (backend login succeeded per session_token_issued_at,
        // but the app showed "Verification Failed").
        console.warn("[otp] post-login route resolution failed:", routeErr);
        resetTo("/(tabs)/home");
      }
      return;
    } catch (err: unknown) {
      // A failure after the code was accepted (saving the login) means the
      // code is spent, so it says to get a new one, as a 5xx does.
      const failure =
        err instanceof VerifyAttemptsFailed
          ? describeVerifyFailure(err.error, err.retried)
          : describeVerifyFailure({ status: 500 }, false);
      setError(failure.message);
      if (failure.enableResend) setCountdown(0);
      if (failure.clearDigits) {
        setDigits(Array(OTP_LENGTH).fill(""));
        inputsRef.current[0]?.focus();
      }
    } finally {
      verifyingRef.current = false;
      setLoading(false);
    }
  };

  // "Try again" on the signed-in notice: the account lookup only.
  const handleOpenAccount = async () => {
    if (!pendingLogin || openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    setError(undefined);
    try {
      if ((await continueNewUserLogin(pendingLogin.res)) === "unknown") setError(STILL_UNREACHABLE);
    } catch (err) {
      console.warn("[otp] opening the account failed:", err);
      setError(STILL_UNREACHABLE);
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };

  const handleResend = async () => {
    if (countdown > 0 || resendingRef.current) return;
    resendingRef.current = true;
    setResending(true);
    try {
      // Never re-sent on its own (SMS cost, rate limit): one longer wait.
      await apiFetch<{ success: boolean }>("/api/auth/send-otp", {
        method: "POST",
        body: { phone },
        timeoutMs: SEND_OTP_TIMEOUT_MS,
        retries: 0,
      });
      setCountdown(60);
      setError(undefined);
      setDigits(Array(OTP_LENGTH).fill(""));
      inputsRef.current[0]?.focus();
    } catch (err) {
      Alert.alert("Couldn't resend the code", sendOtpErrorMessage(err));
    } finally {
      resendingRef.current = false;
      setResending(false);
    }
  };

  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      <KeyboardAvoidingView
        style={styles.flex}
        // "padding" on Android too: with edge-to-edge (SDK 54) adjustResize no
        // longer shrinks the window, so the keys covered the boxes and Verify.
        // Padding is the keyboard's measured overlap with this view, so it is
        // 0 on a phone that still resizes (no double shrink, unlike "height").
        behavior="padding"
        keyboardVerticalOffset={Platform.OS === "ios" ? 8 : 0}
      >
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          showsVerticalScrollIndicator={false}
          automaticallyAdjustKeyboardInsets
        >
          <TouchableOpacity
            onPress={() => {
              if (!verifyingRef.current && !openingRef.current) goBackOr("/phone");
            }}
            style={styles.backBtn}
            accessibilityRole="button"
            accessibilityLabel="Back"
          >
            <MaterialCommunityIcons name="arrow-left" size={24} color={Colors.text} />
          </TouchableOpacity>

          <Animated.View
            style={[styles.content, { opacity: fadeAnim, transform: [{ translateY: slideAnim }] }]}
          >
            <View style={styles.lockIcon}>
              <MaterialCommunityIcons name="shield-lock-outline" size={32} color={Colors.accent} />
            </View>
            <Text style={styles.title}>Verification</Text>
            <Text style={styles.subtitle}>
              Enter the 6-digit code sent to{"\n"}
              <Text style={styles.phoneHighlight}>{phone}</Text>
            </Text>

            {pendingLogin ? (
              <>
                <View style={styles.notice} accessibilityLiveRegion="polite">
                  <MaterialCommunityIcons name="wifi-alert" size={18} color={Colors.warningText} />
                  <View style={styles.flex}>
                    <Text style={styles.noticeTitle}>You&apos;re signed in</Text>
                    <Text style={styles.noticeText}>
                      We couldn&apos;t reach Near &amp; Now to open your account. Check your internet and try again.
                    </Text>
                  </View>
                </View>
                {error ? <Text style={styles.errorText}>{error}</Text> : null}
                <TouchableOpacity
                  style={[styles.button, opening && styles.buttonDisabled]}
                  onPress={handleOpenAccount}
                  disabled={opening}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityState={{ busy: opening, disabled: opening }}
                >
                  {opening ? (
                    <ActivityIndicator color={Colors.accentText} />
                  ) : (
                    <Text style={styles.buttonText}>Try again</Text>
                  )}
                </TouchableOpacity>
              </>
            ) : (
              <>
                <View style={styles.otpRow}>
                  {digits.map((d, idx) => (
                    <TextInput
                      key={idx}
                      ref={(el) => { inputsRef.current[idx] = el; }}
                      style={[styles.otpInput, d ? styles.otpInputFilled : null, error ? styles.otpInputError : null]}
                      keyboardType="number-pad"
                      value={d}
                      onChangeText={(v) => handleDigitChange(idx, v)}
                      onKeyPress={({ nativeEvent }) => handleKeyPress(idx, nativeEvent.key)}
                      autoFocus={idx === 0}
                      textContentType="oneTimeCode"
                      autoComplete={idx === 0 ? "sms-otp" : "off"}
                      importantForAutofill={idx === 0 ? "yes" : "no"}
                      selectTextOnFocus
                    />
                  ))}
                </View>

                {error ? (
                  <Text style={styles.errorText} accessibilityLiveRegion="polite">
                    {error}
                  </Text>
                ) : null}

                <TouchableOpacity
                  style={[styles.button, !isComplete && styles.buttonDisabled]}
                  onPress={() => handleVerify()}
                  disabled={!isComplete || loading}
                  activeOpacity={0.8}
                >
                  {loading ? (
                    <ActivityIndicator color={Colors.accentText} />
                  ) : (
                    <Text style={styles.buttonText}>Verify Code</Text>
                  )}
                </TouchableOpacity>

                <View style={styles.resendRow}>
                  {countdown > 0 ? (
                    <Text style={styles.resendText}>
                      Resend code in <Text style={styles.timerText}>{countdown}s</Text>
                    </Text>
                  ) : resending ? (
                    <Text style={styles.resendText}>Sending a new code…</Text>
                  ) : (
                    <TouchableOpacity onPress={handleResend}>
                      <Text style={styles.resendLink}>Resend Code</Text>
                    </TouchableOpacity>
                  )}
                </View>
              </>
            )}
          </Animated.View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  flex: { flex: 1 },
  scroll: {
    flexGrow: 1,
    paddingHorizontal: Spacing.lg,
    paddingBottom: 120,
    width: "100%",
    maxWidth: MAX_CONTENT_WIDTH,
    alignSelf: "center",
  },
  backBtn: {
    marginTop: Spacing.md,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: Colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  content: { flexGrow: 1, justifyContent: "center", paddingVertical: Spacing.xl },
  lockIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.lg,
  },
  title: {
    color: Colors.text,
    fontSize: 28,
    fontWeight: "800",
    marginBottom: Spacing.sm,
  },
  subtitle: {
    color: Colors.textSecondary,
    fontSize: 15,
    marginBottom: Spacing.xl,
    lineHeight: 22,
  },
  phoneHighlight: { color: Colors.accentInk, fontWeight: "700" },
  otpRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 10,
    marginBottom: Spacing.xl,
  },
  otpInput: {
    flex: 1,
    height: 58,
    backgroundColor: Colors.card,
    borderWidth: 2,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    textAlign: "center",
    fontSize: 24,
    fontWeight: "800",
    color: Colors.text,
    // Removes Android's extra font padding that shifts the cursor vertically
    includeFontPadding: false,
    paddingTop: 0,
    paddingBottom: 0,
  },
  otpInputFilled: {
    borderColor: Colors.accent,
    backgroundColor: Colors.accentLight,
  },
  otpInputError: { borderColor: Colors.danger },
  errorText: {
    color: Colors.dangerText,
    fontSize: 14,
    lineHeight: 20,
    marginTop: -Spacing.md,
    marginBottom: Spacing.lg,
  },
  notice: {
    flexDirection: "row",
    gap: Spacing.sm,
    padding: Spacing.md,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.warningLight,
    marginBottom: Spacing.lg,
  },
  noticeTitle: { color: Colors.text, fontSize: 15, fontWeight: "700", marginBottom: 2 },
  noticeText: { color: Colors.textSecondary, fontSize: 14, lineHeight: 20 },
  button: {
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.lg,
    height: 56,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 6,
  },
  buttonDisabled: { opacity: 0.4, shadowOpacity: 0 },
  buttonText: { color: Colors.accentText, fontSize: 16, fontWeight: "700" },
  resendRow: { alignItems: "center", marginTop: Spacing.lg },
  resendText: { color: Colors.textMuted, fontSize: 14 },
  timerText: { color: Colors.accentInk, fontWeight: "700" },
  resendLink: { color: Colors.accentInk, fontSize: 15, fontWeight: "700" },
});
