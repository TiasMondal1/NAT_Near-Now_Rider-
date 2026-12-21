import { useCallback, useRef } from "react";
import { Animated } from "react-native";
import { Motion } from "../../constants/theme";
import { reduceMotionEnabled } from "../../lib/motionPrefs";

/**
 * The press feedback tappable cards and buttons share: they sink to
 * `Motion.pressScale` under the finger and spring back on release. Native
 * driver only. Spread `handlers` on the Pressable and put `style` on the
 * animated element. With "Reduce motion" on nothing moves.
 */
export function usePressScale(to: number = Motion.pressScale) {
  const scale = useRef(new Animated.Value(1)).current;

  const animate = useCallback(
    (toValue: number) => {
      if (reduceMotionEnabled()) return;
      Animated.spring(scale, { toValue, useNativeDriver: true, speed: 40, bounciness: toValue === 1 ? 6 : 0 }).start();
    },
    [scale]
  );

  const onPressIn = useCallback(() => animate(to), [animate, to]);
  const onPressOut = useCallback(() => animate(1), [animate]);

  return { style: { transform: [{ scale }] }, handlers: { onPressIn, onPressOut } } as const;
}
