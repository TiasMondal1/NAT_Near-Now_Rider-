import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Stack, useRouter, useFocusEffect } from "expo-router";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import { Colors, Spacing, BorderRadius, MAX_CONTENT_WIDTH } from "../constants/theme";
import { ScreenHeader } from "../components/ScreenHeader";
import { getSession } from "../session";
import {
  DOC_NUMBER_FORMATS,
  DOC_NUMBER_LENGTHS,
  deleteVerificationDocument,
  docNumberErrorMessage,
  fetchVerificationDocuments,
  formatPickedFileSize,
  isVehicleRegistrationRequired,
  saveVerificationDocument,
  validateDocNumber,
  type PickedDocFile,
  type RequiredDocKey,
  type VehicleType,
  type VerificationDocument,
} from "../lib/riderVerificationDocuments";
import { fetchRiderProfile } from "../lib/riderVerification";
import { peekRiderVerification } from "../lib/riderVerificationCache";
import VerificationNavBar from "../components/VerificationNavBar";
import { goBackOr, resetTo, useHardwareBack } from "../lib/navigation";
import { areTabsMounted } from "../lib/tabsPresence";
import { prepareImageForUpload } from "../lib/preparePhoto";
import { markPickDone, markPickStarted, recoverInterruptedPick } from "../lib/pickRecovery";
import { DOCUMENTS_PICKER, INTERRUPTED_PICK_MESSAGE } from "../lib/photoRules";

// Returned by saveOne when a document was attempted but did not save
// (validation or upload failure), so handleSaveAll can report honestly
// instead of showing "Saved" over per-document alerts that Android replaces.
const SAVE_FAILED = Symbol("save-failed");

const DOCUMENT_SECTIONS = [
  { key: "aadhaar_front", label: "Aadhaar Card (Front)", icon: "card-account-details-outline" as const, placeholder: "12-digit Aadhaar number", hasNumber: true },
  { key: "aadhaar_back", label: "Aadhaar Card (Back)", icon: "card-account-details-outline" as const, placeholder: "", hasNumber: false },
  { key: "pan_front", label: "PAN Card (Front)", icon: "card-outline" as const, placeholder: "10-character PAN, e.g. ABCDE1234F", hasNumber: true },
  { key: "pan_back", label: "PAN Card (Back)", icon: "card-outline" as const, placeholder: "", hasNumber: false },
  { key: "driving_license_front", label: "Driving License (Front)", icon: "card-text-outline" as const, placeholder: "Driving license number", hasNumber: true },
  { key: "driving_license_back", label: "Driving License (Back)", icon: "card-text-outline" as const, placeholder: "", hasNumber: false },
  { key: "vehicle_registration", label: "Vehicle Registration (RC)", icon: "file-document-outline" as const, placeholder: "Vehicle registration number", hasNumber: true },
  { key: "vehicle_photo_front", label: "Vehicle Photo (Front)", icon: "motorbike" as const, placeholder: "", hasNumber: false },
  { key: "vehicle_photo_side", label: "Vehicle Photo (Side)", icon: "motorbike" as const, placeholder: "", hasNumber: false },
  { key: "vehicle_photo_rear", label: "Vehicle Photo (Rear)", icon: "motorbike" as const, placeholder: "", hasNumber: false },
] as const;

// 4 MB: documents go to the API as a multipart POST, and Vercel refuses a body over 4.5 MB before the API
// sees it, so a 4.5-5 MB file failed with only "Failed to save document" (R1, near-and-now docs/bug-register-2026-12.md).
const MAX_FILE_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB
const FORMATS_DISCLAIMER = "Accepted formats: JPG, PNG, WEBP, PDF · Max size 4MB";
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

type DocKey = RequiredDocKey;
type DocsState = Record<DocKey, VerificationDocument | null>;

const SECTION_BY_KEY = Object.fromEntries(
  DOCUMENT_SECTIONS.map((s) => [s.key, s])
) as Record<DocKey, (typeof DOCUMENT_SECTIONS)[number]>;

const EMPTY_DOCS = (): DocsState =>
  Object.fromEntries(DOCUMENT_SECTIONS.map((d) => [d.key, null])) as DocsState;

function extFromMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  if (mime === "application/pdf") return "pdf";
  return "jpg";
}

/**
 * Aadhaar and PAN each combine their front/back keys into one card (shared
 * header, one Document Number field from the front side). Driving License
 * does the same. Vehicle Registration is a single-key group, only shown when
 * the selected vehicle type actually requires it (bike/scooty). Vehicle
 * Photos is a 3-key group (front/side/rear), shown unconditionally for every
 * vehicle type — even cycle/e-bike riders, who skip Vehicle Registration,
 * still need it.
 */
type DocGroup = {
  groupKey: string;
  headerLabel: string;
  headerIcon: React.ComponentProps<typeof MaterialCommunityIcons>["name"];
  numberKey: DocKey | null;
  members: readonly DocKey[];
};

