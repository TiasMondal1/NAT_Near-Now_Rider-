import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BorderRadius, Colors, Motion, Spacing, Typography } from "../../constants/theme";
import { reduceMotionEnabled } from "../../lib/motionPrefs";

export type BottomSheetProps = {
  visible: boolean;
  /** Backdrop tap, Android back, or a child asking to close. */
  onClose: () => void;
  title?: string;
  children: ReactNode;
  /** Wraps children in a ScrollView capped below the top of the screen. */
  scrollable?: boolean;
  accessibilityLabel?: string;
};

/**
 * A sheet that slides up from the bottom over a cocoa scrim (a small port of
 * the shopkeeper's components/ui/BottomSheet, without the keyboard handling:
 * the rider's sheets have no text fields yet). In a Modal, so Android back
 * closes it before it can leave the screen behind. Swipe-down is not needed:
 * the scrim and back close it. Still with "Reduce motion" on.
 */
export function BottomSheet({ visible, onClose, title, children, scrollable = false, accessibilityLabel }: BottomSheetProps) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const [mounted, setMounted] = useState(visible);
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const still = reduceMotionEnabled();
    progress.stopAnimation();
    if (visible) {
      setMounted(true);
      if (still) {
        progress.setValue(1);
        return;
      }
      Animated.timing(progress, { toValue: 1, duration: Motion.sheetIn, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
      return;
    }
    if (still) {
      progress.setValue(0);
      setMounted(false);
      return;
    }
    Animated.timing(progress, { toValue: 0, duration: Motion.sheetOut, easing: Easing.in(Easing.cubic), useNativeDriver: true }).start(
      ({ finished }) => {
        if (finished) setMounted(false);
      }
    );
  }, [visible, progress]);

  const close = useCallback(() => onClose(), [onClose]);

  if (!mounted) return null;

  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [windowHeight, 0] });
  const bottomPad = Math.max(insets.bottom, Spacing.md) + Spacing.md;
  const body = scrollable ? (
    <ScrollView style={{ maxHeight: windowHeight * 0.8 - bottomPad }} showsVerticalScrollIndicator={false}>
      {children}
    </ScrollView>
  ) : (
    children
  );

  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={close}>
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, { opacity: progress }]}>
          <Pressable style={styles.flex} onPress={close} accessibilityRole="button" accessibilityLabel="Close" />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          accessibilityLabel={accessibilityLabel ?? title}
          style={[styles.sheet, { paddingBottom: bottomPad, maxHeight: windowHeight * 0.9, transform: [{ translateY }] }]}
        >
          <View style={styles.handle} />
          {title ? (
            <Text style={styles.title} accessibilityRole="header">
              {title}
            </Text>
          ) : null}
          {body}
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: "flex-end" },
  flex: { flex: 1 },
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: Colors.overlay },
  sheet: {
    backgroundColor: Colors.card,
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    paddingTop: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.12,
    shadowRadius: 12,
    elevation: 12,
  },
  handle: {
    alignSelf: "center",
    width: 40,
    height: 4,
    borderRadius: BorderRadius.round,
    backgroundColor: Colors.border,
    marginBottom: Spacing.md,
  },
  title: { ...Typography.heading, color: Colors.text, marginBottom: Spacing.md },
});

export default BottomSheet;
