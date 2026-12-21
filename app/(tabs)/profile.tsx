import { useState, useEffect, useRef, useCallback, type ReactNode } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useFocusEffect } from "expo-router";
import { useIsFocused } from "@react-navigation/native";
import * as ImagePicker from "expo-image-picker";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../../constants/theme";
import { FadeInView } from "../../components/ui";
import { ScreenHeader } from "../../components/ScreenHeader";
import { WeatherBar } from "../../components/weather/WeatherBanner";
import { apiFetch, POLL_REQUEST } from "../../constants/api";
import { useOnForeground, useSmartPoll } from "../../lib/useSmartPoll";
import { getSession } from "../../session";
import { uploadRiderImage } from "../../lib/storage";
import { logoutGoingOffline } from "../../lib/logout";
import { useDevToolsEnabled } from "../../lib/devTools";
import BuildVersionLabel from "../../components/BuildVersionLabel";
import ProblemReportSheet from "../../components/ProblemReportSheet";
import { openScreen, openTab, useHardwareBack } from "../../lib/navigation";
import {
  editFormSeed,
  formIsDirty as identityFormIsDirty,
  isNoChangesAnswer,
  patchMatchesPending,
  pendingIdentityChanges,
  reseedValue,
  samePendingIdentity,
  type IdentityValues,
} from "../../lib/profileEdit";

type Profile = {
  user_id: string;
  name: string;
  email: string | null;
  phone: string;
  address: string | null;
  verification_document: string | null;
  verification_number: string | null;
  is_online: boolean;
  profile_image_url: string | null;
  vehicle_image_url: string | null;
  vehicle_type: string | null;
  vehicle_number: string | null;
  created_at: string;
};

// rider_profile_change_requests now also carries upi_id (billing-info.tsx
// submits into the same table/queue this screen already polls) — this used
// to be a 3-way name/email/address ternary that would have silently
// mislabeled it as "Address".
const CHANGE_FIELD_LABELS: Record<string, string> = {
  name: "Name",
  email: "Email",
  address: "Address",
  upi_id: "UPI ID",
};