const ALL_GROUPS: DocGroup[] = [
  { groupKey: "aadhaar", headerLabel: "Aadhaar Card", headerIcon: "card-account-details-outline", numberKey: "aadhaar_front", members: ["aadhaar_front", "aadhaar_back"] },
  { groupKey: "pan", headerLabel: "PAN Card", headerIcon: "card-outline", numberKey: "pan_front", members: ["pan_front", "pan_back"] },
  { groupKey: "driving_license", headerLabel: "Driving License", headerIcon: "card-text-outline", numberKey: "driving_license_front", members: ["driving_license_front", "driving_license_back"] },
  { groupKey: "vehicle_registration", headerLabel: "Vehicle Registration (RC)", headerIcon: "file-document-outline", numberKey: "vehicle_registration", members: ["vehicle_registration"] },
  { groupKey: "vehicle_photos", headerLabel: "Vehicle Photos", headerIcon: "motorbike", numberKey: null, members: ["vehicle_photo_front", "vehicle_photo_side", "vehicle_photo_rear"] },
];

// Seeds serverDocs/numbers from a documents list — shared by the initial
// (possibly cached) state and the real fetch, so both build the same shape.
function docsToState(docs: VerificationDocument[]): { docs: DocsState; numbers: Record<DocKey, string> } {
  const next = EMPTY_DOCS();
  const nextNumbers = Object.fromEntries(DOCUMENT_SECTIONS.map((d) => [d.key, ""])) as Record<DocKey, string>;
  for (const doc of docs) {
    next[doc.doc_type] = doc;
    nextNumbers[doc.doc_type] = doc.number ?? "";
  }
  return { docs: next, numbers: nextNumbers };
}

