import { useEffect, useRef, useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  type StyleProp,
  type TextStyle,
} from "react-native";
import * as Haptics from "expo-haptics";
import { BorderRadius, Colors, Spacing } from "../constants/theme";
import { VERSION_LABEL } from "../lib/appVersion";
import {
  DEV_TOOLS_AVAILABLE,
  isDevToolsEnabled,
  loadPasswordLock,
  passwordLockRemainingMs,
  setDevToolsEnabled,
  tryDevToolsPassword,
} from "../lib/devTools";
import { registerUnlockTap, type UnlockTaps } from "../lib/devToolsRules";

/**
 * The installed version and build number, e.g. "Near & Now v1.0.0 (build 8)".
 *
 * Every build, production included: tapping it seven times in a row asks for
 * the developer tools password, and the right one unlocks the tools on this
 * phone (lib/devTools.ts), which start hidden. Five wrong passwords in a row
 * lock the prompt for a minute, also across restarts.
 */
export default function BuildVersionLabel({ style }: { style?: StyleProp<TextStyle> }) {
  const taps = useRef<UnlockTaps>({ count: 0, lastAt: 0 });
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [lockedMs, setLockedMs] = useState(0);
  const label = <Text style={[styles.text, style]}>Near &amp; Now {VERSION_LABEL}</Text>;

  // While the prompt is open: pick up a lock saved before a restart (it may
  // finish loading after the prompt opened) and count a lock down.
  useEffect(() => {
    if (!asking) return;
    let open = true;
    const refresh = () => {
      if (open) setLockedMs(passwordLockRemainingMs());
    };
    refresh();
    void loadPasswordLock().then(refresh);
    const ticker = setInterval(refresh, 1000);
    return () => {
      open = false;
      clearInterval(ticker);
    };
  }, [asking]);

  if (!DEV_TOOLS_AVAILABLE) return label;

  const locked = lockedMs > 0;

  const onPress = async () => {
    const next = registerUnlockTap(taps.current, Date.now());
    taps.current = { count: next.count, lastAt: next.lastAt };
    if (!next.unlocked || (await isDevToolsEnabled())) return;
    setPassword("");
    setError(null);
    setAsking(true);
  };

  const close = () => {
    setAsking(false);
    setPassword("");
    setError(null);
  };

  const submit = async () => {
    if (locked || !password) return;
    const result = tryDevToolsPassword(password);
    // Never keep a typed password around after a try.
    setPassword("");
    if (result !== "ok") {
      setLockedMs(passwordLockRemainingMs());
      setError(result === "locked" ? "Too many wrong tries." : "Wrong password");
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      return;
    }
    close();
    await setDevToolsEnabled(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    Alert.alert("Developer tools are on", "A Developer tools entry now appears next to the build number.");
  };

  return (
    <>
      <Pressable onPress={onPress} hitSlop={12} accessible={false}>
        {label}
      </Pressable>
      <Modal visible={asking} transparent animationType="fade" onRequestClose={close}>
        {/* Padding on Android too: edge-to-edge no longer resizes for the keyboard. */}
        <KeyboardAvoidingView style={styles.overlay} behavior="padding">
          <View style={styles.card}>
            <Text style={styles.title}>Developer tools</Text>
            <Text style={styles.body}>Enter the password to turn them on.</Text>
            <TextInput
              style={[styles.input, (!!error || locked) && styles.inputWrong]}
              value={password}
              editable={!locked}
              onChangeText={(t) => {
                setPassword(t);
                if (!locked) setError(null);
              }}
              placeholder="Password"
              placeholderTextColor={Colors.textMuted}
              secureTextEntry
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={submit}
              accessibilityLabel="Developer tools password"
            />
            {locked ? (
              <Text style={styles.wrongText}>Too many wrong tries. Try again in {Math.ceil(lockedMs / 1000)} s.</Text>
            ) : error && error !== "Too many wrong tries." ? (
              <Text style={styles.wrongText}>{error}</Text>
            ) : null}
            <View style={styles.actions}>
              <TouchableOpacity style={styles.cancelBtn} onPress={close} activeOpacity={0.7}>
                <Text style={styles.cancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.okBtn, (!password || locked) && styles.okBtnDisabled]}
                onPress={submit}
                disabled={!password || locked}
                activeOpacity={0.8}
              >
                <Text style={styles.okText}>Unlock</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  text: { color: Colors.textMuted, fontSize: 12, textAlign: "center" },
  overlay: {
    flex: 1,
    backgroundColor: Colors.overlay,
    alignItems: "center",
    justifyContent: "center",
    padding: Spacing.xl,
  },
  card: {
    width: "100%",
    maxWidth: 340,
    backgroundColor: Colors.card,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    gap: Spacing.sm,
  },
  title: { color: Colors.text, fontSize: 17, fontWeight: "700" },
  body: { color: Colors.textSecondary, fontSize: 13 },
  input: {
    height: 46,
    borderWidth: 1,
    borderColor: Colors.border,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    color: Colors.text,
    backgroundColor: Colors.card,
    fontSize: 15,
  },
  inputWrong: { borderColor: Colors.danger },
  wrongText: { color: Colors.dangerText, fontSize: 12 },
  actions: { flexDirection: "row", gap: Spacing.sm, marginTop: Spacing.xs },
  cancelBtn: {
    flex: 1,
    height: 44,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: { color: Colors.text, fontSize: 14, fontWeight: "600" },
  okBtn: {
    flex: 1,
    height: 44,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  okBtnDisabled: { opacity: 0.5 },
  okText: { color: Colors.accentText, fontSize: 14, fontWeight: "700" },
});
