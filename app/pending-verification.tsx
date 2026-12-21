import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  BackHandler,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Stack, router } from "expo-router";
import { useIsFocused } from "@react-navigation/native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../constants/theme";
import { getSession } from "../session";
import { apiFetch, POLL_REQUEST } from "../constants/api";
import { restoreRiderRealtimeSession } from "../lib/riderRealtimeAuth";
import { useRiderVerificationGate } from "../lib/useRiderVerificationGate";
import { isVehicleRegistrationRequired, REQUIRED_DOC_KEYS, type RequiredDocKey } from "../lib/riderVerificationDocuments";
import { fetchBillingInfo } from "../lib/billingInfo";
import { formatPhoneForDisplay } from "../constants/config";
import { supabase, uniqueTopicSuffix } from "../lib/supabase";
import { useSmartPoll } from "../lib/useSmartPoll";
import { useSupportContacts } from "../lib/supportContacts";
import { logout } from "../lib/logout";
import VerificationNavBar from "../components/VerificationNavBar";
import { callNumber } from "../lib/openLink";
import { openHome, openScreen, useHardwareBack } from "../lib/navigation";


const STEPS = [
  { key: "upload", label: "Upload documents", icon: "cloud-upload-outline" as const },
  { key: "billing", label: "Upload billing details", icon: "credit-card-outline" as const },
  { key: "review", label: "Admin verification", icon: "shield-check-outline" as const },
  { key: "live", label: "Start delivering", icon: "truck-fast-outline" as const },
];

const DOC_LABELS: Record<RequiredDocKey, string> = {
  aadhaar_front: "Aadhaar Card (Front)",
  aadhaar_back: "Aadhaar Card (Back)",
  pan_front: "PAN Card (Front)",
  pan_back: "PAN Card (Back)",
  driving_license_front: "Driving License (Front)",
  driving_license_back: "Driving License (Back)",
  vehicle_registration: "Vehicle Registration (RC)",
  vehicle_photo_front: "Vehicle Photo (Front)",
  vehicle_photo_side: "Vehicle Photo (Side)",
  vehicle_photo_rear: "Vehicle Photo (Rear)",
};

