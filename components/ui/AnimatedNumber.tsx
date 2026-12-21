import { useEffect, useRef, useState } from "react";
import { Text, type StyleProp, type TextStyle } from "react-native";
import { Motion } from "../../constants/theme";
import { reduceMotionEnabled } from "../../lib/motionPrefs";

export type AnimatedNumberProps = {
  /** The value; counted in whole steps, written with `format`. */
  value: number;
  style?: StyleProp<TextStyle>;
  /** How the number is written, e.g. `(n) => "₹" + n`. Default: as it is. */
  format?: (n: number) => string;
  testID?: string;
};

/**
 * A number that counts to its new value instead of jumping (an earnings
 * figure filling in once its data lands). The last frame shows the exact
 * value, decimals included. Screen readers are told the final value only.
 * With "Reduce motion" on it changes at once.
 */
export function AnimatedNumber({ value, style, format, testID }: AnimatedNumberProps) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);

  useEffect(() => {
    const start = from.current;
    if (start === value || reduceMotionEnabled()) {
      from.current = value;
      setShown(value);
      return;
    }
    const startedAt = Date.now();
    let frame = 0;
    const step = () => {
      const t = Math.min(1, (Date.now() - startedAt) / Motion.countUp);
      const eased = 1 - Math.pow(1 - t, 3);
      // Whole steps on the way; the exact value (e.g. ₹125.50) at the end.
      const next = t < 1 ? Math.round(start + (value - start) * eased) : value;
      from.current = next;
      setShown(next);
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value]);

  const write = format ?? String;
  return (
    <Text style={style} testID={testID} accessibilityLabel={write(value)}>
      {write(shown)}
    </Text>
  );
}

export default AnimatedNumber;