export default function ProfileScreen() {
  const [profile, setProfile] = useState<Profile | null>(null);
  // Read by fetchProfile (a stable callback) to tell typed fields from untouched ones.
  const profileRef = useRef<Profile | null>(null);
  profileRef.current = profile;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [editing, setEditing] = useState(false);
  // Mirrors `editing` for fetchProfile / refreshOnReturn (stable callbacks):
  // a re-read must not overwrite what the rider is typing.
  const editingRef = useRef(false);
  editingRef.current = editing;
  const [saving, setSaving] = useState(false);
  // Synchronous double-tap guard — `saving` state alone doesn't take effect
  // until the next render commits, same class of fix as billing-info.tsx's
  // savingRef / home.tsx's acceptingRef. Found 2026-10-01 (bug_fixes doc,
  // finding D1).
  const savingRef = useRef(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [token, setToken] = useState("");
  // Developer tools entry (lib/devTools.ts): every build has it, shown only
  // once the build number below was tapped 7 times and the password entered.
  const devToolsOn = useDevToolsEnabled();
  const [reporting, setReporting] = useState(false);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [address, setAddress] = useState("");

  // name/email/address edits now go through admin review instead of applying
  // immediately — see requestProfileChange() on the backend. pendingRef
  // mirrors the state for the transition check in loadPendingChangeRequest
  // without reading state inside a setState updater (a real side effect
  // there would violate React's purity requirement for updaters — see the
  // shopkeeper app's equivalent fix for why). pollSeqRef guards against an
  // in-flight poll resolving out of order and clobbering fresher state.
  const [pendingChangeRequest, setPendingChangeRequest] = useState<{
    id: string;
    changes: Record<string, { old: string | null; new: string }>;
  } | null>(null);
  const pendingChangeRequestRef = useRef<typeof pendingChangeRequest>(null);
  const pollSeqRef = useRef(0);

  // When the profile was last asked for: the focus / foreground refresh skips
  // a fetch that has only just gone out (mount sets the token, which re-runs
  // the focus effect).
  const lastProfileFetchRef = useRef(0);
  // Returns the fresh profile (null on failure) so the decision path in
  // loadPendingChangeRequest can move untouched form fields to it.
  const fetchProfile = useCallback(async (t: string): Promise<Profile | null> => {
    lastProfileFetchRef.current = Date.now();
    try {
      const profileRes = await apiFetch<{ success: boolean; profile: Profile }>(
        "/delivery-partner/profile",
        {},
        t
      );
      if (profileRes.success) {
        const next = profileRes.profile;
        // While editing the form belongs to the rider: it was seeded from the
        // pending values (handleEdit) and only reseedForm moves untouched
        // fields, so a re-read never overwrites typing.
        if (!editingRef.current) {
          setName(next.name);
          setEmail(next.email || "");
          setAddress(next.address || "");
        }
        setProfile(next);
        setLoadError(false);
        return next;
      }
      setLoadError(true);
    } catch {
      setLoadError(true);
    }
    return null;
  }, []);

  // What the form was opened with (or last reseeded to): tells typed fields
  // from untouched ones for the discard prompt.
  const editSeedRef = useRef<IdentityValues | null>(null);
  // The pending request changed while editing (decided, or it loaded after
  // Edit). Untouched fields follow it, so Save neither re-sends a rejected
  // value nor withdraws a pending one; typed fields stay.
  const reseedForm = useCallback((from: IdentityValues, to: IdentityValues) => {
    setName((cur) => reseedValue(cur, from.name, to.name));
    setEmail((cur) => reseedValue(cur, from.email, to.email));
    setAddress((cur) => reseedValue(cur, from.address, to.address));
    editSeedRef.current = to;
  }, []);

  const loadPendingChangeRequest = useCallback(async (t: string) => {
    // Stale-response guard: only the most recently-issued fetch's result is
    // ever applied, so an earlier poll tick's response can't clobber fresher
    // state (e.g. one issued just before a submit, resolving just after).
    const seq = ++pollSeqRef.current;
    try {
      const res = await apiFetch<{ success: boolean; request: typeof pendingChangeRequest }>(
        "/delivery-partner/profile-change-request",
        { ...POLL_REQUEST },
        t
      );
      if (seq !== pollSeqRef.current) return;
      if (!res.success) {
        setLoadError(true);
        return;
      }
      setLoadError(false);

      const nextRequest = res.request ?? null;
      const prev = pendingChangeRequestRef.current;
      pendingChangeRequestRef.current = nextRequest;
      setPendingChangeRequest(nextRequest);

      // A previously-pending request just resolved (approved/rejected) —
      // re-fetch the profile so an approved name/email/address shows up
      // without needing to leave and re-enter this screen.
      if (prev && !nextRequest) {
        const before = profileRef.current;
        const fresh = await fetchProfile(t);
        if (fresh && editingRef.current) reseedForm(editFormSeed(before, prev), editFormSeed(fresh, null));
      } else if (nextRequest && editingRef.current && !samePendingIdentity(prev, nextRequest)) {
        // The approved row does not change while a request is pending.
        const current = profileRef.current;
        reseedForm(editFormSeed(current, prev), editFormSeed(current, nextRequest));
      }
    } catch {
      // Unlike the other risk-comparable screens (Delivery/Orders/Earnings,
      // already fixed for this), this poll's own failures were silently
      // swallowed with no staleness signal at all — a rider mid-edit with a
      // pending change request had no way to tell the 20s poll checking on
      // its approval status had stopped working. loadError now covers both
      // this poll and the initial fetchProfile load, surfaced via the same
      // staleBanner pattern once real data is already on screen.
      setLoadError(true);
    }
  }, [fetchProfile, reseedForm]);

  // While a change request is pending, poll for the admin's decision so the
  // banner clears (and the approved values refresh in) without needing to
  // leave and re-enter this screen.
  // One request at a time, only while this tab is on screen and the app is in
  // the foreground (useSmartPoll). Keyed on whether a request is pending, not
  // on the object each poll replaces.
  const isFocused = useIsFocused();
  useSmartPoll(() => (token ? loadPendingChangeRequest(token) : undefined), {
    intervalMs: 20_000,
    enabled: !!pendingChangeRequest && !!token && isFocused,
  });

  useEffect(() => {
    (async () => {
      const session = await getSession();
      if (!session?.token) {
        setLoading(false);
        return;
      }
      setToken(session.token);
      await Promise.all([
        fetchProfile(session.token),
        loadPendingChangeRequest(session.token),
      ]);
      setLoading(false);
    })();
  }, [fetchProfile, loadPendingChangeRequest]);

  // The tab stays mounted, so the profile (the Online/Offline pill included)
  // is also re-read on return to this tab and to the app; it used to load
  // only on mount and kept saying "Offline" after going online on Home.
  // Not while editing: picking a photo (edit mode only) backgrounds the app,
  // and a re-read on return could also replace the photo URL the upload just
  // set locally. Save / Cancel leave edit mode, and the next return re-reads.
  const refreshOnReturn = useCallback(() => {
    if (!token) return;
    loadPendingChangeRequest(token);
    if (editingRef.current) return;
    if (Date.now() - lastProfileFetchRef.current > 3_000) void fetchProfile(token);
  }, [token, loadPendingChangeRequest, fetchProfile]);
  useFocusEffect(refreshOnReturn);
  useOnForeground(refreshOnReturn, isFocused);

  // Uploads directly to the delivery_partner_image bucket (anon-direct, same
  // pattern as the shopkeeper app's lib/storage.ts) instead of the old
  // PATCH /delivery-partner/profile-image base64-to-backend flow — the
  // backend only stores the resulting public URL now.
  // Synchronous re-entry guard (audit D5, 2026-10-02). A fast double tap ran
  // this twice before the photo library opened; expo-image-picker rejects a
  // second concurrent picker, and nothing here caught it (unhandled
  // rejection). The guard stops the second run; the catch covers any other
  // permission/picker failure.
  const pickingImageRef = useRef(false);
  const handlePickImage = async () => {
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
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== "granted") {
      Alert.alert("Permission needed", "Allow photo library access to change your profile picture.");
      return;
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.7,
    });

    if (result.canceled || !result.assets?.[0]) return;

    const session = await getSession();
    if (!session?.user?.id || !session.token) {
      Alert.alert("Error", "Couldn't read your session. Please try again.");
      return;
    }

    setUploadingImage(true);
    try {
      const picked = result.assets[0];
      const uploadRes = await uploadRiderImage(picked.uri, { width: picked.width, height: picked.height });
      if (!uploadRes.ok) {
        Alert.alert("Error", uploadRes.error || "Failed to upload image. Please try again.");
        return;
      }
      // session.token, not the `token` state: that state is "" if the mount
      // read failed, and this PATCH would then go out unauthenticated after
      // the image was already uploaded (orphaned file, generic error).
      await apiFetch(
        "/delivery-partner/photo-urls",
        { method: "PATCH", body: { profile_image_url: uploadRes.url } },
        session.token
      );
      setProfile((prev) => (prev ? { ...prev, profile_image_url: uploadRes.url } : prev));
    } catch {
      Alert.alert("Error", "Failed to upload image. Please try again.");
    } finally {
      setUploadingImage(false);
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    const trimmedEmail = email.trim();
    // Same regex already used in signup.tsx — no validation existed here before,
    // unlike billing-info.tsx's UPI regex or documents.tsx's per-doc-type checks,
    // so a malformed email could land in the admin review queue. Found 2026-10-01
    // (bug_fixes doc, finding D2).
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      Alert.alert("Invalid email", "Please enter a valid email address.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const session = await getSession();
      if (!session?.user?.id || !session.token) {
        Alert.alert("Error", "Session expired. Please login again.");
        return;
      }

      const patch: Record<string, string> = {};
      const trimmedName = name.trim();
      if (!trimmedName) {
        // Previously an empty field was silently replaced with "Delivery
        // Partner" and submitted for admin review as a rename.
        Alert.alert("Name required", "Please enter your name.");
        return;
      }
      if (trimmedName !== (profile?.name ?? "")) patch.name = trimmedName;
      if (trimmedEmail !== (profile?.email ?? "")) patch.email = trimmedEmail;
      if (address.trim() !== (profile?.address ?? "")) patch.address = address.trim();

      // A genuinely-untouched form only needs a local bail. But if every
      // edited field was reverted back to its committed value while an
      // identity-field change request from an earlier session is still
      // pending, an empty patch here must still reach the backend — that's
      // the only way it learns the field was reverted and can withdraw the
      // now-stale request (see submitProfileChangeRequestInternal's
      // ownedFields reconciliation). Without this, a reverted field's stale
      // pending entry could sit forever with no way to cancel it (found
      // 2026-08-11).
      // The form starts from the pending values (handleEdit), so an empty
      // patch here means the rider set them back to the approved ones.
      const pendingIdentity = pendingIdentityChanges(pendingChangeRequest);
      const hasPendingIdentityFields = Object.keys(pendingIdentity).length > 0;
      if (Object.keys(patch).length === 0 && !hasPendingIdentityFields) {
        setEditing(false);
        return;
      }
      // Same as what is already waiting for review: nothing new to send.
      if (patchMatchesPending(patch, pendingIdentity)) {
        setEditing(false);
        return;
      }

      // Name/email/address no longer apply immediately — they go through
      // admin review (requestProfileChange on the backend). Revert the
      // visible fields to the still-current approved values; the pending
      // banner below shows what was actually submitted.
      const res = await apiFetch<{ success: boolean; request: typeof pendingChangeRequest; error?: string }>(
        "/delivery-partner/profile-change-request",
        { method: "POST", body: patch },
        // session.token, not the `token` state: that state is "" if the mount
        // read failed, and this POST would then go out unauthenticated.
        session.token
      );
      if (!res.success) {
        throw new Error(res.error || "Failed to submit changes");
      }

      pollSeqRef.current++; // invalidate any in-flight poll issued before this submit
      pendingChangeRequestRef.current = res.request;
      setPendingChangeRequest(res.request);
      if (profile) {
        setName(profile.name);
        setEmail(profile.email || "");
        setAddress(profile.address || "");
      }
      setEditing(false);
      if ((res as { cancelled?: boolean }).cancelled) {
        Alert.alert("Request withdrawn", "Your pending change request has been withdrawn since it matched your current details.");
      } else {
        Alert.alert("Submitted for review", "Your requested changes have been sent to the admin team and will apply once approved.");
      }
    } catch (err: any) {
      if (isNoChangesAnswer(err)) {
        // The admin decided the request in the last few seconds: reload what
        // was decided instead of showing an error.
        const hadPending = Object.keys(pendingIdentityChanges(pendingChangeRequestRef.current)).length > 0;
        setEditing(false);
        editingRef.current = false;
        if (token) {
          void fetchProfile(token);
          void loadPendingChangeRequest(token);
        }
        Alert.alert(hadPending ? "Already reviewed" : "Nothing to change", hadPending ? "Your earlier request was already reviewed." : "No changes to send.");
        return;
      }
      Alert.alert("Error", err?.message || "Failed to save profile.");
    } finally {
      // Was a bare statement after the try/catch (not a finally) — every early
      // `return` inside the try block above (session expired, no changes to
      // save) skipped it entirely, leaving `saving`/`savingRef` stuck `true`
      // forever. Found alongside D1 while adding the double-tap guard.
      savingRef.current = false;
      setSaving(false);
    }
  };

  // Logout waits on the network (active-delivery check, going offline): the
  // button shows a spinner and ignores taps meanwhile. It used to look like
  // nothing happened for seconds, inviting a second tap.
  const [loggingOut, setLoggingOut] = useState(false);
  const loggingOutRef = useRef(false);
  const handleLogout = () => {
    if (loggingOutRef.current) return;
    Alert.alert(
      "Logout",
      profile?.is_online
        ? "You're online. Logging out takes you offline, so you stop getting delivery requests."
        : "Are you sure you want to logout?",
      [
      { text: "Cancel", style: "cancel" },
      {
        text: "Logout",
        style: "destructive",
        onPress: async () => {
          if (loggingOutRef.current) return;
          loggingOutRef.current = true;
          setLoggingOut(true);
          // Clear the push token before wiping the session (needs the auth
          // token to authenticate the call) — otherwise a shared device kept
          // this rider's expo_push_token registered indefinitely, so the
          // next rider logging in on the same device would receive this
          // rider's order offers/status pushes until it happened to get
          // overwritten. Same fix already applied to the customer and
          // store-owner apps; this app was the one missed.
          // Also mark the rider offline and tear down background location
          // tracking before wiping the session — otherwise a rider logging
          // out mid-shift stayed is_online=true server-side (so dispatch
          // kept broadcasting new order offers to an account nobody could
          // act on) and the Expo TaskManager background task + its
          // persistent "Sharing your location…" notification kept running
          // on-device indefinitely, since the task's own getSession() guard
          // only silently no-ops per-firing once the token is gone rather
          // than actually stopping itself.
          // logoutGoingOffline (lib/logout.ts) also refuses mid-delivery and
          // offers "Log out anyway" when going offline can't be confirmed.
          try {
            if ((await logoutGoingOffline()) === "logged_out") return;
          } catch (err) {
            console.warn("[profile] logout failed:", err);
          }
          loggingOutRef.current = false;
          setLoggingOut(false);
        },
      },
      ]
    );
  };

  // Back while editing switched to Home and left the form open. Now the
  // Android button (and the Cancel chip) close the editing: at once when
  // nothing was typed, after asking when something was. Ignored while a save
  // is running. Not editing: the tab default applies (back goes to Home).
  const formIsDirty = identityFormIsDirty({ name, email, address }, editSeedRef.current);
  // Start from the pending values so a Save keeps them (lib/profileEdit.ts).
  const handleEdit = () => {
    const seed = editFormSeed(profile, pendingChangeRequestRef.current);
    editSeedRef.current = seed;
    setName(seed.name);
    setEmail(seed.email);
    setAddress(seed.address);
    setEditing(true);
  };
  const cancelEdit = () => {
    // Revert abandoned edits — otherwise the next Edit shows them and Save
    // would submit changes the rider thought they cancelled.
    setName(profile?.name ?? "");
    setEmail(profile?.email ?? "");
    setAddress(profile?.address ?? "");
    setEditing(false);
  };
  const requestCancelEdit = () => {
    if (savingRef.current) return;
    if (!formIsDirty) {
      cancelEdit();
      return;
    }
    Alert.alert("Discard changes?", "What you typed has not been sent.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: cancelEdit },
    ]);
  };
  useHardwareBack(() => {
    requestCancelEdit();
    return true;
  }, editing || saving);

  if (loading) {
    return (
      <SafeAreaView style={styles.centered}>
        <ActivityIndicator color={Colors.accent} size="large" />
      </SafeAreaView>
    );
  }

  if (loadError && !profile) {
    // Same error state as Orders, Earnings and Notifications, under the
    // tab's own weather bar and header.
    return (
      <SafeAreaView style={styles.safe} edges={["left", "right"]}>
        <WeatherBar active={isFocused} />
        <View style={styles.responsiveWrap}>
          <ScreenHeader title="Profile" />
          <View style={styles.errorState}>
            <View style={styles.errorIconWrap}>
              <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.warningText} />
            </View>
            <Text style={styles.errorTitle}>Couldn&apos;t load your profile</Text>
            <Text style={styles.errorSub}>Check your connection and try again.</Text>
            <TouchableOpacity
              style={styles.retryBtn}
              accessibilityRole="button"
              onPress={async () => {
                setLoading(true);
                const session = await getSession();
                if (session?.token) {
                  setToken(session.token);
                  await Promise.all([fetchProfile(session.token), loadPendingChangeRequest(session.token)]);
                }
                setLoading(false);
              }}
            >
              <Text style={styles.retryBtnText}>Try Again</Text>
            </TouchableOpacity>
          </View>
        </View>
      </SafeAreaView>
    );
  }

  const initial = profile?.name?.charAt(0)?.toUpperCase() || "?";

  return (
    // No top edge: the weather bar draws under the status bar.
    <SafeAreaView style={styles.safe} edges={["left", "right"]}>
      <WeatherBar active={isFocused} />
      <KeyboardAvoidingView
        style={styles.flex}
        // Padding on Android too: with edge-to-edge (SDK 54) the window is no
        // longer resized for the keyboard, so the multiline Address (last
        // field) stayed under the keys. The padding is the keyboard's measured
        // overlap, so it is 0 on a phone that still resizes.
        behavior="padding"
        keyboardVerticalOffset={Platform.OS === "ios" ? 8 : 0}
      >
      <View style={styles.responsiveWrap}>
      <ScreenHeader
        title="Profile"
        right={!editing ? (
          <TouchableOpacity
            style={styles.editChip}
            onPress={handleEdit}
            activeOpacity={0.8}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Edit profile"
          >
            <MaterialCommunityIcons name="pencil" size={14} color={Colors.accent} />
            <Text style={styles.editChipText}>Edit</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={styles.cancelChip}
            onPress={requestCancelEdit}
            disabled={saving}
            activeOpacity={0.8}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
          >
            <Text style={styles.cancelChipText}>Cancel</Text>
          </TouchableOpacity>
        )}
      />

      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        automaticallyAdjustKeyboardInsets
      >
        {loadError && profile && (
          <View style={styles.staleBanner}>
            <MaterialCommunityIcons name="wifi-alert" size={14} color={Colors.warningText} />
            <Text style={styles.staleBannerText}>Connection issue — this screen may be showing outdated info</Text>
          </View>
        )}
        <FadeInView>
          <View style={styles.avatarSection}>
            <TouchableOpacity
              style={styles.avatarOuter}
              onPress={editing ? handlePickImage : undefined}
              disabled={uploadingImage}
              activeOpacity={editing ? 0.7 : 1}
            >
              {profile?.profile_image_url ? (
                <Image source={{ uri: profile.profile_image_url }} style={styles.avatarImage} />
              ) : (
                <View style={styles.avatar}>
                  <Text style={styles.avatarText}>{initial}</Text>
                </View>
              )}

              {/* Camera overlay shown in edit mode */}
              {editing && (
                <View style={styles.avatarEditOverlay}>
                  {uploadingImage ? (
                    <ActivityIndicator size="small" color={Colors.accentText} />
                  ) : (
                    <MaterialCommunityIcons name="camera" size={22} color={Colors.accentText} />
                  )}
                </View>
              )}
            </TouchableOpacity>
            <Text style={styles.displayName}>{profile?.name}</Text>
            <View style={styles.badgeRow}>
              <View style={styles.roleBadge}>
                <MaterialCommunityIcons name="truck-delivery" size={12} color={Colors.accent} style={{ marginRight: 4 }} />
                <Text style={styles.roleText}>Delivery Partner</Text>
              </View>
              <View
                style={[
                  styles.statusPill,
                  { backgroundColor: profile?.is_online ? Colors.successLight : Colors.dangerLight },
                ]}
              >
                <View
                  style={[
                    styles.statusDot,
                    { backgroundColor: profile?.is_online ? Colors.success : Colors.danger },
                  ]}
                />
                <Text
                  style={[
                    styles.statusPillText,
                    { color: profile?.is_online ? Colors.successText : Colors.dangerText },
                  ]}
                >
                  {profile?.is_online ? "Online" : "Offline"}
                </Text>
              </View>
            </View>
          </View>

          {pendingChangeRequest && (
            <View style={styles.pendingBanner}>
              <MaterialCommunityIcons name="clock-outline" size={18} color={Colors.warningText} />
              <View style={{ flex: 1, marginLeft: Spacing.sm }}>
                <Text style={styles.pendingBannerTitle}>Changes pending admin review</Text>
                {Object.entries(pendingChangeRequest.changes).map(([field, diff]) => (
                  <Text key={field} style={styles.pendingBannerLine}>
                    {CHANGE_FIELD_LABELS[field] || field}: {diff.new}
                  </Text>
                ))}
              </View>
            </View>
          )}

          <SectionCard title="Account" icon="account-outline">
            <FieldRow label="Full Name" editing={editing} value={name} displayValue={profile?.name || ""} onChangeText={setName} icon="account" />
            <View style={styles.fieldDivider} />
            <FieldRow label="Phone" displayValue={profile?.phone || ""} readOnly icon="phone" />
            <View style={styles.fieldDivider} />
            <FieldRow label="Email" editing={editing} value={email} displayValue={profile?.email || "Not provided"} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" placeholder="email@example.com" icon="email" />
            <View style={styles.fieldDivider} />
            <FieldRow label="Address" editing={editing} value={address} displayValue={profile?.address || "Not provided"} onChangeText={setAddress} multiline placeholder="Your address" icon="map-marker" />
          </SectionCard>

          <SectionCard title="Vehicle Information" icon="truck-delivery-outline">
            <FieldRow
              label="Vehicle Type"
              displayValue={
                profile?.vehicle_type
                  ? profile.vehicle_type.charAt(0).toUpperCase() + profile.vehicle_type.slice(1)
                  : "Not set"
              }
              readOnly
              icon="motorbike"
            />
            <View style={styles.fieldDivider} />
            <FieldRow
              label="Vehicle Number"
              displayValue={profile?.vehicle_number || "Set in Documents → Vehicle Registration"}
              readOnly
              icon="card-text-outline"
              onPress={profile?.vehicle_number ? undefined : () => openScreen("/documents")}
            />
            <View style={styles.fieldDivider} />
            <View style={styles.fieldRowView}>
              <View style={styles.fieldLabelRow}>
                <MaterialCommunityIcons name="calendar-clock" size={14} color={Colors.accent} />
                <Text style={styles.fieldLabel}>Member Since</Text>
              </View>
              <Text style={styles.fieldValueMuted}>
                {profile?.created_at
                  ? new Date(profile.created_at).toLocaleDateString("en-IN", {
                      day: "numeric",
                      month: "long",
                      year: "numeric",
                    })
                  : "---"}
              </Text>
            </View>
          </SectionCard>

          {editing && (
            <TouchableOpacity
              style={[styles.saveButton, saving && { opacity: 0.5 }]}
              onPress={handleSave}
              disabled={saving}
            >
              {saving ? (
                <ActivityIndicator color={Colors.accentText} />
              ) : (
                <View style={styles.saveInner}>
                  <MaterialCommunityIcons name="check" size={20} color={Colors.accentText} />
                  <Text style={styles.saveText}>Save Changes</Text>
                </View>
              )}
            </TouchableOpacity>
          )}

          <View style={styles.quickActions}>
            <TouchableOpacity style={styles.quickActionBtn} onPress={() => openScreen("/documents")} activeOpacity={0.75}>
              <View style={styles.quickActionIconWrap}>
                <MaterialCommunityIcons name="file-document-edit-outline" size={20} color={Colors.accent} />
              </View>
              <View style={styles.quickActionCopy}>
                <Text style={styles.quickActionText}>Upload Documents</Text>
                <Text style={styles.quickActionSubtext}>Aadhaar, PAN, Driving License, Vehicle RC</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
            <View style={styles.fieldDivider} />
            <TouchableOpacity style={styles.quickActionBtn} onPress={() => openTab("/(tabs)/earnings")} activeOpacity={0.75}>
              <View style={styles.quickActionIconWrap}>
                <MaterialCommunityIcons name="chart-line" size={20} color={Colors.accent} />
              </View>
              <Text style={styles.quickActionText}>View Earnings</Text>
              <MaterialCommunityIcons name="chevron-right" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
            <View style={styles.fieldDivider} />
            <TouchableOpacity style={styles.quickActionBtn} onPress={() => openTab("/(tabs)/orders")} activeOpacity={0.75}>
              <View style={styles.quickActionIconWrap}>
                <MaterialCommunityIcons name="clipboard-list" size={20} color={Colors.accent} />
              </View>
              <Text style={styles.quickActionText}>Order History</Text>
              <MaterialCommunityIcons name="chevron-right" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
            <View style={styles.fieldDivider} />
            <TouchableOpacity style={styles.quickActionBtn} onPress={() => openScreen("/notification-preferences")} activeOpacity={0.75}>
              <View style={styles.quickActionIconWrap}>
                <MaterialCommunityIcons name="bell-outline" size={20} color={Colors.accent} />
              </View>
              <Text style={styles.quickActionText}>Notification Preferences</Text>
              <MaterialCommunityIcons name="chevron-right" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
            <View style={styles.fieldDivider} />
            {/* Sends the app's recent activity to the team (lib/problemReport.ts),
                only when the rider taps Send in the sheet. */}
            <TouchableOpacity style={styles.quickActionBtn} onPress={() => setReporting(true)} activeOpacity={0.75}>
              <View style={styles.quickActionIconWrap}>
                <MaterialCommunityIcons name="bug-outline" size={20} color={Colors.accent} />
              </View>
              <View style={styles.quickActionCopy}>
                <Text style={styles.quickActionText}>Report a problem</Text>
                <Text style={styles.quickActionSubtext}>Send the app&apos;s recent activity to Near &amp; Now</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            style={[styles.logoutButton, loggingOut && { opacity: 0.7 }]}
            onPress={handleLogout}
            disabled={loggingOut}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityState={{ busy: loggingOut, disabled: loggingOut }}
          >
            {loggingOut ? (
              <>
                <ActivityIndicator size="small" color={Colors.danger} />
                <Text style={styles.logoutText}>Logging out…</Text>
              </>
            ) : (
              <>
                <MaterialCommunityIcons name="logout" size={18} color={Colors.danger} />
                <Text style={styles.logoutText}>Logout</Text>
              </>
            )}
          </TouchableOpacity>

          {devToolsOn && (
            <TouchableOpacity style={styles.devToolsRow} onPress={() => openScreen("/dev-tools")} activeOpacity={0.75}>
              <View style={styles.quickActionIconWrap}>
                <MaterialCommunityIcons name="wrench-outline" size={20} color={Colors.accent} />
              </View>
              <View style={styles.quickActionCopy}>
                <Text style={styles.quickActionText}>Developer tools</Text>
                <Text style={styles.quickActionSubtext}>App health, activity log, demo order, checks</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={Colors.textMuted} />
            </TouchableOpacity>
          )}

          {/* The real installed version and build number (was a hardcoded
              "v1.0.0"). Seven taps and the password unlock the developer
              tools on this phone, in every build. */}
          <BuildVersionLabel style={styles.version} />
        </FadeInView>
      </ScrollView>
      <ProblemReportSheet visible={reporting} onClose={() => setReporting(false)} />
      </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function SectionCard({ title, icon, children }: { title: string; icon: string; children: ReactNode }) {
  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <View style={styles.cardIconWrap}>
          <MaterialCommunityIcons name={icon as any} size={15} color={Colors.accent} />
        </View>
        <Text style={styles.cardTitle}>{title}</Text>
      </View>
      <View style={styles.cardBody}>{children}</View>
    </View>
  );
}