export default function PendingVerificationScreen() {
  const supportContacts = useSupportContacts();
  // The gate hook is already the single source of truth for profile/doc
  // state — it fetches on mount, on every screen focus, and every 30s. This
  // screen used to run a second, fully independent profile+docs fetch of its
  // own (plus its own separate 10s poll) on top of that, which meant every
  // visit — especially now that the nav bar makes jumping between
  // Details/Status/Documents common — fired 2x the network round-trips it
  // needed to, which is what made navigating between these screens feel slow.
  // Consolidated onto the hook's own `refresh`/`verified` so there's exactly
  // one fetch path, driven by exactly one 30s poll plus Realtime.
  const { checking, profile, documents, documentsUploaded, verified, refresh } =
    useRiderVerificationGate("require-pending");
  const [refreshing, setRefreshing] = useState(false);
  const realtimeChannelRef = useRef<ReturnType<typeof supabase.channel> | null>(null);

  const hasSubmittedDocs = documentsUploaded;

  // Android back. Verified: Home (the tabs already in the stack, or a fresh
  // stack with them) instead of leaving the app. Not verified: this is the
  // root of the verification hub, so back leaves the app like any root
  // screen; if something sits underneath (it can only be screens this rider
  // may not use yet), popping to it showed them for a moment before their
  // check sent the rider straight back here, so close the app instead.
  // Documents, Billing and Details open over this screen and handle their own
  // back (focus-scoped).
  useHardwareBack(() => {
    if (verified) {
      openHome();
      return true;
    }
    if (router.canGoBack()) {
      BackHandler.exitApp();
      return true;
    }
    return false;
  });

  // Neither useRiderVerificationGate nor its profile fetch knows about
  // billing/UPI — that lives entirely in billing-info.tsx's own fetch +
  // change-request endpoints — so this screen tracks it separately to know
  // whether the "Upload billing details" step is done.
  const [billingComplete, setBillingComplete] = useState(false);
  // Resolves false when the billing read failed, so a tap on "Check
  // Verification Status" can say so.
  const checkBillingStatus = useCallback(async (): Promise<boolean> => {
    const session = await getSession();
    if (!session?.token) return true;
    try {
      const [info, changeReqJson] = await Promise.all([
        fetchBillingInfo(session.token, POLL_REQUEST),
        apiFetch<{ success: boolean; request: { changes: Record<string, unknown> } | null }>(
          "/delivery-partner/profile-change-request",
          { ...POLL_REQUEST },
          session.token
        ).catch(() => null),
      ]);
      const hasPendingUpi = !!changeReqJson?.request && "upi_id" in changeReqJson.request.changes;
      setBillingComplete(!!info.upiId || hasPendingUpi);
      return true;
    } catch {
      /* non-fatal — step just shows as not-yet-done */
      return false;
    }
  }, []);

  useEffect(() => {
    void checkBillingStatus();
  }, [checkBillingStatus]);

  // Retries periodically while billing isn't yet confirmed complete —
  // previously only a manual "Check Verification Status" tap or an
  // unrelated delivery_partners UPDATE ever re-ran this, so a one-off
  // network blip at mount could leave "step 1 of 4" stuck indefinitely even
  // after the rider genuinely completed billing. One check at a time, paused
  // in the background, and only while this screen is on top (useSmartPoll).
  const isFocused = useIsFocused();
  useSmartPoll(checkBillingStatus, { intervalMs: 30_000, enabled: !billingComplete && isFocused });

  const checkApprovalNow = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      // Neither call throws: the gate's check returns null when it could not
      // complete (it sets checkFailed instead) and the billing read returns
      // false. Offline, the button used to spin and then change nothing.
      const [result, billingOk] = await Promise.all([refresh({ fresh: true }), checkBillingStatus()]);
      // null is also "signed out" (the gate has already gone to /phone).
      const stillSignedIn = !!(await getSession())?.token;
      if (!silent && stillSignedIn && (result === null || !billingOk)) {
        Alert.alert("Could not refresh", "Check your connection and try again.");
      }
    } catch {
      if (!silent) Alert.alert("Could not refresh", "Check your connection and try again.");
    } finally {
      if (!silent) setRefreshing(false);
    }
  }, [refresh, checkBillingStatus]);

  // Deliberately no auto-redirect to /documents when docs are incomplete —
  // this screen must stay freely reachable via the back button while docs
  // are still in progress (the rider tapped back from /documents on
  // purpose). Once approved, this screen also stays put (no auto-alert, no
  // auto-navigate) — the rider sees the "Verified" state right here and
  // moves on to /(tabs)/home only by tapping "Start Delivering" below.

  // Realtime: near-instant notice the moment an admin approves this rider,
  // via the narrowly-scoped Supabase Auth bridge session the backend mints
  // at login/signup solely so Realtime's RLS check (auth.uid()) has
  // something real to evaluate for this rider's own row — see
  // riderAuthBridge.service.ts / partner_own_record RLS policy. Absent
  // session.supabaseSession just means the mint failed server-side; the
  // gate hook's own 30s poll still covers that case.
  useEffect(() => {
    let cancelled = false;
    restoreRiderRealtimeSession(supabase).then((driverUserId) => {
      if (cancelled || !driverUserId) return;

      realtimeChannelRef.current = supabase
        // Unique per subscription: Home watches the same row (lib/supabase.ts).
        .channel(`rider-status:${driverUserId}:${uniqueTopicSuffix()}`)
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "delivery_partners",
            filter: `user_id=eq.${driverUserId}`,
          },
          () => {
            void refresh({ fresh: true });
            void checkBillingStatus();
          }
        )
        .subscribe();
    });

    return () => {
      cancelled = true;
      // removeChannel (not just unsubscribe) so the channel object is also
      // dropped from the client's list — this screen is remounted on every
      // nav-bar bounce and was accumulating channels for the app's lifetime.
      if (realtimeChannelRef.current) void supabase.removeChannel(realtimeChannelRef.current);
      realtimeChannelRef.current = null;
    };
  }, [refresh, checkBillingStatus]);

  const handleLogout = () => {
    Alert.alert("Logout", "Are you sure you want to logout?", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Logout",
        style: "destructive",
        onPress: async () => {
          // Clear the push token before wiping the session — otherwise a
          // shared device kept this rider's expo_push_token registered
          // indefinitely, so the next rider logging in on the same device
          // would receive this rider's order offers/status pushes until it
          // happened to get overwritten. Same guard profile.tsx already
          // has; this screen and signup.tsx were missed.
          await logout();
        },
      },
    ]);
  };

  if (checking) {
    return (
      <SafeAreaView style={styles.safe}>
        <Stack.Screen options={{ animation: "fade", gestureEnabled: verified }} />
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={Colors.accent} />
        </View>
      </SafeAreaView>
    );
  }

  // Billing alone must not mark "Upload documents" as done.
  const currentStep = verified ? 3 : hasSubmittedDocs && billingComplete ? 2 : hasSubmittedDocs ? 1 : 0;
  const status = profile?.status || "pending_verification";
  const isSuspended = status === "suspended" || status === "offboarded";

  const requiredKeys = REQUIRED_DOC_KEYS.filter(
    (key) => key !== "vehicle_registration" || isVehicleRegistrationRequired(profile?.vehicle_type)
  );
  const uploadedCount = documents.filter((d) => requiredKeys.includes(d.doc_type) && !!d.url).length;
  const docsComplete = uploadedCount >= requiredKeys.length;
  const rejectedDocs = documents.filter((d) => requiredKeys.includes(d.doc_type) && d.status === "rejected");

  return (
    <SafeAreaView style={styles.safe}>
      <Stack.Screen options={{ animation: "fade", gestureEnabled: verified }} />
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
      >
        <View>
          <VerificationNavBar active="status" />

          <View style={styles.hero}>
            {/* The circle takes the state's own tint (red / green), not the brand's. */}
            <View
              style={[
                styles.heroIcon,
                isSuspended ? { backgroundColor: Colors.dangerLight } : verified ? { backgroundColor: Colors.successLight } : null,
              ]}
            >
              <MaterialCommunityIcons
                name={isSuspended ? "alert-circle-outline" : verified ? "check-circle-outline" : "timer-sand"}
                size={34}
                color={isSuspended ? Colors.danger : verified ? Colors.success : Colors.accent}
              />
            </View>
            <Text style={styles.heroTitle}>
              {isSuspended ? "Account Restricted" : verified ? "Account Verified" : "Verification Pending"}
            </Text>
            <Text style={styles.heroSub}>
              {isSuspended
                ? "Your account is not active. Contact support for assistance."
                : verified
                  ? "Your documents have been approved. Tap below to start delivering."
                  : "You can access deliveries only after our team verifies your documents."}
            </Text>
          </View>

          {profile?.name ? (
            <View style={styles.nameCard}>
              <MaterialCommunityIcons name="account-circle-outline" size={22} color={Colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={styles.nameText}>{profile.name}</Text>
                <Text style={[styles.nameMeta, isSuspended ? styles.nameMetaSuspended : verified && styles.nameMetaVerified]}>
                  {isSuspended ? "Not allowed to go online" : verified ? "Verified" : "Not verified yet"}
                </Text>
              </View>
            </View>
          ) : null}

          {!isSuspended && verified && (
            <TouchableOpacity
              style={[styles.primaryBtn, { marginBottom: Spacing.md }]}
              // openHome, not replace: over the tabs a replace mounted a
              // SECOND copy (two Homes, two GPS loops, two offer rings).
              onPress={openHome}
              activeOpacity={0.85}
            >
              <MaterialCommunityIcons name="truck-fast-outline" size={18} color={Colors.accentText} />
              <Text style={styles.primaryBtnText}>Start Delivering</Text>
            </TouchableOpacity>
          )}

          {!isSuspended && !verified && (
            <>
              <View style={styles.stepsCard}>
                <Text style={styles.sectionTitle}>What happens next</Text>
                {STEPS.map((step, index) => {
                  const done = index < currentStep;
                  const active = index === currentStep;
                  return (
                    <View key={step.key} style={styles.stepRow}>
                      <View
                        style={[
                          styles.stepDot,
                          done && styles.stepDotDone,
                          active && styles.stepDotActive,
                        ]}
                      >
                        <MaterialCommunityIcons
                          name={done ? "check" : step.icon}
                          size={14}
                          color={done ? Colors.accentText : active ? Colors.accent : Colors.textMuted}
                        />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.stepLabel, active && styles.stepLabelActive]}>
                          {step.label}
                        </Text>
                        {active && step.key === "upload" && (
                          <Text style={styles.stepHint}>
                            Upload Aadhaar, PAN, Driving License and vehicle details
                          </Text>
                        )}
                        {active && step.key === "billing" && (
                          <Text style={styles.stepHint}>
                            Add your UPI ID so we can pay out your delivery earnings
                          </Text>
                        )}
                        {active && step.key === "review" && (
                          <Text style={styles.stepHint}>
                            Our admins are reviewing your submission
                          </Text>
                        )}
                      </View>
                    </View>
                  );
                })}
              </View>

              <View style={styles.docsCard}>
                <View style={styles.docsHeader}>
                  <Text style={styles.sectionTitle}>Required documents</Text>
                  <View style={[styles.countBadge, docsComplete && styles.countBadgeDone]}>
                    <Text style={[styles.countText, docsComplete && styles.countTextDone]}>
                      {uploadedCount}/{requiredKeys.length}
                    </Text>
                  </View>
                </View>
                <Text style={styles.docsDesc}>
                  Upload Aadhaar (front &amp; back), PAN (front &amp; back), Driving License (front &amp; back), and Vehicle Registration — Vehicle Registration isn&apos;t required for cycles or e-bikes.
                </Text>

                {rejectedDocs.map((doc) => (
                  <View key={doc.doc_type} style={styles.rejectionRow}>
                    <MaterialCommunityIcons name="close-circle" size={15} color={Colors.danger} />
                    <Text style={styles.rejectionRowText}>
                      {DOC_LABELS[doc.doc_type]} needs to be re-uploaded
                      {doc.rejection_reason ? ` — ${doc.rejection_reason}` : ""}
                    </Text>
                  </View>
                ))}

                <TouchableOpacity
                  style={styles.primaryBtn}
                  // navigate: opens over Status (back pops here) and a double
                  // tap cannot stack two copies.
                  onPress={() => openScreen("/documents")}
                  activeOpacity={0.85}
                >
                  <MaterialCommunityIcons name="cloud-upload-outline" size={18} color={Colors.accentText} />
                  <Text style={styles.primaryBtnText}>
                    {docsComplete ? "Review Uploaded Documents" : "Upload Documents"}
                  </Text>
                </TouchableOpacity>
              </View>
            </>
          )}

          {!verified && (
            <TouchableOpacity
              style={[styles.secondaryBtn, refreshing && { opacity: 0.6 }]}
              onPress={() => checkApprovalNow(false)}
              disabled={refreshing}
              activeOpacity={0.85}
            >
              {refreshing ? (
                <ActivityIndicator color={Colors.accent} />
              ) : (
                <>
                  <MaterialCommunityIcons name="refresh" size={18} color={Colors.accent} />
                  <Text style={styles.secondaryBtnText}>Check Verification Status</Text>
                </>
              )}
            </TouchableOpacity>
          )}

          <View style={styles.helpCard}>
            <Text style={styles.sectionTitle}>Contact an admin</Text>
            {supportContacts.map((admin) => (
              <TouchableOpacity
                key={admin.phone}
                style={styles.adminRow}
                onPress={() => callNumber(admin.phone)}
                activeOpacity={0.7}
              >
                <View style={{ flex: 1 }}>
                  <Text style={styles.adminName}>{admin.name}</Text>
                  <Text style={styles.adminPhone}>{formatPhoneForDisplay(admin.phone)}</Text>
                </View>
                <View style={styles.adminCallBtn}>
                  <MaterialCommunityIcons name="phone" size={16} color={Colors.accent} />
                </View>
              </TouchableOpacity>
            ))}
          </View>

          <TouchableOpacity style={styles.logoutBtn} onPress={handleLogout} activeOpacity={0.85}>
            <MaterialCommunityIcons name="logout" size={18} color={Colors.danger} />
            <Text style={styles.logoutText}>Logout</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  centered: { flex: 1, alignItems: "center", justifyContent: "center" },
  scroll: {
    width: "100%",
    maxWidth: MAX_CONTENT_WIDTH,
    alignSelf: "center",
    padding: Spacing.lg,
    paddingBottom: 48,
  },
  hero: { alignItems: "center", marginBottom: Spacing.xl, paddingTop: Spacing.md },
  heroIcon: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: Spacing.md,
  },
  heroTitle: { color: Colors.text, fontSize: 24, fontWeight: "800" },
  heroSub: {
    color: Colors.textSecondary,
    fontSize: 14,
    textAlign: "center",
    lineHeight: 21,
    marginTop: Spacing.sm,
    paddingHorizontal: Spacing.md,
  },
  nameCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.lg,
    marginBottom: Spacing.md,
  },
  nameText: { color: Colors.text, fontSize: 16, fontWeight: "700" },
  nameMeta: { color: Colors.warningText, fontSize: 12, fontWeight: "600", marginTop: 2 },
  nameMetaVerified: { color: Colors.successText },
  // Same severity as the red "Account Restricted" hero above.
  nameMetaSuspended: { color: Colors.dangerText },
  stepsCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.lg,
    marginBottom: Spacing.md,
  },
  sectionTitle: { color: Colors.text, fontSize: 15, fontWeight: "700", marginBottom: Spacing.md },
  stepRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: Spacing.md,
    marginBottom: Spacing.md,
  },
  stepDot: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: Colors.surface,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  stepDotActive: { backgroundColor: Colors.accentLight, borderColor: Colors.accentBorder },
  // A finished step is a positive state: green tick, never saffron.
  stepDotDone: { backgroundColor: Colors.success, borderColor: Colors.success },
  stepLabel: { color: Colors.textSecondary, fontSize: 14, fontWeight: "600" },
  stepLabelActive: { color: Colors.text, fontWeight: "700" },
  stepHint: { color: Colors.textMuted, fontSize: 12, marginTop: 2, lineHeight: 17 },
  docsCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.lg,
    marginBottom: Spacing.md,
  },
  docsHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  countBadge: {
    backgroundColor: Colors.warningLight,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  countBadgeDone: { backgroundColor: Colors.successLight },
  countText: { color: Colors.warningText, fontSize: 12, fontWeight: "700" },
  countTextDone: { color: Colors.successText },
  docsDesc: {
    color: Colors.textSecondary,
    fontSize: 13,
    lineHeight: 19,
    marginBottom: Spacing.lg,
  },
  rejectionRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    backgroundColor: Colors.dangerLight,
    borderWidth: 1,
    borderColor: Colors.dangerBorder,
    borderRadius: BorderRadius.md,
    padding: Spacing.sm,
    marginBottom: Spacing.sm,
  },
  rejectionRowText: { color: Colors.dangerText, fontSize: 12, fontWeight: "600", flex: 1, lineHeight: 16 },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    backgroundColor: Colors.accent,
    borderRadius: BorderRadius.lg,
    paddingVertical: 15,
  },
  primaryBtnText: { color: Colors.accentText, fontSize: 15, fontWeight: "700" },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    borderWidth: 1.5,
    borderColor: Colors.accentBorder,
    paddingVertical: 14,
    marginBottom: Spacing.md,
  },
  secondaryBtnText: { color: Colors.accentInk, fontSize: 14, fontWeight: "700" },
  helpCard: {
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    borderColor: Colors.border,
    padding: Spacing.lg,
    marginBottom: Spacing.md,
  },
  adminRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md, paddingVertical: Spacing.sm },
  adminName: { color: Colors.text, fontSize: 14, fontWeight: "700" },
  adminPhone: { color: Colors.textMuted, fontSize: 12, marginTop: 1 },
  adminCallBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },
  logoutBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    borderWidth: 1.5,
    borderColor: Colors.dangerBorder,
    borderRadius: BorderRadius.lg,
    paddingVertical: 14,
    backgroundColor: Colors.dangerLight,
  },
  logoutText: { color: Colors.dangerText, fontSize: 15, fontWeight: "700" },
});
