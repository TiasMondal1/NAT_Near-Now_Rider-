/**
 * Back-navigation and screen-opening helpers (ported from the shopkeeper app,
 * a1cf6de, adapted to the rider's flows).
 *
 * Several rider flows move between screens with `router.replace(...)`
 * (phone -> OTP -> signup / documents, the verification nav bar), which
 * leaves the stack with a single entry. On those screens an in-app back arrow
 * calling `router.back()` did nothing, and the Android back button fell
 * through to "no history -> exit app".
 *
 * The rule the whole app follows:
 *  - back on a tab other than Home goes to Home (Tabs backBehavior
 *    "firstRoute"); back on Home leaves the app;
 *  - login and verification screens are cleared from history when the app
 *    changes "root" (resetTo), so back never shows them behind Home;
 *  - screens reached via replace get a hardware-back fallback
 *    (useHardwareBackTo); open sheets and modals close first.
 *
 * Buttons that open a screen use `router.navigate` (openScreen /
 * openDelivery), not `router.push`: a quick double tap pushed two copies, so
 * back looked dead on the first press.
 */
import { useCallback, useRef } from "react";
import { BackHandler, Platform } from "react-native";
import { router, useFocusEffect, type Href } from "expo-router";
import { areTabsMounted } from "./tabsPresence";
import {
  createHoldCounter,
  createTapGuard,
  DELIVERY_TAP_GUARD_MS,
  SCREEN_TAP_GUARD_MS,
  tapAllowedDuringDeliveryRequest,
  type TapTarget,
} from "./navigationRules";

/** Pop when there is history, otherwise replace to `fallback`. */
export function goBackOr(fallback: Href): void {
  try {
    if (router.canGoBack()) {
      router.back();
      return;
    }
  } catch {
    // canGoBack can throw before the root navigator is ready: fall through.
  }
  router.replace(fallback);
}

/**
 * Close every screen, then replace with `href`. For login, logout, session
 * expiry and leaving the verification hub: replacing only the top screen left
 * the old screens underneath, one back press away (a logged-out Home under
 * the login screen, the login screen under Home).
 */
export function resetTo(href: Href): void {
  try {
    if (router.canDismiss()) router.dismissAll();
  } catch {
    // dismissAll throws before the root navigator is ready; the replace
    // below is still right.
  }
  router.replace(href);
}

/**
 * Go to a tab. With the tabs in the stack, go back to them (dismissTo pops the
 * screens above); pushing them added a second copy of the tabs. With no tabs
 * mounted (a verification screen is the root), the tabs replace the stack.
 */
export function openTab(href: "/(tabs)/home" | "/(tabs)/orders" | "/(tabs)/earnings" | "/(tabs)/profile"): void {
  if (!areTabsMounted()) {
    resetTo(href);
    return;
  }
  try {
    if (router.canDismiss()) {
      router.dismissTo(href);
      return;
    }
  } catch {
    // fall through
  }
  router.navigate(href);
}

export function openHome(): void {
  openTab("/(tabs)/home");
}

const deliveryTapAllowed = createTapGuard(DELIVERY_TAP_GUARD_MS);

/** Open an order's delivery screen; a second tap within 800 ms is ignored. */
export function openDelivery(orderId: string | null | undefined): void {
  if (!orderId || !deliveryTapAllowed(orderId)) return;
  router.navigate({ pathname: "/delivery/[orderId]", params: { orderId } });
}

const screenTapAllowed = createTapGuard(SCREEN_TAP_GUARD_MS);

/** Open a stack screen from a button; ignores a double tap. */
export function openScreen(
  href: "/notifications" | "/notification-preferences" | "/dev-tools" | "/dev-log" | "/dev-weather" | "/documents" | "/alert-setup"
): void {
  if (!screenTapAllowed(href)) return;
  router.navigate(href);
}

const deliveryRequests = createHoldCounter();

/**
 * The delivery screen holds this while Mark Delivered, the OTP, a pickup code
 * or a cash/QR step waits for the server. Returns the release function.
 */
export function holdDeliveryRequest(): () => void {
  return deliveryRequests.hold();
}

/**
 * Act on a notification tap (push or Inbox row). Null does nothing. While a
 * delivery request is in flight, Home and Profile taps are dropped: they
 * would close the delivery screen mid-request, the same way back is held
 * there. A delivery or Documents still opens on top.
 */
export function openTapTarget(target: TapTarget): void {
  if (!target) return;
  if (deliveryRequests.held() && !tapAllowedDuringDeliveryRequest(target)) return;
  switch (target.kind) {
    case "delivery":
      openDelivery(target.orderId);
      return;
    case "home":
      openHome();
      return;
    case "documents":
      openScreen("/documents");
      return;
    case "profile":
      openTab("/(tabs)/profile");
      return;
  }
}

/**
 * Android back while this screen is focused. `onBack` returns true when it
 * handled the press, false to let the default (pop, or leave the app at the
 * root) happen. Focus-scoped: a screen left underneath another must not
 * catch the press, and BackHandler calls the newest listener first, so a
 * covered screen re-subscribing would otherwise win.
 */
export function useHardwareBack(onBack: () => boolean, enabled: boolean = true): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android" || !enabled) return;
      const sub = BackHandler.addEventListener("hardwareBackPress", () => onBackRef.current());
      return () => sub.remove();
    }, [enabled])
  );
}

/**
 * Make the Android back button behave like the screen's own back arrow: pop
 * if possible, otherwise go to `fallback` instead of exiting. Pass
 * `enabled=false` to turn it off (the default back then applies).
 */
export function useHardwareBackTo(fallback: Href, enabled: boolean = true): void {
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  useHardwareBack(() => {
    goBackOr(fallbackRef.current);
    return true;
  }, enabled);
}