function FieldRow({ label, editing, value, displayValue, onChangeText, readOnly, keyboardType, autoCapitalize, multiline, placeholder, icon, onPress }: {
  label: string; editing?: boolean; value?: string; displayValue: string; onChangeText?: (t: string) => void; readOnly?: boolean; keyboardType?: any; autoCapitalize?: any; multiline?: boolean; placeholder?: string; icon?: string; onPress?: () => void;
}) {
  const content = (
    <View style={{ paddingVertical: Spacing.sm }}>
      <View style={styles.fieldLabelRow}>
        {icon && <MaterialCommunityIcons name={icon as any} size={14} color={Colors.accent} />}
        <Text style={styles.fieldLabel}>{label}</Text>
        {readOnly && !onPress && (
          <View style={styles.readOnlyBadge}>
            <MaterialCommunityIcons name="lock" size={10} color={Colors.textMuted} />
          </View>
        )}
      </View>
      {editing && !readOnly ? (
        <TextInput
          style={[styles.fieldInput, multiline && { height: 60, textAlignVertical: "top", paddingTop: 10 }]}
          value={value}
          onChangeText={onChangeText}
          keyboardType={keyboardType}
          autoCapitalize={autoCapitalize}
          multiline={multiline}
          placeholder={placeholder}
          placeholderTextColor={Colors.textMuted}
        />
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={[readOnly ? styles.fieldValueMuted : styles.fieldValue, onPress && { color: Colors.accentInk }]}>
            {displayValue}
          </Text>
          {onPress && <MaterialCommunityIcons name="chevron-right" size={16} color={Colors.accent} />}
        </View>
      )}
    </View>
  );

  return onPress ? (
    <TouchableOpacity activeOpacity={0.6} onPress={onPress}>
      {content}
    </TouchableOpacity>
  ) : (
    content
  );
}

