import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Stack, useFocusEffect } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../constants/theme";
import { apiFetch, POLL_REQUEST } from "../constants/api";
import { useSmartPoll } from "../lib/useSmartPoll";
import { getSession } from "../session";
import { uploadRiderImage } from "../lib/storage";
import { fetchBillingInfo, saveBillingInfo } from "../lib/billingInfo";
import VerificationNavBar from "../components/VerificationNavBar";
import { resetTo, useHardwareBackTo } from "../lib/navigation";

type PendingChangeRequest = { changes: Record<string, { old: string | null; new: string }> } | null;

export default function BillingInfoScreen() {
  const [loading, setLoading] = useState(true);
  // Verification hub: Status is the root. Back pops to it when it is
  // underneath, otherwise replaces this screen with it, instead of leaving
  // the app.
  useHardwareBackTo("/pending-verification");
  const [token, setToken] = useState<string | null>(null);

  const [name, setName] = useState<string | null>(null);
  const [profileImageUrl, setProfileImageUrl] = useState<string | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);

  const [upiId, setUpiId] = useState("");
  const originalUpiIdRef = useRef("");
  // Set once the rider types in the UPI field: from then on a fetch or a poll
  // never overwrites the field (a 20 s tick used to replace what was being
  // typed with the pending value). Cleared after a successful save.
  const editedRef = useRef(false);
  // Whether the last read saw a UPI change pending: a pending -> none
  // transition means the admin decided it.
  const hadPendingRef = useRef(false);
  // First load failed: show an error with Try again instead of an empty UPI
  // field that reads as "none on file".
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingChangeRequest, setPendingChangeRequest] = useState<PendingChangeRequest>(null);
  // Tracks whether the billing-info fetch has ever succeeded — lets the
  // useFocusEffect below self-heal a failed first fetch (e.g. cold-start
  // network blip right after signup) the moment this screen regains focus,
  // mirroring signup.tsx's profileFetchedRef fix for the identical symptom.
  const infoFetchedRef = useRef(false);

  // A 20s poll and a post-save reload can be in flight together; the older
  // response must not overwrite the newer one (it would reset upiId and the
  // "nothing changed" baseline to the pre-save value and re-enable a
  // duplicate submission). Same guard profile.tsx already has.
  const pendingReqSeqRef = useRef(0);
  const loadPendingChangeRequest = async (t: string) => {
    const seq = ++pendingReqSeqRef.current;
    try {
      const json = await apiFetch<{ success: boolean; request: PendingChangeRequest }>(
        "/delivery-partner/profile-change-request",
        { ...POLL_REQUEST },
        t
      );
      if (seq !== pendingReqSeqRef.current) return;
      // A failed read changes nothing (banner and field stay as they are).
      if (!json?.success) return;
      // profile.tsx's identity-field edits (name/email/address) share this
      // same request queue — only surface it here if it actually contains
      // upi_id, otherwise this screen would show a "pending review" banner
      // for a change it has nothing to do with.
      if (json?.request && "upi_id" in json.request.changes) {
        setPendingChangeRequest(json.request);
        // The DB column stays untouched until admin approval, so the input
        // must show the submitted value from the pending request itself —
        // otherwise it renders blank (or the stale old value) while "pending
        // review" is displayed right next to it.
        const pendingUpi = json.request.changes.upi_id.new;
        hadPendingRef.current = true;
        if (!editedRef.current) setUpiId(pendingUpi);
        // Also update the "nothing changed" baseline to match — otherwise
        // handleSave's originalUpiIdRef guard still compares against the
        // stale committed DB value, never matches the pending value, and
        // silently resubmits an identical duplicate change request every
        // time the rider reopens this screen and taps Save without editing.
        originalUpiIdRef.current = pendingUpi;
      } else {
        setPendingChangeRequest(null);
        if (hadPendingRef.current) {
          hadPendingRef.current = false;
          // Decided (approved or rejected): the field and the "nothing
          // changed" baseline still held the submitted value, so a rejected
          // UPI kept showing as if it were current. Reload the real one.
          try {
            const info = await fetchBillingInfo(t);
            if (seq !== pendingReqSeqRef.current) return;
            originalUpiIdRef.current = info.upiId ?? "";
            if (!editedRef.current) setUpiId(info.upiId ?? "");
          } catch {
            /* the next focus or save re-reads */
          }
          Alert.alert("Billing change reviewed", "Your billing change was reviewed. The UPI ID shown is the one now on file.");
        }
      }
    } catch {
      /* non-fatal — banner just doesn't show */
    }
  };

  // While a billing change is pending, poll for the admin's decision so the
  // banner clears without needing to leave and re-enter this screen — mirrors
  // profile.tsx's identical pattern for identity-field pending requests.
  // Keyed on presence, not the object: each poll sets a fresh object, which
  // tore the interval down and recreated it on every tick.
  // One request at a time, paused in the background (useSmartPoll).
  const hasPendingChangeRequest = !!pendingChangeRequest;
  useSmartPoll(() => (token ? loadPendingChangeRequest(token) : undefined), {
    intervalMs: 20_000,
    enabled: hasPendingChangeRequest && !!token,
  });

  const loadBillingInfo = async () => {
    const session = await getSession();
    if (!session?.token) {
      resetTo("/phone");
      return;
    }
    setToken(session.token);
    try {
      const info = await fetchBillingInfo(session.token);
      infoFetchedRef.current = true;
      setLoadFailed(false);
      setName(info.name);
      setProfileImageUrl(info.profileImageUrl);
      if (!editedRef.current) setUpiId(info.upiId ?? "");
      originalUpiIdRef.current = info.upiId ?? "";
    } catch {
      // Self-heals via the useFocusEffect below or Try again. Only the first
      // load shows the error: once real values are on screen they stay.
      if (!infoFetchedRef.current) setLoadFailed(true);
    } finally {
      setLoading(false);
    }
    void loadPendingChangeRequest(session.token);
  };

  useEffect(() => {
    loadBillingInfo();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Self-heals a failed (or not-yet-attempted) first fetch the moment this
  // screen regains focus — e.g. the rider switching to another
  // VerificationNavBar tab and back, mirroring signup.tsx's identical fix.
  useFocusEffect(
    useCallback(() => {
      if (!infoFetchedRef.current) {
        void loadBillingInfo();
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
  );

  // Synchronous re-entry guard (audit D5, 2026-10-02). A fast double tap ran
  // this twice before the photo library opened; expo-image-picker rejects a
  // second concurrent picker, and nothing here caught it (unhandled
  // rejection). The guard stops the second run; the catch covers any other
  // permission/picker failure.
  const pickingImageRef = useRef(false);
  const pickProfileImage = async () => {
    if (pickingImageRef.current) return;
    pickingImageRef.current = true;
    try {
      await pickProfileImageAndUpload();
    } catch {
      Alert.alert("Couldn't open your photos", "Please try again.");
    } finally {
      pickingImageRef.current = false;
    }
  };

  const pickProfileImageAndUpload = async () => {
    if (profileImageUrl) return; // already set — read-only from here on
    if (!token) return;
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

    const session = await getSession();
    if (!session?.user?.id) return;
    setUploadingImage(true);
    try {
      const picked = result.assets[0];
      const res = await uploadRiderImage(picked.uri, { width: picked.width, height: picked.height });
      if (!res.ok) {
        Alert.alert("Upload failed", res.error);
        return;
      }
      // The file is already in storage at this point — if this save fails,
      // it's orphaned there with nothing pointing at it. Previously
      // uncaught: any failure here (network blip, expired session, 500)
      // threw silently past the button's onPress with no alert at all, and
      // profileImageUrl was never set, so the avatar just reverted to the
      // placeholder with no indication anything had gone wrong.
      try {
        await apiFetch("/delivery-partner/photo-urls", { method: "PATCH", body: { profile_image_url: res.url } }, token);
        setProfileImageUrl(res.url);
      } catch {
        Alert.alert(
          "Save failed",
          "Your photo uploaded but we couldn't save it to your profile. Please try again."
        );
      }
    } finally {
      setUploadingImage(false);
    }
  };

  // Synchronous double-tap guard — `saving` state alone doesn't take effect
  // until the next render commits, same class of fix as home.tsx's
  // acceptingRef for accept-offer / the OTP-verify guard elsewhere.
  const savingRef = useRef(false);

  const handleSave = async () => {
    if (!token || savingRef.current) return;
    const trimmed = upiId.trim();
    if (trimmed && !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,64}$/.test(trimmed)) {
      Alert.alert("Invalid UPI ID", "Expected format e.g. name@bank.");
      return;
    }
    // The profile photo already saves immediately on pick — this button only
    // ever submits the UPI field, so tapping it without having edited UPI
    // (e.g. after just changing the photo, or a habitual re-tap) previously
    // surfaced the backend's generic "No changes to submit" error, easy to
    // trigger unintentionally since the photo picker and this button aren't
    // visually linked.
    if (trimmed === originalUpiIdRef.current) {
      Alert.alert("Nothing to save", "Your UPI ID hasn't changed.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const res = await saveBillingInfo(token, trimmed);
      if (!res.ok) {
        Alert.alert("Error", res.error);
        return;
      }
      if (res.cancelled) {
        Alert.alert("Request withdrawn", "Your pending UPI change has been withdrawn since it matched your current UPI ID.");
      } else {
        Alert.alert("Submitted for review", "Your billing info change has been sent to the admin team for review before it takes effect.");
      }
      originalUpiIdRef.current = trimmed;
      editedRef.current = false;
      // This save defines the pending state now (a withdrawal leaves none):
      // the read below must not report it as an admin decision.
      hadPendingRef.current = false;
      void loadPendingChangeRequest(token);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <SafeAreaView style={styles.safe}>
        <Stack.Screen options={{ animation: "fade" }} />
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={Colors.accent} />
        </View>
      </SafeAreaView>
    );
  }

  const retryLoad = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await loadBillingInfo();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      <Stack.Screen options={{ animation: "fade" }} />
      {/* Padding on both platforms: with edge-to-edge Android no longer
          resizes the window, so the UPI field stayed under the keyboard. */}
      <KeyboardAvoidingView style={styles.flex} behavior="padding">
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        // The first tap on Save used to only close the keyboard.
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <VerificationNavBar active="billing" />

        <View style={styles.notice}>
          <MaterialCommunityIcons name="credit-card-outline" size={22} color={Colors.accent} />
          <Text style={styles.noticeText}>Billing info is used to pay out your delivery earnings.</Text>
        </View>

        {pendingChangeRequest && (
          <View style={styles.pendingBanner}>
            <MaterialCommunityIcons name="clock-outline" size={18} color={Colors.warningText} />
            <View style={{ flex: 1, marginLeft: Spacing.sm }}>
              <Text style={styles.pendingBannerTitle}>Change pending admin review</Text>
              <Text style={styles.pendingBannerLine}>UPI ID: {pendingChangeRequest.changes.upi_id?.new}</Text>
            </View>
          </View>
        )}

        {loadFailed ? (
          <View style={styles.errorCard} accessibilityRole="alert">
            <MaterialCommunityIcons name="wifi-alert" size={22} color={Colors.warningText} />
            <Text style={styles.errorTitle}>Couldn&apos;t load your billing info</Text>
            <Text style={styles.errorText}>Check your connection and try again.</Text>
            <TouchableOpacity style={styles.retryButton} onPress={retryLoad} disabled={retrying} activeOpacity={0.85}>
              {retrying ? (
                <ActivityIndicator color={Colors.accent} size="small" />
              ) : (
                <Text style={styles.retryText}>Try again</Text>
              )}
            </TouchableOpacity>
          </View>
        ) : (
        <>
        <View style={styles.card}>
          <View style={styles.avatarRow}>
            <TouchableOpacity
              style={styles.avatarTouch}
              onPress={pickProfileImage}
              disabled={uploadingImage || !!profileImageUrl}
              activeOpacity={profileImageUrl ? 1 : 0.8}
            >
              {uploadingImage ? (
                <View style={styles.avatar}>
                  <ActivityIndicator color={Colors.accent} />
                </View>
              ) : profileImageUrl ? (
                <Image source={{ uri: profileImageUrl }} style={styles.avatar} />
              ) : (
                <View style={styles.avatar}>
                  <MaterialCommunityIcons name="account" size={30} color={Colors.accent} />
                </View>
              )}
              {!profileImageUrl && (
                <View style={styles.camBadge}>
                  <MaterialCommunityIcons name="camera" size={12} color={Colors.accentText} />
                </View>
              )}
              {!!profileImageUrl && (
                <View style={styles.lockBadge}>
                  <MaterialCommunityIcons name="lock" size={11} color={Colors.accentText} />
                </View>
              )}
            </TouchableOpacity>
            <View style={{ flex: 1 }}>
              <Text style={styles.inputLabel}>Driver Name</Text>
              <View style={styles.readOnlyField}>
                <Text style={styles.readOnlyText}>{name || "—"}</Text>
              </View>
              <Text style={styles.formatHintText}>
                {profileImageUrl
                  ? "Photo already on file — locked."
                  : "Tap the circle to add your photo (one-time, becomes read-only after)."}
              </Text>
            </View>
          </View>

          <Text style={[styles.inputLabel, { marginTop: Spacing.md }]}>UPI ID</Text>
          <TextInput
            style={styles.input}
            value={upiId}
            onChangeText={(t) => {
              editedRef.current = true;
              setUpiId(t);
            }}
            placeholder="e.g. name@bank"
            placeholderTextColor={Colors.textMuted}
            autoCapitalize="none"
          />
        </View>

        <TouchableOpacity
          style={[styles.submitButton, saving && styles.disabled]}
          onPress={handleSave}
          disabled={saving}
          activeOpacity={0.85}
        >
          {saving ? (
            <ActivityIndicator color={Colors.accentText} />
          ) : (
            <>
              <MaterialCommunityIcons name="check-circle-outline" size={21} color={Colors.accentText} />
              <Text style={styles.submitText}>Save Billing Info</Text>
            </>
          )}
        </TouchableOpacity>
        </>
        )}
      </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  flex: { flex: 1 },
  errorCard: {
    alignItems: "center",
    gap: Spacing.sm,
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
  },
  errorTitle: { color: Colors.text, fontSize: 15, fontWeight: "700", textAlign: "center" },
  errorText: { color: Colors.textSecondary, fontSize: 13, textAlign: "center" },
  retryButton: {
    minHeight: 44,
    minWidth: 140,
    paddingHorizontal: Spacing.lg,
    borderRadius: BorderRadius.md,
    borderWidth: 1.5,
    borderColor: Colors.accent,
    backgroundColor: Colors.card,
    alignItems: "center",
    justifyContent: "center",
    marginTop: Spacing.xs,
  },
  retryText: { color: Colors.accentInk, fontSize: 15, fontWeight: "700" },
  centered: { flex: 1, alignItems: "center", justifyContent: "center" },
  scroll: {
    width: "100%",
    maxWidth: MAX_CONTENT_WIDTH,
    alignSelf: "center",
    padding: Spacing.lg,
    paddingBottom: 48,
    gap: Spacing.md,
  },
  notice: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    padding: Spacing.md,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accentLight,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
  },
  noticeText: { flex: 1, color: Colors.accentDark, fontSize: 13, lineHeight: 18 },
  pendingBanner: { flexDirection: "row", alignItems: "flex-start", backgroundColor: Colors.warningLight, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.warningBorder, padding: Spacing.md, marginTop: Spacing.md },
  pendingBannerTitle: { fontWeight: "700", fontSize: 13, color: Colors.warningText, marginBottom: 2 },
  pendingBannerLine: { fontSize: 12, color: Colors.warningText },
  card: {
    backgroundColor: Colors.card,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 1,
    shadowRadius: 8,
    elevation: 2,
  },
  avatarRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md },
  avatarTouch: { position: "relative" },
  avatar: {
    width: 72,
    height: 72,
    borderRadius: 36,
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
    width: 22,
    height: 22,
    borderRadius: 11,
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
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: Colors.textMuted,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: Colors.card,
  },
  inputLabel: {
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  readOnlyField: {
    justifyContent: "center",
    backgroundColor: Colors.surfaceLight,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    height: 44,
  },
  readOnlyText: { color: Colors.text, fontSize: 15, fontWeight: "600" },
  formatHintText: { color: Colors.textMuted, fontSize: 11, fontWeight: "500", marginTop: 6 },
  input: {
    height: 48,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.surface,
    paddingHorizontal: Spacing.md,
    color: Colors.text,
    fontSize: 15,
  },
  submitButton: {
    height: 54,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accent,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    marginTop: Spacing.sm,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 4,
  },
  submitText: { color: Colors.accentText, fontSize: 16, fontWeight: "700" },
  disabled: { opacity: 0.55 },
});
