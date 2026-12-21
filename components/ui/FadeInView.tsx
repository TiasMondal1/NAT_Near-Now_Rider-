import { useEffect, useRef, type ReactNode } from "react";
import { Animated, Easing, type StyleProp, type ViewStyle } from "react-native";
import { Motion } from "../../constants/theme";
import { reduceMotionEnabled } from "../../lib/motionPrefs";

export type FadeInViewProps = {
  children: ReactNode;
  /** Wait before starting, in ms: stagger rows with `index * Motion.stagger`. */
  delay?: number;
  /** How far the content rises while it fades in. Default `Motion.enterRise`. */
  rise?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
};

/**
 * Content that fades in and rises a few points when it first mounts. Runs on
 * the native thread (opacity and transform only), once; it never re-plays on
 * a re-render, so key list rows by id. Touches still reach the children
 * while it plays (an offer's Accept is tappable at once). With "Reduce
 * motion" on it renders its children as they are.
 */
export function FadeInView({ children, delay = 0, rise = Motion.enterRise, style, testID }: FadeInViewProps) {
  const skip = useRef(reduceMotionEnabled()).current;
  const progress = useRef(new Animated.Value(skip ? 1 : 0)).current;

  useEffect(() => {
    if (skip) return;
    const anim = Animated.timing(progress, {
      toValue: 1,
      duration: Motion.enter,
      delay,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
    // A later delay change resumes from where it is; once at 1 it stays there.
  }, [progress, delay, skip]);

  return (
    <Animated.View
      testID={testID}
      style={[
        style,
        {
          opacity: progress,
          transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [rise, 0] }) }],
        },
      ]}
    >
      {children}
    </Animated.View>
  );
}

export default FadeInView;
