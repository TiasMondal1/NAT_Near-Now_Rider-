/**
 * A one-line warning on the delivery screen while it is wet right now
 * ("Raining: roads may be slippery"). Reads the weather the tabs already
 * hold (lib/weather useWeatherShown): it never asks the service itself, so a
 * delivery adds no request. Renders nothing in dry weather or with no copy.
 */
import { memo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Colors, Spacing } from "../../constants/theme";
import { kindIcon, rideWarning, useWeatherShown } from "../../lib/weather";

export const RideWeatherWarning = memo(function RideWeatherWarning() {
  const weather = useWeatherShown();
  const text = rideWarning(weather);
  if (!weather || !text) return null;
  return (
    <View style={styles.row} accessibilityRole="alert">
      <MaterialCommunityIcons name={kindIcon(weather.kind, weather.isDay)} size={14} color={Colors.warningText} />
      <Text style={styles.text} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  // Same strip as the delivery screen's stale-data banner.
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: Colors.warningLight,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
  },
  text: { color: Colors.warningText, fontSize: 12, fontWeight: "600", flex: 1 },
});

export default RideWeatherWarning;
