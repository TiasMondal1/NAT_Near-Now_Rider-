/**
 * "Report a problem": what went wrong (optional), then sends this phone's
 * recent app activity to the Near & Now team (lib/problemReport.ts). Used on
 * Profile and in the developer tools. Sent only when the rider taps Send.
 */
import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { BorderRadius, Colors, Spacing } from "../constants/theme";
import { sendProblemReport } from "../lib/problemReport";

type Props = { visible: boolean; onClose: () => void };

export default function ProblemReportSheet({ visible, onClose }: Props) {
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) {
      setNote("");
      setError(null);
    }
  }, [visible]);

  // Back and the Cancel button wait while a report is being sent.
  const close = useCallback(() => {
    if (!sending) onClose();
  }, [sending, onClose]);

  const send = useCallback(async () => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await sendProblemReport(note);
      if (res.kind === "sent") {
        onClose();
        Alert.alert("Report sent", `Report #${res.ref} sent. Quote this number if you call support.`);
      } else if (res.kind === "share") {
        // No crash reporting in this build: the rider sends it themselves.
        onClose();
        await Share.share({ message: res.text }).catch(() => {});
      } else if (res.kind === "too-soon") {
        setError(`A report was just sent. You can send another in ${Math.ceil(res.waitMs / 60000)} min.`);
      } else {
        setError(res.error);
      }
    } finally {
      setSending(false);
    }
  }, [note, onClose, sending]);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close} statusBarTranslucent>
      {/* Padding on Android too: edge-to-edge no longer resizes for the keyboard. */}
      <KeyboardAvoidingView style={styles.overlay} behavior="padding">
        <View style={styles.card}>
          {/* Scrolls on a small phone with the keyboard up, so Send stays reachable. */}
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" bounces={false}>
            <Text style={styles.title}>Report a problem</Text>
            {error ? (
              <View style={styles.errorBox}>
                <MaterialCommunityIcons name="alert-circle-outline" size={16} color={Colors.danger} />
                <Text style={styles.errorText}>{error}</Text>
              </View>
            ) : null}
            <Text style={styles.label}>What went wrong? (optional)</Text>
            <TextInput
              style={styles.input}
              value={note}
              onChangeText={setNote}
              placeholder="e.g. the order request did not ring"
              placeholderTextColor={Colors.textMuted}
              multiline
              editable={!sending}
              maxLength={500}
              accessibilityLabel="What went wrong"
            />
            <Text style={styles.hint}>
              Sends this phone&apos;s recent app activity (connection, order alerts, location sharing, errors) to the
              Near &amp; Now team. No passwords, OTPs, pickup codes, phone numbers or customer details are included.
            </Text>
            <TouchableOpacity
              style={[styles.sendBtn, sending && styles.disabled]}
              onPress={send}
              disabled={sending}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityState={{ busy: sending }}
            >
              {sending ? (
                <ActivityIndicator size="small" color={Colors.accentText} />
              ) : (
                <MaterialCommunityIcons name="bug-outline" size={18} color={Colors.accentText} />
              )}
              <Text style={styles.sendText}>{sending ? "Sending…" : "Send report"}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.cancelBtn, sending && styles.disabled]}
              onPress={close}
              disabled={sending}
              activeOpacity={0.7}
              accessibilityRole="button"
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: Colors.overlay,
    alignItems: "center",
    justifyContent: "center",
    padding: Spacing.lg,
  },
  card: {
    width: "100%",
    maxWidth: 400,
    maxHeight: "90%",
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
  },
  content: { padding: Spacing.lg, gap: Spacing.sm },
  title: { color: Colors.text, fontSize: 17, fontWeight: "700" },
  label: { color: Colors.textSecondary, fontSize: 13, fontWeight: "600" },
  input: {
    minHeight: 80,
    maxHeight: 120,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    color: Colors.text,
    backgroundColor: Colors.card,
    fontSize: 15,
    textAlignVertical: "top",
  },
  hint: { color: Colors.textMuted, fontSize: 12, lineHeight: 17 },
  errorBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: Spacing.xs,
    padding: Spacing.sm,
    borderRadius: BorderRadius.sm,
    backgroundColor: Colors.dangerLight,
  },
  errorText: { flex: 1, color: Colors.dangerText, fontSize: 13, lineHeight: 18 },
  sendBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: Spacing.sm,
    height: 46,
    marginTop: Spacing.xs,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accent,
  },
  sendText: { color: Colors.accentText, fontSize: 15, fontWeight: "700" },
  cancelBtn: {
    height: 44,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: { color: Colors.text, fontSize: 14, fontWeight: "600" },
  disabled: { opacity: 0.6 },
});
