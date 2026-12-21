import type { ReactNode } from "react";
import { Animated, Pressable, StyleSheet, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import { useReduceMotion } from "../../lib/motionPrefs";
import { usePressScale } from "./usePressScale";

export type PressableScaleProps = Omit<PressableProps, "style" | "children"> & {
  children: ReactNode;
  /** Style of the visible surface (the part that sinks under the finger). */
  style?: StyleProp<ViewStyle>;
  /** Style of the touch area around it, for layout only (flex, width). */
  containerStyle?: StyleProp<ViewStyle>;
  /** Scale under the finger. Default `Motion.pressScale`. */
  scaleTo?: number;
};

/**
 * A tappable surface that sinks a little under the finger and springs back
 * (usePressScale): cards, primary buttons, period tabs. Set the accessibility
 * props as on any Pressable (accessibilityRole defaults to "button"). With
 * "Reduce motion" on it does not move; it dims while pressed instead, so a tap
 * on Accept still visibly registered.
 */
export function PressableScale({
  children,
  style,
  containerStyle,
  scaleTo,
  onPressIn,
  onPressOut,
  accessibilityRole = "button",
  ...rest
}: PressableScaleProps) {
  const press = usePressScale(scaleTo);
  const reduceMotion = useReduceMotion();
  return (
    <Pressable
      {...rest}
      accessibilityRole={accessibilityRole}
      style={containerStyle}
      onPressIn={(e) => {
        press.handlers.onPressIn();
        onPressIn?.(e);
      }}
      onPressOut={(e) => {
        press.handlers.onPressOut();
        onPressOut?.(e);
      }}
    >
      {({ pressed }) => (
        <Animated.View style={[style, press.style, reduceMotion && pressed && styles.pressedStill]}>{children}</Animated.View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // The TouchableOpacity-style cue these controls had before, without movement.
  pressedStill: { opacity: 0.7 },
});

export default PressableScale;
