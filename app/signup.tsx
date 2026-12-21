import { useState, useEffect, useCallback, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Alert,
  Image,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Stack, useLocalSearchParams, useFocusEffect, useRouter } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../constants/theme";
import { apiFetch } from "../constants/api";
import { getSession, saveSession } from "../session";
import { resolveAuthenticatedRoute } from "../lib/riderVerification";
import { logout } from "../lib/logout";
import type { VehicleType } from "../lib/riderVerificationDocuments";
import { peekRiderVerification } from "../lib/riderVerificationCache";
import { uploadRiderImage } from "../lib/storage";
import VerificationNavBar from "../components/VerificationNavBar";
import { resetTo, useHardwareBack, useHardwareBackTo } from "../lib/navigation";
import { SEND_OTP_TIMEOUT_MS, sendOtpErrorMessage } from "../lib/otpVerify";
import {
  classifySignupFailure,
  draftHasContent,
  needsPhoneReverify,
  SIGNUP_REVERIFY_COPY,
  type SignupFailure,
} from "../lib/signupRules";
import { discardSignupDraft, readSignupDraft, saveSignupDraft } from "../lib/signupDraft";

const VEHICLE_OPTIONS: { value: VehicleType; label: string; icon: string }[] = [
  { value: "cycle", label: "Cycle", icon: "bike" },
  { value: "e-bike", label: "E-Bike", icon: "bicycle-electric" },
  { value: "bike", label: "Bike", icon: "motorbike" },
  { value: "scooty", label: "Scooty", icon: "scooter" },
];

