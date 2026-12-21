/**
 * Developer tools: every sky the weather banner can show, one under another,
 * so a change to components/weather can be checked without waiting for the
 * weather (ported from the shopkeeper's app/dev-weather.tsx). Renders nothing
 * and leaves unless the tools are unlocked on this phone
 * (lib/useDevToolsUnlocked.ts), also when opened by deep link.
 */
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { BorderRadius, Colors, MAX_CONTENT_WIDTH, Sky, Spacing } from "../constants/theme";
import { ScreenHeader } from "../components/ScreenHeader";
import { WeatherSky } from "../components/weather/WeatherSky";
import { kindIcon, kindLabel, type SkyPhase, type WeatherKind } from "../lib/weatherRules";
import { goBackOr, useHardwareBackTo } from "../lib/navigation";
import { useDevToolsUnlocked } from "../lib/useDevToolsUnlocked";

const SKIES: { kind: WeatherKind; phase: SkyPhase }[] = [
  { kind: "clear", phase: "dawn" },
  { kind: "clear", phase: "day" },
  { kind: "partly", phase: "day" },
  { kind: "cloudy", phase: "day" },
  { kind: "fog", phase: "day" },
  { kind: "drizzle", phase: "day" },
  { kind: "rain", phase: "day" },
  { kind: "storm", phase: "day" },
  { kind: "snow", phase: "day" },
  { kind: "partly", phase: "dusk" },
  { kind: "clear", phase: "night" },
  { kind: "partly", phase: "night" },
  { kind: "rain", phase: "night" },
  { kind: "storm", phase: "night" },
];

const SKY_HEIGHT = 168;
const STRIP = 48;

export default function DevWeatherScreen() {
  // Opened from the developer tools: back pops there, or opens them after a deep link.
  useHardwareBackTo("/dev-tools");
  const unlocked = useDevToolsUnlocked("/");
  const { width } = useWindowDimensions();
  const skyWidth = Math.min(width, MAX_CONTENT_WIDTH) - Spacing.md * 2;

  if (!unlocked) return null;

  return (
    <SafeAreaView style={styles.safe}>
      <ScreenHeader title="Weather skies" onBack={() => goBackOr("/dev-tools")} />
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.hint}>
          Every sky still and moving. The real banner picks one from the weather and the time of day.
        </Text>
        {SKIES.map(({ kind, phase }) => {
          const isDay = phase !== "night";
          return (
            <View key={`${kind}-${phase}`} style={[styles.sky, { width: skyWidth, height: SKY_HEIGHT }]}>
              <WeatherSky kind={kind} phase={phase} width={skyWidth} height={SKY_HEIGHT} horizon={STRIP} />
              <View style={styles.text}>
                <Text style={styles.greeting}>Good morning,</Text>
                <Text style={styles.name}>Ramesh</Text>
              </View>
              <View style={styles.strip}>
                <MaterialCommunityIcons name={kindIcon(kind, isDay)} size={24} color={Sky.text} />
                <Text style={styles.label}>
                  {kindLabel(kind, isDay)} · {phase}
                </Text>
              </View>
            </View>
          );
        })}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: Colors.bg },
  content: { alignItems: "center", gap: Spacing.md, padding: Spacing.md, paddingBottom: Spacing.xl },
  hint: { color: Colors.textMuted, fontSize: 12, lineHeight: 17, alignSelf: "stretch" },
  sky: { borderRadius: BorderRadius.lg, overflow: "hidden", justifyContent: "flex-end" },
  text: { position: "absolute", left: Spacing.md, top: Spacing.lg },
  greeting: { fontSize: 15, color: Sky.textSoft },
  name: { fontSize: 28, lineHeight: 34, fontWeight: "800", color: Sky.text },
  strip: {
    height: STRIP,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: Spacing.md,
    backgroundColor: Sky.glass,
  },
  label: { fontSize: 14, fontWeight: "700", color: Sky.text },
});