const styles = StyleSheet.create({
  responsiveWrap: { flex: 1, width: "100%", maxWidth: MAX_CONTENT_WIDTH, alignSelf: "center" },
  safe: { flex: 1, backgroundColor: Colors.bg },
  flex: { flex: 1 },
  centered: { flex: 1, backgroundColor: Colors.bg, alignItems: "center", justifyContent: "center" },
  // The first-load error state (as in orders.tsx).
  errorState: { flex: 1, alignItems: "center", justifyContent: "center", paddingBottom: 60 },
  errorIconWrap: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: Colors.warningLight,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.md,
  },
  errorTitle: { color: Colors.text, fontSize: 17, fontWeight: "700", marginTop: Spacing.sm },
  errorSub: { color: Colors.textMuted, fontSize: 14, marginTop: 6, textAlign: "center", paddingHorizontal: Spacing.xl },
  retryBtn: {
    marginTop: Spacing.md,
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.lg,
    minHeight: 44,
    justifyContent: "center",
  },
  retryBtnText: { color: Colors.accentText, fontWeight: "700" },
  cancelText: { color: Colors.textSecondary, fontSize: 15, fontWeight: "600" },
  staleBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: Colors.warningLight,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
    marginBottom: Spacing.md,
  },
  staleBannerText: { color: Colors.warningText, fontSize: 12, fontWeight: "600", flex: 1 },
  scroll: { padding: Spacing.lg, paddingBottom: 140 },

  editChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: Colors.accentLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderWidth: 1,
    borderColor: Colors.accentBorder,
  },
  editChipText: { color: Colors.accentInk, fontSize: 13, fontWeight: "700" },
  cancelChip: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: BorderRadius.round,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
  },
  cancelChipText: { color: Colors.textSecondary, fontSize: 13, fontWeight: "600" },

  avatarSection: { alignItems: "center", marginTop: Spacing.lg, marginBottom: Spacing.lg },
  avatarOuter: { position: "relative", marginBottom: Spacing.md, width: 96, height: 96 },
  avatar: {
    width: 96,
    height: 96,
    borderRadius: 48,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 4,
    borderColor: Colors.card,
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 1,
    shadowRadius: 10,
    elevation: 4,
  },
  avatarImage: {
    width: 96,
    height: 96,
    borderRadius: 48,
    borderWidth: 4,
    borderColor: Colors.card,
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 1,
    shadowRadius: 10,
    elevation: 4,
  },
  avatarText: { color: Colors.accentInk, fontSize: 34, fontWeight: "800" },
  avatarEditOverlay: {
    position: "absolute",
    top: 0, left: 0, right: 0, bottom: 0,
    borderRadius: 48,
    backgroundColor: Colors.overlay,
    alignItems: "center",
    justifyContent: "center",
  },
  displayName: { color: Colors.text, fontSize: 22, fontWeight: "700", marginTop: Spacing.xs },
  badgeRow: { flexDirection: "row", alignItems: "center", gap: Spacing.sm, marginTop: 8, flexWrap: "wrap", justifyContent: "center" },
  roleBadge: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderColor: Colors.accentLight, borderRadius: BorderRadius.round, paddingHorizontal: Spacing.md, paddingVertical: 4, backgroundColor: Colors.accentLight },
  roleText: { color: Colors.accentInk, fontSize: 12, fontWeight: "600" },
  statusPill: { flexDirection: "row", alignItems: "center", gap: 5, borderRadius: BorderRadius.round, paddingHorizontal: 10, paddingVertical: 4 },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  statusPillText: { fontSize: 11, fontWeight: "700" },

  card: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Colors.border,
    marginBottom: Spacing.md,
    overflow: "hidden",
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 1,
    shadowRadius: 8,
    elevation: 2,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: Colors.border,
    backgroundColor: Colors.surface,
  },
  cardIconWrap: { width: 28, height: 28, borderRadius: BorderRadius.sm, backgroundColor: Colors.accentLight, alignItems: "center", justifyContent: "center" },
  cardTitle: { color: Colors.text, fontSize: 14, fontWeight: "700" },
  cardBody: { padding: Spacing.lg },

  pendingBanner: { flexDirection: "row", alignItems: "flex-start", backgroundColor: Colors.warningLight, borderRadius: BorderRadius.lg, borderWidth: 1, borderColor: Colors.warningBorder, padding: Spacing.md, marginBottom: Spacing.md },
  pendingBannerTitle: { fontWeight: "700", fontSize: 13, color: Colors.warningText, marginBottom: 2 },
  pendingBannerLine: { fontSize: 12, color: Colors.warningText },
  fieldRowView: { paddingVertical: Spacing.sm },
  fieldLabelRow: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 4 },
  fieldLabel: { color: Colors.textMuted, fontSize: 12, fontWeight: "600", letterSpacing: 0.5, textTransform: "uppercase" },
  readOnlyBadge: { marginLeft: 4 },
  fieldValue: { color: Colors.text, fontSize: 16 },
  fieldValueMuted: { color: Colors.textSecondary, fontSize: 16 },
  fieldInput: { backgroundColor: Colors.surface, borderRadius: BorderRadius.sm, paddingHorizontal: Spacing.md, height: 42, color: Colors.text, fontSize: 15, borderWidth: 1, borderColor: Colors.accentBorder },
  fieldDivider: { height: 1, backgroundColor: Colors.border },

  quickActions: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Colors.border,
    marginBottom: Spacing.md,
    overflow: "hidden",
    shadowColor: Colors.shadow,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 1,
    shadowRadius: 8,
    elevation: 2,
  },
  quickActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    padding: Spacing.lg,
  },
  quickActionIconWrap: {
    width: 36,
    height: 36,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },
  quickActionCopy: { flex: 1 },
  quickActionText: { flex: 1, color: Colors.text, fontSize: 15, fontWeight: "600" },
  quickActionSubtext: { color: Colors.textMuted, fontSize: 12, marginTop: 2 },

  saveButton: { backgroundColor: Colors.accent, borderRadius: BorderRadius.md, height: 52, alignItems: "center", justifyContent: "center", marginTop: Spacing.sm, marginBottom: Spacing.md, shadowColor: "#000", shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.15, shadowRadius: 8, elevation: 4 },
  saveInner: { flexDirection: "row", alignItems: "center", gap: 8 },
  saveText: { color: Colors.accentText, fontSize: 16, fontWeight: "700" },
  logoutButton: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: Spacing.sm, paddingVertical: Spacing.md, borderWidth: 1.5, borderColor: Colors.dangerBorder, borderRadius: BorderRadius.md, backgroundColor: Colors.dangerLight },
  logoutText: { color: Colors.dangerText, fontSize: 15, fontWeight: "600" },
  devToolsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    padding: Spacing.lg,
    marginTop: Spacing.md,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Colors.border,
  },
  version: { marginTop: Spacing.lg },
});
