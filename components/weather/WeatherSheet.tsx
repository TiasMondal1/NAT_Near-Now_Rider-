/**
 * The forecast sheet: opens from the weather banner (Home) or the weather bar
 * (other tabs). Now, the next hours and the next days around the rider.
 * Ported from the shopkeeper's components/weather/WeatherSheet.tsx.
 */
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { BottomSheet } from "../ui/BottomSheet";
import { BorderRadius, Colors, Spacing } from "../../constants/theme";
import { dayLabel, hourLabel, kindIcon, kindLabel, updatedLabel, weatherTip, type Weather } from "../../lib/weatherRules";

export type WeatherSheetProps = {
  visible: boolean;
  onClose: () => void;
  weather: Weather | null;
  now: number;
};

const HOURS_SHOWN = 12;

export function WeatherSheet({ visible, onClose, weather, now }: WeatherSheetProps) {
  return (
    <BottomSheet visible={visible} onClose={onClose} title="Weather around you" scrollable>
      {!weather ? (
        <Text style={styles.empty}>The weather could not be loaded. It will show again when the phone is online.</Text>
      ) : (
        <View style={styles.body}>
          <View style={styles.nowRow}>
            <View style={styles.nowIcon}>
              <MaterialCommunityIcons name={kindIcon(weather.kind, weather.isDay)} size={30} color={Colors.accent} />
            </View>
            <View style={styles.flex}>
              <Text style={styles.temp}>{Math.round(weather.tempC)}°C</Text>
              <Text style={styles.label}>{kindLabel(weather.kind, weather.isDay)}</Text>
            </View>
          </View>

          <Text style={styles.tip}>{weatherTip(weather, now)}</Text>

          <View style={styles.facts}>
            <Fact label="Feels like" value={`${Math.round(weather.feelsC)}°`} />
            <Fact label="Humidity" value={`${Math.round(weather.humidity)}%`} />
            <Fact label="Wind" value={`${Math.round(weather.windKmh)} km/h`} />
          </View>

          {weather.hours.length > 0 ? (
            <View style={styles.block}>
              <Text style={styles.heading}>Next hours</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.hours}>
                {weather.hours.slice(0, HOURS_SHOWN).map((h, i) => (
                  <View
                    key={h.time}
                    style={styles.hour}
                    accessible
                    accessibilityLabel={`${i === 0 ? "Now" : hourLabel(h.time)}, ${Math.round(h.tempC)} degrees, ${kindLabel(h.kind, h.isDay)}, ${h.rainChance} percent chance of rain`}
                  >
                    <Text style={styles.hourTime}>{i === 0 ? "Now" : hourLabel(h.time)}</Text>
                    <MaterialCommunityIcons name={kindIcon(h.kind, h.isDay)} size={20} color={Colors.textSecondary} />
                    <Text style={styles.hourTemp}>{Math.round(h.tempC)}°</Text>
                    <Text style={[styles.hourRain, h.rainChance >= 40 && styles.hourRainLikely]}>{h.rainChance}%</Text>
                  </View>
                ))}
              </ScrollView>
              <Text style={styles.note}>The percentage is the chance of rain.</Text>
            </View>
          ) : null}

          {weather.days.length > 0 ? (
            <View style={styles.block}>
              <Text style={styles.heading}>Next days</Text>
              {weather.days.map((d) => (
                <View
                  key={d.time}
                  style={styles.day}
                  accessible
                  accessibilityLabel={`${dayLabel(d.time, now)}, ${kindLabel(d.kind)}, high ${Math.round(d.hiC)}, low ${Math.round(d.loC)}, ${d.rainChance} percent chance of rain`}
                >
                  <Text style={styles.dayName}>{dayLabel(d.time, now)}</Text>
                  <MaterialCommunityIcons name={kindIcon(d.kind)} size={20} color={Colors.textSecondary} />
                  <Text style={styles.dayRain}>{d.rainChance}%</Text>
                  <Text style={styles.dayRange}>
                    {Math.round(d.hiC)}° / {Math.round(d.loC)}°
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          <Text style={styles.note}>
            {updatedLabel(weather.fetchedAt, now)} · For your area (about 10 km) · Weather data by Open-Meteo.com
          </Text>
        </View>
      )}
    </BottomSheet>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.fact}>
      <Text style={styles.factValue}>{value}</Text>
      <Text style={styles.factLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { gap: Spacing.md, paddingBottom: Spacing.sm },
  empty: { fontSize: 15, lineHeight: 22, color: Colors.textSecondary },
  nowRow: { flexDirection: "row", alignItems: "center", gap: Spacing.md },
  nowIcon: {
    width: 56,
    height: 56,
    borderRadius: BorderRadius.round,
    backgroundColor: Colors.accentLight,
    alignItems: "center",
    justifyContent: "center",
  },
  temp: { fontSize: 28, lineHeight: 34, fontWeight: "800", color: Colors.text },
  label: { fontSize: 13, color: Colors.textSecondary },
  tip: { fontSize: 15, lineHeight: 21, fontWeight: "700", color: Colors.text },
  facts: { flexDirection: "row", gap: Spacing.sm },
  fact: {
    flex: 1,
    alignItems: "center",
    paddingVertical: 12,
    borderRadius: BorderRadius.md,
    backgroundColor: Colors.surface,
  },
  factValue: { fontSize: 16, fontWeight: "700", color: Colors.text },
  // On the sand fact tiles, where textMuted is under 4.5:1.
  factLabel: { fontSize: 12, color: Colors.textSecondary },
  block: { gap: Spacing.sm },
  heading: { fontSize: 13, fontWeight: "700", color: Colors.textSecondary },
  hours: { gap: Spacing.sm },
  hour: {
    width: 60,
    alignItems: "center",
    gap: Spacing.xs,
    paddingVertical: 12,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    borderColor: Colors.border,
    backgroundColor: Colors.card,
  },
  hourTime: { fontSize: 12, color: Colors.textMuted },
  hourTemp: { fontSize: 14, fontWeight: "700", color: Colors.text },
  hourRain: { fontSize: 12, color: Colors.textMuted },
  hourRainLikely: { fontWeight: "700", color: Colors.infoText },
  day: {
    flexDirection: "row",
    alignItems: "center",
    gap: Spacing.md,
    minHeight: 44,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.border,
  },
  dayName: { fontSize: 15, color: Colors.text, flex: 1 },
  dayRain: { fontSize: 12, color: Colors.textMuted, width: 40, textAlign: "right" },
  dayRange: { fontSize: 14, fontWeight: "700", color: Colors.text, width: 76, textAlign: "right" },
  note: { fontSize: 12, lineHeight: 17, color: Colors.textMuted },
});

export default WeatherSheet;
