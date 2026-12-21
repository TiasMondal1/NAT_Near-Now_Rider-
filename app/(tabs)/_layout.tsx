import { Tabs } from "expo-router";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { View, Text, Platform, useWindowDimensions, ActivityIndicator, TouchableOpacity, Alert, Animated, StyleSheet } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { Colors, BorderRadius } from "../../constants/theme";
import { reduceMotionEnabled, useReduceMotion } from "../../lib/motionPrefs";
import OfflineBanner, { OFFLINE_BANNER_HEIGHT, useIsOffline } from "../../components/OfflineBanner";
import { useRiderVerificationGate } from "../../lib/useRiderVerificationGate";
import { noteTabsMounted } from "../../lib/tabsPresence";
import { useSupportContacts } from "../../lib/supportContacts";
import { callNumber } from "../../lib/openLink";
import { logoutGoingOffline } from "../../lib/logout";
import { useOfferCount } from "../../lib/offerBadge";

type IconName = ComponentProps<typeof MaterialCommunityIcons>["name"];

/**
 * A tab's icon: filled when its tab is active, on a soft saffron pill that
 * grows in behind it, with a small pop as the tab becomes active (ported from
 * the shopkeeper's TabIcon). Both are skipped with "Reduce motion" on.
 */
function TabIcon({ focused, on, off, color, size }: { focused: boolean; on: IconName; off: IconName; color: string; size: number }) {
  const scale = useRef(new Animated.Value(1)).current;
  const pill = useRef(new Animated.Value(focused ? 1 : 0)).current;
  const wasFocused = useRef(focused);
  useEffect(() => {
    const still = reduceMotionEnabled();
    if (focused && !wasFocused.current && !still) {
      scale.setValue(0.82);
      Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 18, bounciness: 12 }).start();
    }
    if (still) pill.setValue(focused ? 1 : 0);
    else Animated.timing(pill, { toValue: focused ? 1 : 0, duration: 180, useNativeDriver: true }).start();
    wasFocused.current = focused;
  }, [focused, scale, pill]);
  return (
    <View style={[tabStyles.tabIcon, { height: size }]}>
      <Animated.View
        style={[
          tabStyles.tabPill,
          { opacity: pill, transform: [{ scaleX: pill.interpolate({ inputRange: [0, 1], outputRange: [0.5, 1] }) }] },
        ]}
      />
      <Animated.View style={{ transform: [{ scale }] }}>
        <MaterialCommunityIcons name={focused ? on : off} size={size} color={color} />
      </Animated.View>
    </View>
  );
}