export default function DocumentsScreen() {
  const router = useRouter();
  // Seed from the same cache useRiderVerificationGate populates, so a rider
  // who already visited this session (via the verification nav bar) sees
  // real content immediately instead of a blank spinner — the effect below
  // still re-fetches fresh data in the background regardless.
  const cached = peekRiderVerification();
  // A verified rider who opened this from Profile, over the tabs. The
  // onboarding nav bar (Details / Status steps) made no sense there: its
  // Status tab led to a "pending" screen and Details to a read-only form
  // with a Logout button. They get a plain back arrow instead, and go back
  // to Profile after submitting. Decided once, at mount.
  const [overTabs] = useState(() => areTabsMounted() && cached?.verified === true);
  const cachedSeed = cached ? docsToState(cached.documents) : null;
  const [loading, setLoading] = useState(!cached);
  const [token, setToken] = useState<string | null>(null);
  const [vehicleType, setVehicleType] = useState<VehicleType | null>(
    (cached?.profile?.vehicle_type as VehicleType | null) ?? null
  );
  const [serverDocs, setServerDocs] = useState<DocsState>(cachedSeed?.docs ?? EMPTY_DOCS());
  const [numbers, setNumbers] = useState<Record<DocKey, string>>(
    cachedSeed?.numbers ?? (Object.fromEntries(DOCUMENT_SECTIONS.map((d) => [d.key, ""])) as Record<DocKey, string>)
  );
  const [pendingFiles, setPendingFiles] = useState<Partial<Record<DocKey, PickedDocFile>>>({});
  const [savingKey, setSavingKey] = useState<DocKey | null>(null);
  const [saving, setSaving] = useState(false);
  // Distinct from `doc.status === "rejected"` (an admin review outcome) —
  // this tracks a failed *save* attempt during handleSaveAll's batch, so a
  // card that failed to upload keeps a visible marker after its one-shot
  // Alert is dismissed, instead of looking identical to an untouched card.
  const [failedKeys, setFailedKeys] = useState<Set<DocKey>>(new Set());
  const suspendedRef = useRef(false);
  // Tracks whether the profile/documents fetch has ever succeeded — lets the
  // useFocusEffect below self-heal a failed first fetch (e.g. cold-start
  // network blip) the moment this screen regains focus, mirroring
  // signup.tsx's profileFetchedRef fix for the identical symptom.
  const docsFetchedRef = useRef(false);
  // The first load failed: an error with Try again instead of empty cards
  // that read as "nothing uploaded".
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // Numbers the rider typed: a (re)load never overwrites them.
  const typedKeysRef = useRef<Set<DocKey>>(new Set());

  const loadDocuments = async () => {
    const session = await getSession();
    if (!session?.token) {
      resetTo("/phone");
      return;
    }
    setToken(session.token);
    try {
      const [profile, docs] = await Promise.all([
        fetchRiderProfile(session.token),
        fetchVerificationDocuments(session.token),
      ]);
      docsFetchedRef.current = true;
      setLoadFailed(false);
      setVehicleType((profile?.vehicle_type as VehicleType | null) ?? null);
      const { docs: next, numbers: nextNumbers } = docsToState(docs);
      setServerDocs(next);
      setNumbers((prev) => {
        const merged = { ...nextNumbers };
        for (const k of typedKeysRef.current) merged[k] = prev[k];
        return merged;
      });
    } catch {
      // Self-heals via the useFocusEffect below or Try again.
      if (!docsFetchedRef.current) setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDocuments();
  }, []);

  // Self-heals a failed (or not-yet-attempted) first fetch the moment this
  // screen regains focus — e.g. the rider switching to another
  // VerificationNavBar tab and back, mirroring signup.tsx's identical fix.
  useFocusEffect(
    useCallback(() => {
      if (!docsFetchedRef.current) {
        void loadDocuments();
      }
    }, [])
  );

  const groups = ALL_GROUPS.filter(
    (g) => g.groupKey !== "vehicle_registration" || isVehicleRegistrationRequired(vehicleType)
  );

  // Shrinks the photo to 1600 px first and checks the 4 MB limit on the file
  // that will really be sent: the check used to run on the camera original,
  // so a normal 5-8 MB photo was refused.
  const applyPickedImage = async (key: DocKey, asset: ImagePicker.ImagePickerAsset) => {
    const prepared = await prepareImageForUpload(asset, {
      allowedTypes: ALLOWED_IMAGE_TYPES,
      maxBytes: MAX_FILE_SIZE_BYTES,
      formatsHint: FORMATS_DISCLAIMER,
    });
    if (!prepared.ok) {
      Alert.alert(prepared.error.startsWith("File too large") ? "File too large" : "Unsupported file", FORMATS_DISCLAIMER);
      return;
    }
    const { uri, type, size } = prepared;
    // A re-encoded photo is a JPEG: keep the name's extension true to it.
    const baseName = asset.fileName ? asset.fileName.replace(/\.[^./]+$/, "") : key;
    setPendingFiles((prev) => ({
      ...prev,
      [key]: {
        uri,
        name: type === asset.mimeType && asset.fileName ? asset.fileName : `${baseName}.${extFromMime(type)}`,
        type,
        size,
      },
    }));
    setFailedKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const pickImage = async (key: DocKey) => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (permission.status !== "granted") {
      Alert.alert("Permission needed", "Allow photo library access to upload documents.");
      return;
    }
    await markPickStarted(DOCUMENTS_PICKER, key);
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsEditing: false,
        quality: 0.9,
      });
    } finally {
      await markPickDone();
    }
    if (result.canceled || !result.assets?.[0]) return;
    await applyPickedImage(key, result.assets[0]);
  };

  const takePhoto = async (key: DocKey) => {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (permission.status !== "granted") {
      Alert.alert("Permission needed", "Allow camera access to take a photo.");
      return;
    }
    await markPickStarted(DOCUMENTS_PICKER, key);
    let result: ImagePicker.ImagePickerResult;
    try {
      result = await ImagePicker.launchCameraAsync({
        mediaTypes: ["images"],
        allowsEditing: false,
        quality: 0.9,
      });
    } finally {
      await markPickDone();
    }
    if (result.canceled || !result.assets?.[0]) return;
    await applyPickedImage(key, result.assets[0]);
  };

  const pickPdf = async (key: DocKey) => {
    // No recovery for a PDF, but the marker still explains a lost pick.
    await markPickStarted(DOCUMENTS_PICKER, key);
    let result: DocumentPicker.DocumentPickerResult;
    try {
      result = await DocumentPicker.getDocumentAsync({
        type: "application/pdf",
        copyToCacheDirectory: true,
      });
    } finally {
      await markPickDone();
    }
    if (result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    if (asset.size && asset.size > MAX_FILE_SIZE_BYTES) {
      Alert.alert("File too large", FORMATS_DISCLAIMER);
      return;
    }
    setPendingFiles((prev) => ({
      ...prev,
      [key]: { uri: asset.uri, name: asset.name || "document.pdf", type: "application/pdf", size: asset.size },
    }));
    setFailedKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  // Once on mount: stage a photo whose pick was cut off by Android closing
  // the app (lib/pickRecovery.ts), or say it is gone.
  const applyPickedImageRef = useRef(applyPickedImage);
  applyPickedImageRef.current = applyPickedImage;
  useEffect(() => {
    let alive = true;
    void recoverInterruptedPick(DOCUMENTS_PICKER).then((r) => {
      if (!alive || !r) return;
      if (!(r.key in SECTION_BY_KEY)) return;
      if (r.asset) void applyPickedImageRef.current(r.key as DocKey, r.asset);
      else Alert.alert("Photo not added", INTERRUPTED_PICK_MESSAGE);
    });
    return () => {
      alive = false;
    };
  }, []);

  // One picker at a time. The three options below close the sheet and open a
  // system picker; a second tap before the sheet had closed started another,
  // which the picker modules reject — and that rejection was unhandled.
  const pickingRef = useRef(false);
  const runPicker = async (pick: (key: DocKey) => Promise<void>, key: DocKey) => {
    if (pickingRef.current) return;
    pickingRef.current = true;
    try {
      await pick(key);
    } catch {
      Alert.alert("Couldn't open the picker", "Please try again.");
    } finally {
      pickingRef.current = false;
    }
  };

  // Every document, including the 3 vehicle photos, offers a choice between
  // an image and a PDF via pickerSheetKey below.
  const [pickerSheetKey, setPickerSheetKey] = useState<DocKey | null>(null);
  const handleUploadPress = (key: DocKey) => {
    setPickerSheetKey(key);
  };

  const refreshDocAfterUnsureSave = async (authToken: string, key: DocKey, uploadedBefore: string | null) => {
    try {
      const docs = await fetchVerificationDocuments(authToken);
      const fresh = docs.find((d) => d.doc_type === key);
      if (!fresh?.url || (fresh.uploaded_at ?? null) === uploadedBefore) return;
      setServerDocs((prev) => ({ ...prev, [key]: fresh }));
      setPendingFiles((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setFailedKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    } catch {
      // Still no answer: the card stays marked failed and the rider can retry.
    }
  };

  const saveOne = async (key: DocKey): Promise<VerificationDocument | null | typeof SAVE_FAILED> => {
    // The screen can be seeded from cache with `loading` false before the
    // async getSession() in loadDocuments has populated `token` — read it
    // here rather than silently no-op'ing every save in that window.
    const authToken = token ?? (await getSession())?.token ?? null;
    if (!authToken) return SAVE_FAILED;
    if (authToken !== token) setToken(authToken);
    // `autoCapitalize="characters"` on the input is only a keyboard hint —
    // paste/autofill can still land lowercase characters in state — so the
    // value that gets format-validated and the value that gets persisted
    // must be the same normalized (uppercased) string, not two different
    // ones computed separately.
    const number = numbers[key]?.trim().toUpperCase();
    const file = pendingFiles[key];
    const current = serverDocs[key];
    if (!file && (number ?? "") === (current?.number ?? "")) return current; // nothing changed

    if (number && !validateDocNumber(key, number)) {
      setFailedKeys((prev) => new Set(prev).add(key));
      Alert.alert("Invalid number", docNumberErrorMessage(key));
      return SAVE_FAILED;
    }

    setSavingKey(key);
    try {
      const res = await saveVerificationDocument(authToken, key, {
        number: number || undefined,
        file,
      });
      if (!res.ok) {
        setFailedKeys((prev) => new Set(prev).add(key));
        Alert.alert(res.unsure ? "No answer yet" : "Upload failed", res.error);
        // No answer: the upload may have landed. Re-read this one document
        // (not the whole screen, which would reset typed numbers) and show
        // it as uploaded if the server has a newer copy.
        if (res.unsure) void refreshDocAfterUnsureSave(authToken, key, current?.uploaded_at ?? null);
        return SAVE_FAILED;
      }
      setFailedKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      // Only trust URLs the server returned (or already had). A local
      // picker URI would make the card look uploaded ("Delete uploaded
      // file", counts toward submission) when nothing is on the server.
      const mergedDoc = { ...res.document, url: res.document.url ?? current?.url ?? null };
      setServerDocs((prev) => ({ ...prev, [key]: mergedDoc }));
      typedKeysRef.current.delete(key);
      setPendingFiles((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (res.riderSuspended) suspendedRef.current = true;
      return mergedDoc;
    } catch (e) {
      setFailedKeys((prev) => new Set(prev).add(key));
      throw e;
    } finally {
      setSavingKey(null);
    }
  };

  const deleteOne = (key: DocKey) => {
    const doc = serverDocs[key];
    if (!doc?.url) return;
    Alert.alert(
      "Delete document",
      doc.status === "approved"
        ? "This document is already approved — deleting it means your account will be sent back for re-verification. Continue?"
        : "This removes the uploaded file. You can upload a new one anytime.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            if (!token) return;
            setSavingKey(key);
            try {
              const res = await deleteVerificationDocument(token, key);
              if (!res.ok) {
                Alert.alert("Delete failed", res.error);
                return;
              }
              setServerDocs((prev) => ({ ...prev, [key]: null }));
              typedKeysRef.current.delete(key);
              setNumbers((prev) => ({ ...prev, [key]: "" }));
              setPendingFiles((prev) => {
                const next = { ...prev };
                delete next[key];
                return next;
              });
              if (res.riderSuspended) {
                Alert.alert(
                  "Sent back for re-verification",
                  "Editing an approved document means your account needs to be re-verified before you can go online again.",
                  // resetTo: Status becomes the root. Over the tabs a replace
                  // left them (and Home's GPS) mounted under a rider who can
                  // no longer go online.
                  [{ text: "OK", onPress: () => resetTo("/pending-verification") }]
                );
              }
            } finally {
              setSavingKey(null);
            }
          },
        },
      ]
    );
  };

  // Synchronous double-tap guard: `saving` only disables the button after a
  // re-render, so two quick taps ran the whole upload batch twice.
  const savingAllRef = useRef(false);
  const handleSaveAll = async () => {
    if (savingAllRef.current) return;
    if (!vehicleType) {
      // null both when the account truly lacks one and when the profile
      // fetch failed — don't blame the account for a network error.
      if (!docsFetchedRef.current) {
        // There is no pull-to-refresh here: point at what does exist.
        Alert.alert("Couldn't load your profile", "Check your connection, tap Try again at the top, then submit again.");
      } else {
        Alert.alert(
          "Vehicle type missing",
          "Your account is missing a vehicle type. Please contact support to resolve this before submitting."
        );
      }
      return;
    }
    savingAllRef.current = true;
    setSaving(true);
    suspendedRef.current = false;
    try {
      const keysToSave = groups.flatMap((g) => g.members);
      const results: Partial<Record<DocKey, VerificationDocument | null>> = {};
      const failed: DocKey[] = [];
      for (const key of keysToSave) {
        const r = await saveOne(key);
        if (r === SAVE_FAILED) failed.push(key);
        else results[key] = r;
      }
      if (suspendedRef.current) {
        Alert.alert(
          "Sent back for re-verification",
          "Editing an approved document means your account needs to be re-verified.",
          [{ text: "OK", onPress: () => resetTo("/pending-verification") }]
        );
        return;
      }
      if (failed.length > 0) {
        const labels = failed
          .map((k) => DOCUMENT_SECTIONS.find((d) => d.key === k)?.label ?? k)
          .join(", ");
        Alert.alert(
          "Some documents weren't saved",
          `${labels}: check the number or file and try again.`
        );
        return;
      }
      const anySubmitted = keysToSave.every((k) => !!results[k]?.url);
      Alert.alert(
        "Saved",
        anySubmitted
          ? "Your documents have been submitted. Our team will verify them before you can go online."
          : "Upload the remaining documents to complete verification.",
        anySubmitted
          ? [{ text: "OK", onPress: () => (overTabs ? goBackOr("/(tabs)/profile") : router.replace("/billing-info")) }]
          : undefined
      );
    } catch {
      Alert.alert("Error", "Failed to save one or more documents. Please try again.");
    } finally {
      savingAllRef.current = false;
      setSaving(false);
    }
  };

  // Picked files and typed numbers live only in this screen until Submit.
  // Leaving (back, or a nav-bar tab) dropped every photo with no word, and
  // the rider had to shoot them all again.
  const hasUnsavedWork =
    Object.keys(pendingFiles).length > 0 ||
    DOCUMENT_SECTIONS.some(
      (d) => (numbers[d.key] ?? "").trim().toUpperCase() !== (serverDocs[d.key]?.number ?? "")
    );
  const confirmLeave = (go: () => void) => {
    if (!hasUnsavedWork) {
      go();
      return;
    }
    Alert.alert("Discard unsaved documents?", "The files you picked and the numbers you typed haven't been submitted yet.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: go },
    ]);
  };
  // Over the tabs back pops to Profile. In onboarding, Status is the hub:
  // back goes there instead of closing the app.
  const leave = () => goBackOr(overTabs ? "/(tabs)/profile" : "/pending-verification");
  // Ignored while submitting: the batch would carry on with nobody watching
  // its result (a suspension or a failed file would go unseen).
  useHardwareBack(() => {
    if (!savingAllRef.current) confirmLeave(leave);
    return true;
  });

  type StatusBadge = { icon: React.ComponentProps<typeof MaterialCommunityIcons>["name"]; text: string; color: string };

  const computeGroupStatus = (group: DocGroup): StatusBadge | null => {
    const rejectedAny = group.members.some(
      (k) => !pendingFiles[k] && serverDocs[k]?.status === "rejected"
    );
    if (rejectedAny) return { icon: "close-circle", text: "Needs re-upload", color: Colors.dangerText };

    const pendingFileAny = group.members.some((k) => !!pendingFiles[k]);
    if (pendingFileAny) return { icon: "content-save-outline", text: "Ready to save", color: Colors.accentInk };

    // A member with no file uploaded at all yet is still on the rider's side,
    // not the admin's — check this before "Verified"/"Pending review" below.
    const missingAny = group.members.some((k) => !serverDocs[k]?.url);
    if (missingAny) return null;

    const allApproved = group.members.every((k) => serverDocs[k]?.status === "approved");
    if (allApproved) return { icon: "check-circle", text: "Verified", color: Colors.successText };

    return { icon: "clock-outline", text: "Pending review", color: Colors.warningText };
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
      await loadDocuments();
    } finally {
      setRetrying(false);
    }
  };
  // No documents known at all (no cache, first load failed): the cards would
  // only show "Upload ..." as if nothing were on file.
  const nothingKnown = loadFailed && !cached;

  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      {/* No swipe-back with unsaved work or mid-submit; the arrow and
          Android back ask first instead. */}
      <Stack.Screen options={{ animation: "fade", gestureEnabled: !hasUnsavedWork && !saving }} />

      {/* Padding on both platforms: with edge-to-edge Android no longer
          resizes the window, so document number fields stayed under the keys. */}
      {/* Opened from Profile: the same stack header as Notifications and
          Preferences, fixed above the scroll. */}
      {overTabs ? (
        <ScreenHeader
          title="Documents"
          onBack={() => {
            if (!savingAllRef.current) confirmLeave(leave);
          }}
        />
      ) : null}
      <KeyboardAvoidingView style={styles.flex} behavior="padding">
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        // The first tap on Submit used to only close the keyboard.
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {overTabs ? null : <VerificationNavBar active="documents" onBeforeNavigate={confirmLeave} />}

        {loadFailed && (
          <View style={styles.loadErrorCard} accessibilityRole="alert">
            <MaterialCommunityIcons name="wifi-alert" size={20} color={Colors.warningText} />
            <View style={styles.loadErrorCopy}>
              <Text style={styles.loadErrorTitle}>
                {nothingKnown ? "Couldn't load your documents" : "Couldn't refresh your documents"}
              </Text>
              <Text style={styles.loadErrorText}>Check your connection and try again.</Text>
            </View>
            <TouchableOpacity style={styles.loadErrorButton} onPress={retryLoad} disabled={retrying} activeOpacity={0.85}>
              {retrying ? (
                <ActivityIndicator color={Colors.accent} size="small" />
              ) : (
                <Text style={styles.loadErrorButtonText}>Try again</Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {!nothingKnown && (
        <>
        <View style={styles.notice}>
          <MaterialCommunityIcons name="shield-lock-outline" size={22} color={Colors.accent} />
          <Text style={styles.noticeText}>
            After you submit, your account stays locked until an admin approves these documents.
          </Text>
        </View>

        {groups.map((group) => {
          const status = computeGroupStatus(group);
          const numberSection = group.numberKey ? SECTION_BY_KEY[group.numberKey] : null;

          return (
            <View key={group.groupKey} style={styles.card}>
              <View style={styles.sectionHeading}>
                <View style={styles.iconBadge}>
                  <MaterialCommunityIcons name={group.headerIcon} size={18} color={Colors.accent} />
                </View>
                <View style={styles.sectionCopy}>
                  <Text style={styles.sectionTitle}>{group.headerLabel}</Text>
                  {/* The badge already shows the status; the line only says
                      why an untouched card matters (was the same words twice). */}
                  {!status && <Text style={styles.sectionDescription}>Required for verification</Text>}
                </View>
                {status && (
                  <View style={[styles.statusBadge, { backgroundColor: status.color + "15" }]}>
                    <MaterialCommunityIcons name={status.icon} size={14} color={status.color} />
                    <Text style={[styles.statusBadgeText, { color: status.color }]}>{status.text}</Text>
                  </View>
                )}
              </View>

              {numberSection && (
                <>
                  <Text style={styles.inputLabel}>
                    {group.groupKey === "vehicle_registration" ? "Vehicle Registration Number" : "Document Number"}
                  </Text>
                  <TextInput
                    style={styles.input}
                    value={numbers[numberSection.key]}
                    onChangeText={(text) => {
                      typedKeysRef.current.add(numberSection.key);
                      setNumbers((prev) => ({ ...prev, [numberSection.key]: text }));
                    }}
                    placeholder={numberSection.placeholder}
                    placeholderTextColor={Colors.textMuted}
                    autoCapitalize="characters"
                  />
                  {group.groupKey === "vehicle_registration" && (
                    <Text style={styles.formatHintText}>This also sets the Vehicle Number shown on your profile.</Text>
                  )}
                  {(() => {
                    const format = DOC_NUMBER_FORMATS[numberSection.key];
                    if (!format) return null;
                    const expectedLength = DOC_NUMBER_LENGTHS[numberSection.key];
                    const currentLength = numbers[numberSection.key]?.length ?? 0;
                    const mismatch = !!expectedLength && currentLength > 0 && currentLength !== expectedLength;
                    return (
                      <Text style={mismatch ? styles.lengthWarning : styles.formatHintText}>
                        {mismatch
                          ? `${currentLength > expectedLength! ? "Too long" : "Too short"} — expected ${format.description} (currently ${currentLength} characters).`
                          : `Format: ${format.description}. Example: ${format.example}`}
                      </Text>
                    );
                  })()}
                </>
              )}

              {group.members.map((memberKey, idx) => {
                const memberSection = SECTION_BY_KEY[memberKey];
                const doc = serverDocs[memberKey];
                const pendingFile = pendingFiles[memberKey];
                const isSavingThis = savingKey === memberKey;
                const previewUri = pendingFile?.uri ?? doc?.url ?? null;
                const isMultiMember = group.members.length > 1;
                const isPdf = pendingFile
                  ? pendingFile.type === "application/pdf"
                  : !!doc?.url?.toLowerCase().includes(".pdf");

                return (
                  <View key={memberKey} style={idx > 0 ? styles.memberBlockSpaced : undefined}>
                    {isMultiMember ? (
                      <Text style={[styles.memberHeader, idx === 0 && styles.memberHeaderFirst]}>
                        {memberSection.label}
                      </Text>
                    ) : (
                      <Text style={[styles.inputLabel, { marginTop: numberSection ? Spacing.md : 0 }]}>
                        Document File
                      </Text>
                    )}

                    {!pendingFile && doc?.status === "rejected" && doc?.rejection_reason ? (
                      <View style={styles.rejectionBanner}>
                        <MaterialCommunityIcons name="alert-circle" size={14} color={Colors.danger} />
                        <Text style={styles.rejectionText}>{doc.rejection_reason}</Text>
                      </View>
                    ) : null}

                    {failedKeys.has(memberKey) && (
                      <View style={styles.rejectionBanner}>
                        <MaterialCommunityIcons name="alert-circle" size={14} color={Colors.danger} />
                        <Text style={styles.rejectionText}>Failed to save — tap below to retry</Text>
                      </View>
                    )}

                    <TouchableOpacity
                      style={[
                        styles.uploadArea,
                        (pendingFile || doc?.url) && styles.uploadAreaFilled,
                        failedKeys.has(memberKey) && styles.uploadAreaFailed,
                      ]}
                      activeOpacity={0.8}
                      onPress={() => handleUploadPress(memberKey)}
                      disabled={isSavingThis}
                    >
                      {isSavingThis ? (
                        <ActivityIndicator color={Colors.accent} />
                      ) : previewUri ? (
                        isPdf ? (
                          <View style={styles.pdfChip}>
                            <MaterialCommunityIcons name="file-document" size={28} color={Colors.accent} />
                            <Text style={styles.pdfChipText} numberOfLines={1}>
                              {pendingFile?.name || "Document.pdf"}
                            </Text>
                          </View>
                        ) : (
                          <>
                            <Image source={{ uri: previewUri }} style={styles.preview} />
                            <View style={styles.changeOverlay}>
                              <MaterialCommunityIcons name="camera" size={16} color={Colors.accentText} />
                              <Text style={styles.changeText}>Change</Text>
                            </View>
                          </>
                        )
                      ) : (
                        <>
                          <View style={styles.uploadIcon}>
                            <MaterialCommunityIcons name="image-plus" size={24} color={Colors.accent} />
                          </View>
                          <Text style={styles.uploadTitle}>Upload {memberSection.label}</Text>
                          <Text style={styles.uploadHint}>{FORMATS_DISCLAIMER}</Text>
                        </>
                      )}
                    </TouchableOpacity>
                    {(pendingFile || doc?.url) && (
                      <View style={styles.fileMetaRow}>
                        <Text style={styles.formatsHint}>{FORMATS_DISCLAIMER}</Text>
                        {(() => {
                          const sizeLabel = pendingFile?.size
                            ? formatPickedFileSize(pendingFile.size)
                            : doc?.file_size ?? null;
                          return sizeLabel ? (
                            <Text style={styles.fileSizeText} numberOfLines={1}>
                              {sizeLabel}
                            </Text>
                          ) : null;
                        })()}
                      </View>
                    )}
                    {doc?.url && (
                      <TouchableOpacity
                        style={styles.deleteBtn}
                        activeOpacity={0.7}
                        onPress={() => deleteOne(memberKey)}
                        disabled={isSavingThis}
                      >
                        <MaterialCommunityIcons name="trash-can-outline" size={14} color={Colors.danger} />
                        <Text style={styles.deleteBtnText}>Delete uploaded file</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })}
            </View>
          );
        })}

        <TouchableOpacity
          style={[styles.submitButton, saving && styles.disabled]}
          onPress={handleSaveAll}
          disabled={saving}
          activeOpacity={0.85}
        >
          {saving ? (
            <ActivityIndicator color={Colors.accentText} />
          ) : (
            <>
              <MaterialCommunityIcons name="cloud-upload-outline" size={21} color={Colors.accentText} />
              <Text style={styles.submitText}>Submit Documents</Text>
            </>
          )}
        </TouchableOpacity>
        </>
        )}
      </ScrollView>
      </KeyboardAvoidingView>

      <Modal
        visible={pickerSheetKey !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setPickerSheetKey(null)}
      >
        <TouchableOpacity
          style={styles.pickerOverlay}
          activeOpacity={1}
          onPress={() => setPickerSheetKey(null)}
        >
          <TouchableOpacity style={styles.pickerCard} activeOpacity={1} onPress={() => {}}>
            <Text style={styles.pickerTitle}>Upload document</Text>
            <TouchableOpacity
              style={styles.pickerOption}
              activeOpacity={0.7}
              onPress={() => {
                const key = pickerSheetKey;
                setPickerSheetKey(null);
                if (key) void runPicker(takePhoto, key);
              }}
            >
              <MaterialCommunityIcons name="camera-outline" size={20} color={Colors.accent} />
              <Text style={styles.pickerOptionText}>Take Photo</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.pickerOption}
              activeOpacity={0.7}
              onPress={() => {
                const key = pickerSheetKey;
                setPickerSheetKey(null);
                if (key) void runPicker(pickImage, key);
              }}
            >
              <MaterialCommunityIcons name="image-outline" size={20} color={Colors.accent} />
              <Text style={styles.pickerOptionText}>Choose Image</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.pickerOption}
              activeOpacity={0.7}
              onPress={() => {
                const key = pickerSheetKey;
                setPickerSheetKey(null);
                if (key) void runPicker(pickPdf, key);
              }}
            >
              <MaterialCommunityIcons name="file-pdf-box" size={20} color={Colors.accent} />
              <Text style={styles.pickerOptionText}>Upload PDF</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.pickerCancelBtn}
              activeOpacity={0.7}
              onPress={() => setPickerSheetKey(null)}
            >
              <Text style={styles.pickerCancelText}>Cancel</Text>
            </TouchableOpacity>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  flex: { flex: 1 },
  centered: { flex: 1, alignItems: "center", justifyContent: "center" },
  loadErrorCard: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: Spacing.sm,
    backgroundColor: Colors.warningLight,
    borderWidth: 1,
    borderColor: Colors.warningBorder,
    borderRadius: BorderRadius.lg,
    padding: Spacing.md,
  },
  loadErrorCopy: { flex: 1, minWidth: 160 },
  loadErrorTitle: { color: Colors.text, fontSize: 14, fontWeight: "700" },
  loadErrorText: { color: Colors.textSecondary, fontSize: 12, marginTop: 2 },
  loadErrorButton: {
    minHeight: 40,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
    borderWidth: 1.5,
    borderColor: Colors.accent,
    backgroundColor: Colors.card,
    alignItems: "center",
    justifyContent: "center",
  },
  loadErrorButtonText: { color: Colors.accentInk, fontSize: 14, fontWeight: "700" },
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
  sectionHeading: { flexDirection: "row", alignItems: "center", marginBottom: Spacing.md, gap: Spacing.sm },
  iconBadge: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.accentLight,
  },
  sectionCopy: { flex: 1 },
  sectionTitle: { color: Colors.text, fontSize: 15, fontWeight: "700" },
  sectionDescription: { color: Colors.textMuted, fontSize: 12, marginTop: 2 },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: BorderRadius.round,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  statusBadgeText: { fontSize: 11, fontWeight: "700" },
  inputLabel: {
    color: Colors.textSecondary,
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  input: {
    height: 48,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.surface,
    paddingHorizontal: Spacing.md,
    color: Colors.text,
    fontSize: 15,
    marginBottom: 4,
  },
  formatHintText: { color: Colors.textMuted, fontSize: 11, fontWeight: "500", marginBottom: Spacing.sm },
  lengthWarning: { color: Colors.dangerText, fontSize: 11, fontWeight: "600", marginBottom: Spacing.sm },
  memberHeader: { color: Colors.text, fontSize: 12, fontWeight: "700", marginBottom: 6 },
  memberHeaderFirst: { marginTop: Spacing.sm },
  memberBlockSpaced: {
    marginTop: Spacing.md,
    paddingTop: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.borderLight,
  },
  rejectionBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    backgroundColor: Colors.dangerLight,
    borderWidth: 1,
    borderColor: Colors.dangerBorder,
    borderRadius: BorderRadius.sm,
    padding: Spacing.sm,
    marginBottom: Spacing.sm,
  },
  rejectionText: { color: Colors.dangerText, fontSize: 12, fontWeight: "600", flex: 1, lineHeight: 16 },
  uploadArea: {
    height: 130,
    borderWidth: 1.5,
    borderStyle: "dashed",
    borderColor: Colors.borderLight,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.surface,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  uploadAreaFilled: { borderStyle: "solid", borderColor: Colors.accentBorder },
  uploadAreaFailed: { borderStyle: "solid", borderColor: Colors.dangerBorder },
  uploadIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.accentLight,
    marginBottom: Spacing.sm,
  },
  uploadTitle: { color: Colors.text, fontSize: 13, fontWeight: "700" },
  uploadHint: { color: Colors.textMuted, fontSize: 11, marginTop: 4, textAlign: "center" },
  preview: { width: "100%", height: "100%", resizeMode: "cover" },
  changeOverlay: {
    position: "absolute",
    bottom: 8,
    right: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: "rgba(0,0,0,0.68)",
    borderRadius: BorderRadius.round,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  changeText: { color: Colors.accentText, fontSize: 11, fontWeight: "600" },
  pdfChip: { alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: Spacing.lg },
  pdfChipText: { color: Colors.text, fontSize: 13, fontWeight: "600" },
  fileMetaRow: { flexDirection: "row", justifyContent: "space-between", marginTop: 6 },
  formatsHint: { flex: 1, color: Colors.textMuted, fontSize: 10 },
  fileSizeText: { flexShrink: 0, marginLeft: Spacing.sm, color: Colors.textMuted, fontSize: 10, fontWeight: "600" },
  deleteBtn: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: Spacing.sm, alignSelf: "flex-start" },
  deleteBtnText: { color: Colors.dangerText, fontSize: 12, fontWeight: "600" },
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

  pickerOverlay: { flex: 1, backgroundColor: Colors.overlay, justifyContent: "flex-end" },
  pickerCard: {
    backgroundColor: Colors.card,
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.xl,
  },
  pickerTitle: { fontSize: 16, fontWeight: "800", color: Colors.text, paddingBottom: Spacing.md, marginBottom: Spacing.sm, borderBottomWidth: 1, borderBottomColor: Colors.border },
  pickerOption: { flexDirection: "row", alignItems: "center", gap: Spacing.md, paddingVertical: Spacing.md },
  pickerOptionText: { fontSize: 15, fontWeight: "600", color: Colors.text },
  pickerCancelBtn: { marginTop: Spacing.sm, paddingVertical: Spacing.md, alignItems: "center" },
  pickerCancelText: { fontSize: 15, fontWeight: "600", color: Colors.textMuted },
});