export default function SignupScreen() {
  const { phone: phoneParam, signupTicket } = useLocalSearchParams<{ phone: string; signupTicket?: string }>();

  // Reached via direct navigation (the verification nav bar, or the back
  // button from documents/pending-verification) rather than fresh off OTP
  // verify — if signup was already completed, this screen shows the
  // submitted details read-only instead of a blank editable form. Riders
  // can only actually change these values later, from the Profile page,
  // via the existing admin-reviewed change-request flow.
  //
  // `phoneParam` is available synchronously (route params, no AsyncStorage
  // read needed), so viewOnly can be decided on the very first render
  // instead of waiting for an async session check — that's what let
  // Documents/Status render instantly while this screen still sat behind a
  // blank spinner. Seeded the same way from the shared verification cache
  // (populated by whichever of the 3 screens the rider hit first this
  // session) so name/vehicle type also appear immediately; only
  // email/address (not in that cache) and a corrected phone come in
  // slightly later from the network, without blocking the rest of the page.
  const cached = !phoneParam ? peekRiderVerification() : null;
  const [viewOnly, setViewOnly] = useState(!phoneParam);
  const [phone, setPhone] = useState(String(phoneParam || ""));
  const [name, setName] = useState(cached?.profile?.name || "");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");
  const [vehicleType, setVehicleType] = useState<VehicleType | null>(
    (cached?.profile?.vehicle_type as VehicleType | null) ?? null
  );
  const [loading, setLoading] = useState(false);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profileFetchFailed, setProfileFetchFailed] = useState(false);
  // Tracks whether the network profile fetch has ever completed (success or
  // failure) so useFocusEffect knows to retry a fetch that silently failed
  // on first mount instead of re-fetching on every tab switch unnecessarily.
  const profileFetchedRef = useRef(false);

  const [profileImageUrl, setProfileImageUrl] = useState<string | null>(
    cached?.profile?.profile_image_url ?? null
  );
  const [uploadingImage, setUploadingImage] = useState(false);
  // Set only on the fresh (pre-signup) form — there's no account yet to
  // attach the photo to, so the actual upload is deferred until handleSignup
  // succeeds and a real user id exists (see there for the upload call).
  const [pendingImageUri, setPendingImageUri] = useState<string | null>(null);
  const pendingImageSizeRef = useRef<{ width?: number; height?: number } | undefined>(undefined);

  const router = useRouter();
  // Set when a submit must not be repeated (lib/signupRules.ts): no answer,
  // a server error, an expired phone check or "already registered". The
  // form then offers "Verify phone again" instead of Complete Signup.
  const [reverify, setReverify] = useState<Exclude<SignupFailure, "rejected"> | null>(null);
  const [sendingCode, setSendingCode] = useState(false);

  // The half-filled form is kept on the phone (lib/signupDraft.ts), so a
  // re-verification or Android closing the app during the photo pick does
  // not lose it. Not written before the saved one has been read back.
  const [draftChecked, setDraftChecked] = useState(false);
  const draftDoneRef = useRef(false);
  useEffect(() => {
    if (!phoneParam) return;
    let alive = true;
    void readSignupDraft(String(phoneParam)).then((draft) => {
      if (!alive) return;
      if (draft) {
        setName((v) => v || draft.name);
        setEmail((v) => v || draft.email);
        setAddress((v) => v || draft.address);
        if (draft.vehicleType && VEHICLE_OPTIONS.some((o) => o.value === draft.vehicleType)) {
          setVehicleType((v) => v ?? (draft.vehicleType as VehicleType));
        }
      }
      setDraftChecked(true);
    });
    return () => {
      alive = false;
    };
  }, [phoneParam]);
  useEffect(() => {
    if (viewOnly || !phoneParam || !draftChecked || draftDoneRef.current) return;
    const values = { name, email, address, vehicleType };
    if (!draftHasContent(values)) return;
    // Debounced: one write per pause in typing.
    const t = setTimeout(() => {
      if (!draftDoneRef.current) void saveSignupDraft({ phone: String(phoneParam), ...values });
    }, 500);
    return () => clearTimeout(t);
  }, [viewOnly, phoneParam, draftChecked, name, email, address, vehicleType]);

  const fetchProfile = useCallback(async () => {
    const session = await getSession();
    if (session?.user?.phone) setPhone(session.user.phone);
    if (!session?.token || session.needsSignupCompletion) {
      setViewOnly(false);
      return;
    }
    setViewOnly(true);

    // Only show a blocking spinner if nothing was available from cache —
    // otherwise the page already has real content on screen and this
    // fetch just fills in email/address/phone in the background.
    if (!cached?.profile) setLoadingProfile(true);
    try {
      const res = await apiFetch<{
        success: boolean;
        profile?: {
          name?: string;
          email?: string;
          address?: string;
          phone?: string;
          vehicle_type?: string;
          profile_image_url?: string | null;
        };
      }>("/delivery-partner/profile", {}, session.token);
      if (res.success && res.profile) {
        setName(res.profile.name || "");
        setEmail(res.profile.email || "");
        setAddress(res.profile.address || "");
        if (res.profile.phone) setPhone(res.profile.phone);
        if (res.profile.vehicle_type) setVehicleType(res.profile.vehicle_type as VehicleType);
        if (res.profile.profile_image_url !== undefined) setProfileImageUrl(res.profile.profile_image_url ?? null);
      }
      profileFetchedRef.current = true;
      setProfileFetchFailed(false);
    } catch {
      // Previously swallowed silently, leaving the screen stuck blank until
      // the rider happened to bounce to another tab and back (which forces a
      // fresh mount). profileFetchedRef stays false so the useFocusEffect
      // below retries automatically on the next focus instead of relying on
      // that manual workaround.
      setProfileFetchFailed(true);
    } finally {
      setLoadingProfile(false);
    }
    // `cached` is intentionally read only once at mount to decide whether to
    // show a spinner, not re-evaluated reactively — re-running this whole
    // effect on every cache mutation elsewhere in the app would refetch the
    // profile unnecessarily.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phoneParam) {
      setPhone(String(phoneParam));
      return; // fresh from OTP verify — editable mode, nothing else to load
    }
    fetchProfile();
  }, [phoneParam, fetchProfile]);

  // Self-heals a failed (or not-yet-attempted) first fetch the moment this
  // screen regains focus — e.g. the rider switching to Status and back,
  // which is exactly the manual workaround that used to be required to see
  // Your Details populate after a transient cold-start network failure.
  useFocusEffect(
    useCallback(() => {
      if (!phoneParam && profileFetchedRef.current === false) {
        fetchProfile();
      }
    }, [phoneParam, fetchProfile])
  );

  // Synchronous re-entry guard, as in profile.tsx / billing-info.tsx: a double
  // tap opened the picker twice, expo-image-picker rejects the second one, and
  // nothing caught it.
  const pickingImageRef = useRef(false);
  const pickImage = async () => {
    if (pickingImageRef.current) return;
    pickingImageRef.current = true;
    try {
      await pickImageAndUpload();
    } catch {
      Alert.alert("Couldn't open your photos", "Please try again.");
    } finally {
      pickingImageRef.current = false;
    }
  };

  const pickImageAndUpload = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (permission.status !== "granted") {
      Alert.alert("Permission needed", "Allow photo library access to add your photo.");
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.85,
    });
    if (result.canceled || !result.assets[0]) return;
    const uri = result.assets[0].uri;
    // Lets the upload shrink the photo in one pass (lib/preparePhoto.ts).
    const size = { width: result.assets[0].width, height: result.assets[0].height };

    if (!viewOnly) {
      // Fresh, pre-signup form — no account exists yet to upload against.
      // Just preview it locally; handleSignup uploads it for real once
      // signup succeeds and a real user id exists.
      setPendingImageUri(uri);
      pendingImageSizeRef.current = size;
      setProfileImageUrl(uri);
      return;
    }
    if (profileImageUrl) return; // already set — read-only from here on

    const session = await getSession();
    if (!session?.token || !session?.user?.id) return;
    setUploadingImage(true);
    try {
      const res = await uploadRiderImage(uri, size);
      if (!res.ok) {
        Alert.alert("Upload failed", res.error);
        return;
      }
      await apiFetch("/delivery-partner/photo-urls", { method: "PATCH", body: { profile_image_url: res.url } }, session.token);
      setProfileImageUrl(res.url);
    } catch (e: any) {
      // Previously unhandled: the photo was in storage but never attached to
      // the profile, and the rider saw nothing.
      Alert.alert("Upload failed", e?.message || "Couldn't save your photo. Please try again.");
    } finally {
      setUploadingImage(false);
    }
  };

  const isValid = name.trim().length >= 2 && !!vehicleType;
  const isEmailValid = !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const normalizedPhone = String(phone || "").trim();

  // Clear the push token before wiping the session (needs the auth token to
  // authenticate the call) — otherwise a shared device kept this rider's
  // expo_push_token registered indefinitely, so the next rider logging in
  // on the same device would receive this rider's order offers/status
  // pushes until it happened to get overwritten. Same guard profile.tsx
  // already has; this screen and pending-verification.tsx were missed.
  //
  // This logs out, so it asks first and says so: it was labelled "Go back"
  // and wiped the form and the OTP login with no word.
  const handleGoBack = () => {
    if (submittingRef.current) return;
    Alert.alert(
      "Use a different number?",
      "Your details will be cleared and you'll need a new OTP.",
      [
        { text: "Stay here", style: "cancel" },
        { text: "Use a different number", style: "destructive", onPress: () => void logout() },
      ]
    );
  };

  // Android back. Read-only (reached from the verification nav bar): go to
  // Status, the hub, instead of leaving the app. Fresh form: the same
  // question as the link above, instead of exiting with everything typed.
  useHardwareBackTo("/pending-verification", viewOnly);
  useHardwareBack(() => {
    handleGoBack();
    return true;
  }, !viewOnly);

  const handleLogout = () => {
    Alert.alert("Logout", "Are you sure you want to logout?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Logout",
        style: "destructive",
        onPress: async () => {
          await logout();
        },
      },
    ]);
  };

  // Synchronous double-tap guard: `loading` only disables the button after a
  // re-render, so two quick taps could POST signup twice.
  const submittingRef = useRef(false);
  const handleSignup = async () => {
    if (!isValid || !vehicleType || submittingRef.current || reverify) return;
    submittingRef.current = true;
    setLoading(true);
    try {
      const session = await getSession();
      const ticket = String(signupTicket || session?.signupTicket || "").trim();

      const res = await apiFetch<{
        success: boolean;
        error?: string;
        token?: string;
        user?: { id: string; name?: string; phone?: string; email?: string };
        supabaseSession?: { access_token: string; refresh_token: string };
      }>(
        "/delivery-partner/signup/complete",
        {
          method: "POST",
          body: {
            phone: normalizedPhone,
            signupTicket: ticket || undefined,
            name: name.trim(),
            email: email.trim() || undefined,
            address: address.trim() || undefined,
            vehicle_type: vehicleType,
          },
        },
        // Bearer from OTP verify — required by backend (403 without it)
        session?.token
      );

      if (!res.success || !res.token || !res.user) {
        Alert.alert("Signup Failed", res.error || "Could not complete registration. Please try again.");
        return;
      }
      draftDoneRef.current = true;
      void discardSignupDraft();

      await saveSession({
        token: res.token,
        supabaseSession: res.supabaseSession
          ? { accessToken: res.supabaseSession.access_token, refreshToken: res.supabaseSession.refresh_token }
          : undefined,
        user: {
          id: res.user.id,
          name: res.user.name || name.trim() || "Delivery Partner",
          role: "delivery_partner",
          phone: res.user.phone || normalizedPhone,
          email: res.user.email || email.trim() || undefined,
        },
        needsSignupCompletion: false,
        signupTicket: undefined,
      });

      // Best-effort, fire-and-forget — a photo picked before the account
      // existed gets uploaded now that a real user id/token exists. Doesn't
      // block navigation; if it fails, the rider can add it later from
      // Billing Info or Profile.
      if (pendingImageUri) {
        (async () => {
          try {
            const uploadRes = await uploadRiderImage(pendingImageUri, pendingImageSizeRef.current);
            if (!uploadRes.ok) return;
            await apiFetch(
              "/delivery-partner/photo-urls",
              { method: "PATCH", body: { profile_image_url: uploadRes.url } },
              res.token
            );
          } catch {
            /* non-fatal */
          }
        })();
      }

      // New riders must upload docs next (Aadhaar / PAN / vehicle). resetTo:
      // the signup form leaves history, so back on Documents never shows it.
      // The account exists by now: a failed lookup must not read as a failed
      // signup (the catch below would offer to verify the phone again).
      let route: Awaited<ReturnType<typeof resolveAuthenticatedRoute>> = "/documents";
      try {
        route = await resolveAuthenticatedRoute(res.token);
      } catch {
        // Documents is where a new rider goes next anyway.
      }
      resetTo(route);
    } catch (err: unknown) {
      const failure = classifySignupFailure(err);
      if (needsPhoneReverify(failure)) {
        // Never offer the same submit again after an unknown outcome.
        setReverify(failure);
        return;
      }
      const error = err as { error?: string; message?: string; status?: number };
      const details = error?.error || error?.message || "Something went wrong.";
      Alert.alert(
        "Signup Failed",
        `${details}${error?.status ? `\n\nStatus: ${error.status}` : ""}`
      );
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  /**
   * Send a new code and open the OTP screen. If the first signup did go
   * through, otp.tsx's registration check signs the rider in; otherwise it
   * comes back here with a new ticket and the draft fills the form again.
   */
  const verifyPhoneAgain = async () => {
    if (sendingCode || !normalizedPhone) return;
    setSendingCode(true);
    try {
      await saveSignupDraft({ phone: normalizedPhone, name, email, address, vehicleType });
      const res = await apiFetch<{ success: boolean }>("/api/auth/send-otp", {
        method: "POST",
        body: { phone: normalizedPhone },
        // Never re-sent on its own (SMS cost, rate limit): one longer wait.
        timeoutMs: SEND_OTP_TIMEOUT_MS,
        retries: 0,
      });
      if (!res.success) {
        Alert.alert("Couldn't send the code", "Unable to send OTP right now. Please try again.");
        return;
      }
      // Pushed over this screen: back on the OTP screen returns here.
      router.push({ pathname: "/otp", params: { phone: normalizedPhone, flow: "new" } });
    } catch (err: unknown) {
      Alert.alert("Couldn't send the code", sendOtpErrorMessage(err));
    } finally {
      setSendingCode(false);
    }
  };

  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      <Stack.Screen options={{ animation: "fade" }} />
      <KeyboardAvoidingView
        style={styles.flex}
        // Padding on Android too: with edge-to-edge (SDK 54) the window is no
        // longer resized for the keyboard, so the Address field stayed under
        // the keys. The padding is the keyboard's measured overlap, so it is 0
        // on a phone that still resizes.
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
          <View>
            {viewOnly && <VerificationNavBar active="details" />}

            <View style={styles.avatarSection}>
              <TouchableOpacity
                style={styles.avatarTouch}
                onPress={pickImage}
                disabled={uploadingImage || (viewOnly && !!profileImageUrl)}
                activeOpacity={viewOnly && profileImageUrl ? 1 : 0.8}
              >
                {uploadingImage ? (
                  <View style={styles.avatar}>
                    <ActivityIndicator color={Colors.accent} />
                  </View>
                ) : profileImageUrl ? (
                  <Image source={{ uri: profileImageUrl }} style={styles.avatar} />
                ) : (
                  <View style={styles.avatar}>
                    <MaterialCommunityIcons name="account" size={32} color={Colors.accent} />
                  </View>
                )}
                {viewOnly && profileImageUrl ? (
                  <View style={styles.lockBadge}>
                    <MaterialCommunityIcons name="lock" size={11} color={Colors.accentText} />
                  </View>
                ) : (
                  <View style={styles.camBadge}>
                    <MaterialCommunityIcons name="camera" size={12} color={Colors.accentText} />
                  </View>
                )}
              </TouchableOpacity>
              <Text style={styles.avatarHint}>
                {viewOnly && profileImageUrl
                  ? "Photo already on file — locked"
                  : profileImageUrl
                    ? "Tap to change your photo"
                    : "Tap to add your photo"}
              </Text>
            </View>
            <Text style={styles.title}>{viewOnly ? "Your Details" : "Complete your profile"}</Text>
            <Text style={styles.subtitle}>
              {viewOnly ? "Submitted — shown read-only until you're verified" : "Set up your delivery partner account"}
            </Text>

            {loadingProfile ? (
              <ActivityIndicator color={Colors.accent} style={{ marginVertical: Spacing.xl }} />
            ) : (
              <>
                {viewOnly && profileFetchFailed && !email && (
                  <TouchableOpacity
                    style={styles.retryBanner}
                    onPress={fetchProfile}
                  >
                    <MaterialCommunityIcons name="reload" size={16} color={Colors.accent} />
                    <Text style={styles.retryBannerText}>Couldn&apos;t load your details — tap to retry</Text>
                  </TouchableOpacity>
                )}
                <View style={styles.card}>
                  <Text style={styles.label}>Phone</Text>
                  <View style={styles.readOnlyField}>
                    <MaterialCommunityIcons name="phone" size={18} color={Colors.textMuted} />
                    <Text style={styles.readOnlyText}>{phone}</Text>
                  </View>

                  <Text style={styles.label}>Full Name *</Text>
                  <TextInput
                    style={[styles.input, viewOnly && styles.inputReadOnly]}
                    placeholder="Your full name"
                    placeholderTextColor={Colors.textMuted}
                    value={name}
                    onChangeText={setName}
                    autoFocus={!viewOnly}
                    editable={!viewOnly}
                  />

                  <Text style={styles.label}>Email</Text>
                  <TextInput
                    style={[styles.input, viewOnly && styles.inputReadOnly, email.trim() && !isEmailValid && styles.inputError]}
                    placeholder="email@example.com"
                    placeholderTextColor={Colors.textMuted}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    value={email}
                    onChangeText={setEmail}
                    editable={!viewOnly}
                  />
                  {email.trim() && !isEmailValid && (
                    <Text style={styles.errorHint}>Please enter a valid email address</Text>
                  )}

                  <Text style={styles.label}>Address</Text>
                  <TextInput
                    style={[styles.input, viewOnly && styles.inputReadOnly, { height: 80, textAlignVertical: "top", paddingTop: 12 }]}
                    placeholder="Your address"
                    placeholderTextColor={Colors.textMuted}
                    multiline
                    value={address}
                    onChangeText={setAddress}
                    editable={!viewOnly}
                  />

                  <Text style={styles.label}>Vehicle Type *</Text>
                  <View style={styles.vehicleGrid}>
                    {VEHICLE_OPTIONS.map((vehicle) => {
                      const active = vehicleType === vehicle.value;
                      return (
                        <TouchableOpacity
                          key={vehicle.value}
                          style={[styles.vehicleOption, active && styles.vehicleOptionActive, viewOnly && !active && styles.vehicleOptionDisabled]}
                          onPress={() => !viewOnly && setVehicleType(vehicle.value)}
                          activeOpacity={viewOnly ? 1 : 0.8}
                          disabled={viewOnly}
                        >
                          <MaterialCommunityIcons
                            name={vehicle.icon as any}
                            size={22}
                            color={active ? Colors.accent : Colors.textMuted}
                          />
                          <Text style={[styles.vehicleLabel, active && styles.vehicleLabelActive]}>
                            {vehicle.label}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                  <Text style={styles.vehicleHint}>
                    Vehicle Registration is only required for Bike/Scooty — not Cycle/E-Bike.
                  </Text>
                </View>

                {viewOnly ? (
                  <View style={styles.nextStepCard}>
                    <View style={styles.nextStepIcon}>
                      <MaterialCommunityIcons name="lock-outline" size={22} color={Colors.accent} />
                    </View>
                    <View style={styles.nextStepCopy}>
                      <Text style={styles.nextStepTitle}>These details are locked for now</Text>
                      <Text style={styles.nextStepText}>
                        Changes aren&apos;t possible here. Once you&apos;re verified, you can update your name, email, and address from your Profile page.
                      </Text>
                    </View>
                  </View>
                ) : (
                  <View style={styles.nextStepCard}>
                    <View style={styles.nextStepIcon}>
                      <MaterialCommunityIcons name="file-document-edit-outline" size={22} color={Colors.accent} />
                    </View>
                    <View style={styles.nextStepCopy}>
                      <Text style={styles.nextStepTitle}>Document verification is next</Text>
                      <Text style={styles.nextStepText}>
                        After signup, upload your Aadhaar card, PAN card and vehicle details on the secure document page.
                      </Text>
                    </View>
                  </View>
                )}
              </>
            )}

            {!viewOnly && reverify && (
              <View style={styles.reverifyCard} accessibilityRole="alert">
                <View style={styles.reverifyHeader}>
                  <MaterialCommunityIcons name="alert-circle-outline" size={20} color={Colors.warningText} />
                  <Text style={styles.reverifyTitle}>{SIGNUP_REVERIFY_COPY[reverify].title}</Text>
                </View>
                <Text style={styles.reverifyText}>{SIGNUP_REVERIFY_COPY[reverify].message}</Text>
                <TouchableOpacity
                  style={[styles.button, styles.reverifyButton, sendingCode && styles.buttonDisabled]}
                  onPress={verifyPhoneAgain}
                  disabled={sendingCode}
                  activeOpacity={0.8}
                >
                  {sendingCode ? (
                    <ActivityIndicator color={Colors.accentText} />
                  ) : (
                    <View style={styles.buttonInner}>
                      <MaterialCommunityIcons name="cellphone-message" size={20} color={Colors.accentText} />
                      <Text style={styles.buttonText}>Verify phone again</Text>
                    </View>
                  )}
                </TouchableOpacity>
              </View>
            )}

            {!viewOnly && !reverify && (
            <TouchableOpacity
              style={[styles.button, (!isValid || !isEmailValid) && styles.buttonDisabled]}
              onPress={handleSignup}
              disabled={!isValid || !isEmailValid || loading}
              activeOpacity={0.8}
            >
              {loading ? (
                <ActivityIndicator color={Colors.accentText} />
              ) : (
                <View style={styles.buttonInner}>
                  <Text style={styles.buttonText}>Complete Signup</Text>
                  <MaterialCommunityIcons name="check" size={20} color={Colors.accentText} />
                </View>
              )}
            </TouchableOpacity>
            )}

            {!viewOnly && (
              <TouchableOpacity style={styles.backRow} onPress={handleGoBack} disabled={loading}>
                <Text style={styles.backText}>Use a different number</Text>
              </TouchableOpacity>
            )}

            {viewOnly && (
              <TouchableOpacity style={styles.logoutButton} onPress={handleLogout}>
                <MaterialCommunityIcons name="logout" size={18} color={Colors.danger} />
                <Text style={styles.logoutText}>Logout</Text>
              </TouchableOpacity>
            )}
          </View>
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
    padding: Spacing.lg,
    paddingBottom: 120,
    width: "100%",
    maxWidth: MAX_CONTENT_WIDTH,
    alignSelf: "center",
  },
  retryBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: Spacing.sm,
    marginBottom: Spacing.md,
  },
  retryBannerText: { color: Colors.accentInk, fontSize: 13, fontWeight: "600" },
  reverifyCard: {
    backgroundColor: Colors.warningLight,
    borderWidth: 1,
    borderColor: Colors.warningBorder,
    borderRadius: BorderRadius.lg,
    padding: Spacing.md,
    marginTop: Spacing.md,
  },
  reverifyHeader: { flexDirection: "row", alignItems: "center", gap: Spacing.sm },
  reverifyTitle: { flex: 1, color: Colors.text, fontSize: 15, fontWeight: "700" },
  reverifyText: { color: Colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: Spacing.xs },
  reverifyButton: { marginTop: Spacing.md },
  avatarSection: { alignItems: "center", marginTop: Spacing.md, marginBottom: Spacing.md },
  avatarTouch: { position: "relative" },
  avatar: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 3,
    borderColor: Colors.card,
    overflow: "hidden",
  },
  camBadge: {
    position: "absolute",
    bottom: 0,
    right: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: Colors.accent,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: Colors.card,
  },
  lockBadge: {
    position: "absolute",
    bottom: 0,
    right: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: Colors.textMuted,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: Colors.card,
  },
  avatarHint: { fontSize: 12, color: Colors.textMuted, marginTop: Spacing.sm },
  title: { color: Colors.text, fontSize: 26, fontWeight: "800", marginBottom: Spacing.xs },
  subtitle: { color: Colors.textSecondary, fontSize: 15, marginBottom: Spacing.lg },
  card: {
    backgroundColor: Colors.surface,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    borderWidth: 1,
    borderColor: Colors.border,
    marginBottom: Spacing.md,
  },
  label: {
    color: Colors.textSecondary,
    fontSize: 12,
    fontWeight: "700",
    marginBottom: 6,
    marginTop: Spacing.md,
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  input: {
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    height: 48,
    color: Colors.text,
    fontSize: 15,
  },
  readOnlyField: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: Colors.surfaceLight,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    height: 48,
  },
  readOnlyText: { color: Colors.textSecondary, fontSize: 15 },
  nextStepCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: Spacing.md,
    backgroundColor: Colors.accentLight,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
    borderRadius: BorderRadius.lg,
    padding: Spacing.md,
    marginBottom: Spacing.md,
  },
  nextStepIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.card,
  },
  nextStepCopy: { flex: 1 },
  nextStepTitle: { color: Colors.accentDark, fontSize: 14, fontWeight: "700" },
  nextStepText: { color: Colors.textSecondary, fontSize: 12, lineHeight: 18, marginTop: 3 },
  button: {
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.lg,
    height: 56,
    alignItems: "center",
    justifyContent: "center",
    marginTop: Spacing.lg,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 6,
  },
  buttonDisabled: { opacity: 0.4, shadowOpacity: 0 },
  buttonInner: { flexDirection: "row", alignItems: "center", gap: 8 },
  buttonText: { color: Colors.accentText, fontSize: 16, fontWeight: "700" },
  inputError: { borderColor: Colors.danger, borderWidth: 1.5 },
  inputReadOnly: { backgroundColor: Colors.surfaceLight, color: Colors.textSecondary },
  errorHint: { color: Colors.dangerText, fontSize: 12, marginTop: 4, marginLeft: 2 },
  vehicleGrid: { flexDirection: "row", flexWrap: "wrap", gap: Spacing.sm, marginTop: Spacing.sm },
  vehicleOption: {
    flexBasis: "47%",
    flexGrow: 1,
    height: 76,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.card,
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  vehicleOptionActive: { borderColor: Colors.accent, backgroundColor: Colors.accentLight },
  vehicleOptionDisabled: { opacity: 0.5 },
  vehicleLabel: { color: Colors.textSecondary, fontSize: 12, fontWeight: "600" },
  vehicleLabelActive: { color: Colors.accentDark },
  vehicleHint: { color: Colors.textMuted, fontSize: 11, marginTop: Spacing.sm, lineHeight: 15 },
  backRow: { alignItems: "center", marginTop: Spacing.lg },
  backText: { color: Colors.textSecondary, fontSize: 13, fontWeight: "600" },
  logoutButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    paddingVertical: Spacing.md,
    marginTop: Spacing.lg,
    borderWidth: 1,
    borderColor: Colors.dangerLight,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.dangerLight,
  },
  logoutText: { color: Colors.dangerText, fontSize: 15, fontWeight: "600" },
});