export default function TabLayout() {
  const { width } = useWindowDimensions();
  const isTablet = width >= 768;
  const iconSize = isTablet ? 28 : 24;
  const offline = useIsOffline();
  // Tab bar size. Two things were wrong with the old fixed 68 / 10 / 10:
  //
  //  1. Too little room. A tab needs 5 + 28 (icon) + 2 + ~15 (label) + 5 =
  //     55 of height, and 68 minus 20 of padding left 48, so the label was
  //     squeezed to 10 and its text cut off along the bottom. The padding is
  //     now 8 / 8 inside 72, which leaves 56.
  //  2. No allowance for the system navigation bar. The app draws edge to
  //     edge, so on Android the three buttons or the gesture handle lie over
  //     the bottom of the window, and a fixed height and padding replace the
  //     tab bar's own handling of that inset. It is added back here, and is 0
  //     where nothing overlaps. iOS keeps a fixed allowance for its home bar.
  const { bottom } = useSafeAreaInsets();
  const androidBottomInset = Platform.OS === "android" ? bottom : 0;
  const tabBarPaddingBottom = (Platform.OS === "ios" ? 24 : 8) + androidBottomInset;
  const tabBarHeight = (Platform.OS === "ios" ? 88 : 72) + (isTablet ? 12 : 0) + androidBottomInset;
  const { checking, verified, checkFailed, refresh } = useRiderVerificationGate("require-verified");
  // Before the early returns below: lib/navigation.ts openHome/openTab ask
  // whether the tabs exist anywhere in the stack (go back to them) or not
  // (replace the stack with them), so a second copy is never pushed.
  useEffect(() => noteTabsMounted(), []);
  const supportContacts = useSupportContacts();
  // Requests ringing on Home, shown on its tab so a rider on another tab can
  // see why the phone rings and where to answer.
  const ringingOffers = useOfferCount();
  const reduceMotion = useReduceMotion();
  // Try Again gave no sign it was working, for as long as the check took.
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refresh({ fresh: true });
    } finally {
      setRetrying(false);
    }
  };
  // A way out when the check keeps failing. Through logoutGoingOffline, so a
  // rider mid-delivery or still online server-side is told before the
  // session goes. Mid-delivery only warns here (not blocks): the delivery
  // screen sits behind the same failing check, so a block would trap them.
  const [loggingOut, setLoggingOut] = useState(false);
  const confirmLogout = () => {
    if (loggingOut) return;
    Alert.alert("Log out?", "You will need a new OTP to log in again.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Log out",
        style: "destructive",
        onPress: async () => {
          setLoggingOut(true);
          try {
            if ((await logoutGoingOffline({ midDelivery: "warn" })) === "logged_out") return;
          } catch (err) {
            console.warn("[tabs] logout failed:", err);
          }
          setLoggingOut(false);
        },
      },
    ]);
  };

  // The gate never redirects on a failed network check (that used to bounce
  // verified riders to /documents on any blip). If we have no confirmed
  // verified state and the check failed, show a retry state instead of an
  // indefinite spinner.
  if (!checking && !verified && checkFailed) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: Colors.bg, padding: 24 }}>
        <MaterialCommunityIcons name="wifi-alert" size={40} color={Colors.warningText} />
        <Text style={{ color: Colors.text, fontSize: 17, fontWeight: "700", marginTop: 16 }}>
          Couldn&apos;t verify your account
        </Text>
        <Text style={{ color: Colors.textSecondary, fontSize: 14, marginTop: 6, textAlign: "center" }}>
          Check your connection and try again.
        </Text>
        <TouchableOpacity
          onPress={() => void retry()}
          disabled={retrying}
          style={{
            marginTop: 20,
            backgroundColor: Colors.accent,
            paddingHorizontal: 24,
            paddingVertical: 12,
            borderRadius: 12,
            minWidth: 140,
            alignItems: "center",
            opacity: retrying ? 0.7 : 1,
          }}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityState={{ busy: retrying, disabled: retrying }}
        >
          {retrying ? (
            <ActivityIndicator color={Colors.accentText} />
          ) : (
            <Text style={{ color: Colors.accentText, fontWeight: "700" }}>Try Again</Text>
          )}
        </TouchableOpacity>
        {supportContacts[0] ? (
          <TouchableOpacity
            onPress={() => callNumber(supportContacts[0].phone)}
            style={{ marginTop: 16, paddingVertical: 8, paddingHorizontal: 12 }}
            accessibilityRole="button"
          >
            <Text style={{ color: Colors.accentInk, fontWeight: "700" }}>Call support</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity
          onPress={confirmLogout}
          disabled={loggingOut}
          style={{ marginTop: 4, paddingVertical: 8, paddingHorizontal: 12 }}
          accessibilityRole="button"
          accessibilityState={{ busy: loggingOut, disabled: loggingOut }}
        >
          {loggingOut ? (
            <ActivityIndicator color={Colors.textSecondary} />
          ) : (
            <Text style={{ color: Colors.textSecondary, fontWeight: "600" }}>Log out</Text>
          )}
        </TouchableOpacity>
      </View>
    );
  }

  // !verified alone isn't a substitute for a real network re-check (see
  // useRiderVerificationGate's AppState handling for that) — this just
  // closes the narrower gap where `checking` is already false (cache warm)
  // but the cached result itself says not-yet-verified, so this screen
  // would otherwise render real tab content for one frame before evaluate()'s
  // redirect fires.
  if (checking || !verified) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: Colors.bg }}>
        <ActivityIndicator size="large" color={Colors.accent} />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: Colors.bg }}>
      <OfflineBanner offline={offline} />
      {/* Moves the screens below the offline strip instead of letting it cover their headers. */}
      <View style={{ flex: 1, marginTop: offline ? OFFLINE_BANNER_HEIGHT : 0 }}>
      {/* Back on Orders, Earnings or Profile goes to Home; back on Home leaves
          the app. Written down (it is also the default) so no custom
          BackHandler gets added here: the shopkeeper's re-rendered the tabs
          on every navigation. */}
      <Tabs
      backBehavior="firstRoute"
      // A light tick under the finger when the tab changes.
      screenListeners={{ tabPress: () => void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {}) }}
      screenOptions={{
        headerShown: false,
        // The screen slides a little toward the tapped tab while it fades in.
        animation: reduceMotion ? "none" : "shift",
        // Cream behind the scenes, so nothing flashes white during the shift.
        sceneStyle: { backgroundColor: Colors.bg },
        tabBarStyle: {
          // A white bar on the cream screens.
          backgroundColor: Colors.card,
          borderTopWidth: 0,
          height: tabBarHeight,
          paddingBottom: tabBarPaddingBottom,
          paddingTop: 8,
          elevation: 0,
          shadowColor: "#000",
          shadowOffset: { width: 0, height: -3 },
          shadowOpacity: 0.06,
          shadowRadius: 8,
        },
        tabBarActiveTintColor: Colors.accent,
        // Tints the 11 px labels as well as the icons, so a text colour:
        // textMuted is 5.1:1 on the white bar (textTertiary was 3.2:1).
        tabBarInactiveTintColor: Colors.textMuted,
        tabBarLabelStyle: {
          fontSize: isTablet ? 13 : 11,
          fontWeight: "600",
          letterSpacing: 0.3,
        },
        tabBarItemStyle: {
          gap: 2,
        },
      }}
    >
      <Tabs.Screen
        name="home"
        options={{
          title: "Home",
          tabBarBadge: ringingOffers > 0 ? ringingOffers : undefined,
          tabBarBadgeStyle: { backgroundColor: Colors.dangerStrong, color: Colors.accentText, fontSize: 11, fontWeight: "700" },
          tabBarIcon: ({ color, focused }) => (
            <TabIcon focused={focused} on="map-marker-radius" off="map-marker-radius-outline" color={color} size={iconSize} />
          ),
        }}
      />
      <Tabs.Screen
        name="orders"
        options={{
          title: "Orders",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon focused={focused} on="clipboard-list" off="clipboard-list-outline" color={color} size={iconSize} />
          ),
        }}
      />
      <Tabs.Screen
        name="earnings"
        options={{
          title: "Earnings",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon focused={focused} on="wallet" off="wallet-outline" color={color} size={iconSize} />
          ),
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: "Profile",
          tabBarIcon: ({ color, focused }) => (
            <TabIcon focused={focused} on="account-circle" off="account-circle-outline" color={color} size={iconSize} />
          ),
        }}
      />
    </Tabs>
      </View>
    </View>
  );
}

const tabStyles = StyleSheet.create({
  // The slot keeps the icon's own height so the label under it does not move;
  // the pill reaches a little above and below it.
  tabIcon: { width: 56, alignItems: "center", justifyContent: "center" },
  tabPill: {
    position: "absolute",
    left: 0,
    right: 0,
    top: -3,
    bottom: -3,
    borderRadius: BorderRadius.round,
    backgroundColor: Colors.accentLight,
  },
});
