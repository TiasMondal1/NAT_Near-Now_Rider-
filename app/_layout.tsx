import { Stack, useRouter, useSegments, type Href } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { Platform, View } from "react-native";
import { useEffect, useRef, useState } from "react";
import Constants from "expo-constants";
import { Colors } from "../constants/theme";
import { validateConfig } from "../constants/config";
import { getSession } from "../session";
import { setSessionExpiredHandler } from "../constants/api";
import { resolveAuthenticatedRoute } from "../lib/riderVerification";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useProfileChangeOutcomeGate } from "../lib/useProfileChangeOutcomeGate";
import ProfileChangeOutcomeModal from "../components/ProfileChangeOutcomeModal";
import { UpdateRequiredGate } from "../components/UpdateRequiredGate";
// Side-effect import: registers the background location TaskManager task at
// module load, before any component mounts. Required so a location update
// that relaunches the app after it was killed still has a task definition
// to run against — defining it lazily inside a screen would be too late.
import { stopBackgroundLocationTracking } from "../lib/backgroundLocationTask";
import { initCrashReporting, setCrashUser } from "../lib/crashReporting";
import { registerForOrderPushes } from "../lib/pushRegistration";
import { notifyOfferPush } from "../lib/orderRing";
import { findPushType, OFFER_PUSH_TYPE, pushHasVisibleText, pushPlaysSoundInApp } from "../lib/offerAlertRules";
import { cancelAllOfferRings, setupOfferAlertHandling } from "../lib/offerRingAlert";
import { resetTo } from "../lib/navigation";
import { handleNotificationTap } from "../lib/notificationTaps";
import { logEvent, notePush, startDiagnosticsLog } from "../lib/diagnosticsLog";
import { isDevToolsEnabled } from "../lib/devTools";
import CrashAutoReporter from "../components/CrashAutoReporter";
import { useReduceMotion } from "../lib/motionPrefs";
import { forgetWeather } from "../lib/weather";

// Before any component mounts so early render errors are captured too.
initCrashReporting();
// On-phone activity log (lib/diagnosticsLog.ts): loads the saved log and
// notes app state changes. Local only; no requests.
startDiagnosticsLog();
// Read the per-phone developer tools flag once now, so code that has to
// answer synchronously (the demo order's request interceptor) can.
void isDevToolsEnabled();

// expo-notifications is unsupported in Expo Go (SDK 53+); skip in that environment
const isExpoGo = Constants.executionEnvironment === "storeClient";

let Notifications: typeof import("expo-notifications") | null = null;
if (!isExpoGo) {
  // Must stay a conditional require(), not a static import: a static import
  // is hoisted and would always execute regardless of `isExpoGo`, loading a
  // module that's unsupported (and can throw) in Expo Go.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Notifications = require("expo-notifications");
  Notifications!.setNotificationHandler({
    // Only runs while the app is on screen. An order request is rung there
    // by the in-app loop (lib/orderRing.ts), which stops the moment the rider
    // answers; the notification's own 15 s sound cannot be stopped, so it is
    // muted here and left to play only when the app is not on screen. News
    // (approval, documents, profile changes) is muted too: every rider push
    // comes on the order channel, so it sounded like a request
    // (lib/offerAlertRules.ts pushPlaysSoundInApp). A data-only push has no
    // text, so it gets no (empty) banner; it still tells Home to fetch.
    handleNotification: async (notification) => {
      const type = findPushType({ data: notification.request.content.data });
      const visible = pushHasVisibleText(notification);
      return {
        shouldShowAlert: visible,
        shouldPlaySound: visible && pushPlaysSoundInApp(type),
        shouldSetBadge: false,
        shouldShowBanner: visible,
        shouldShowList: visible,
      };
    },
  });
}

export default function RootLayout() {
  const router = useRouter();
  const segments = useSegments();
  const [authReady, setAuthReady] = useState(false);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const notificationListener = useRef<{ remove: () => void } | null>(null);
  const responseListener = useRef<{ remove: () => void } | null>(null);

  useEffect(() => {
    validateConfig();
  }, []);

  // Register session-expired handler so api.ts can trigger logout. Also stops
  // the background GPS task here: home.tsx's own cleanup only runs while it's
  // mounted, but a 401 can arrive (and unmount it) from any screen, and would
  // otherwise leave the foreground-service location task running for a rider
  // who's no longer authenticated. See bug_fixes doc, 2026-10-01.
  //
  // It also sends the rider to /phone itself. Previously nothing navigated on
  // a 401: the redirect effect below only re-runs when the route changes, so
  // the rider stayed on a screen where every action failed with "Session
  // expired" until the verification gate's 30 s poll noticed — and screens
  // without that gate (notifications, preferences, billing) never did.
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  //
  // constants/api.ts calls it only once the login is really gone (a 401 is
  // re-checked first), with the reason, so /phone can say why
  // (`signedOut`: "expired" | "elsewhere").
  useEffect(() => {
    setSessionExpiredHandler((reason) => {
      logEvent("app", `signed out (${reason}) → /phone`);
      setIsLoggedIn(false);
      setCrashUser(null);
      stopBackgroundLocationTracking().catch(() => {});
      // A signed-out phone must not keep ringing for the old login's requests.
      void cancelAllOfferRings();
      // Same as logout(): the next login must not see this rider's area.
      forgetWeather().catch(() => {});
      const current = segmentsRef.current[0];
      if (current !== "phone" && current !== "otp") {
        // resetTo, not replace: replacing only the top screen left the old
        // account's tabs mounted under the login screen, one back press away
        // and still polling.
        resetTo({ pathname: "/phone", params: { signedOut: reason } });
      }
    });
  }, [router]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      const session = await getSession();
      if (!mounted) return;
      const loggedIn = Boolean(session?.token);
      setIsLoggedIn(loggedIn);
      setAuthReady(true);
      setCrashUser(loggedIn ? session?.user?.id ?? null : null);
      // Cold start with no valid session (expired while killed, or a previous
      // install/session left the OS-level task registered) — the task would
      // otherwise only be noticed and stopped once a screen that imports it
      // mounts, which never happens on the logged-out path.
      if (!loggedIn) stopBackgroundLocationTracking().catch(() => {});
    })();
    return () => { mounted = false; };
  }, []);

  // Push notification setup after login (skipped in Expo Go)
  useEffect(() => {
    if (!isLoggedIn || isExpoGo || !Notifications) return;

    // Permission, channel and push token — lib/pushRegistration.ts.
    registerForOrderPushes({ prompt: true }).catch((err) => {
      console.warn("Push notification setup failed:", err);
    });
    // Accept / Ignore / a tap on the ringing alert (lib/offerRingAlert.ts),
    // including the press that launched the app.
    void setupOfferAlertHandling();

    // Tell Home the moment an order request's push lands, so the request
    // shows and rings without waiting for Realtime or the next poll.
    notificationListener.current = Notifications!.addNotificationReceivedListener((notification) => {
      // findPushType also reads a data-only push, whose fields arrive packed.
      const type = findPushType({ data: notification.request.content.data });
      notePush(type, false);
      if (type === OFFER_PUSH_TYPE) notifyOfferPush();
    });

    // Each push type opens its screen (lib/navigationRules.ts tapTarget):
    // new_order its delivery, new_order_offer and rider_approved Home,
    // document_rejected Documents, profile_change_reviewed Profile. Delivery
    // and Documents open over the current screen, so an active delivery stays
    // underneath; tabs are reached with dismissTo, never a second copy.
    responseListener.current = Notifications!.addNotificationResponseReceivedListener((response) => {
      const tappedType = (response.notification.request.content.data as { type?: string } | null)?.type;
      logEvent("push", `tapped ${tappedType || "untyped"}`);
      // On the splash, leave it: the splash replaces itself and would replace
      // the opened screen too. It replays the launch tap after its replace.
      if ((segmentsRef.current as readonly string[]).length === 0) return;
      handleNotificationTap(response);
    });

    return () => {
      notificationListener.current?.remove();
      responseListener.current?.remove();
    };
  }, [isLoggedIn, router]);

  // Read a fresh session on every segment change to avoid stale-state race conditions
  // (e.g. phone.tsx saves session then navigates — isLoggedIn may not have updated yet)
  useEffect(() => {
    if (!authReady) return;

    let mounted = true;
    (async () => {
      const session = await getSession();
      if (!mounted) return;

      const loggedIn = Boolean(session?.token);
      setIsLoggedIn(loggedIn);
      // Keeps crash reports tied to the rider after a login or logout in this
      // run, not only to whoever was signed in at cold start.
      setCrashUser(loggedIn ? session?.user?.id ?? null : null);

      const current = segments[0];
      const inAuthFlow = current === "phone" || current === "otp";
      const inSignupFlow = current === "signup";
      const inVerificationFlow =
        current === "pending-verification" || current === "documents";
      const inProtectedFlow =
        current === "(tabs)" || current === "delivery" || inVerificationFlow;

      // OTP done but profile form not finished — keep them on /signup.
      // resetTo throughout: each of these changes the app's "root", and a
      // plain replace left the screen below (/phone, the old tabs) one back
      // press away.
      if (loggedIn && session?.needsSignupCompletion) {
        if (!inSignupFlow && current !== "otp") {
          resetTo({
            pathname: "/signup",
            params: {
              phone: session.user?.phone || "",
              signupTicket: session.signupTicket || "",
            },
          });
        }
        return;
      }

      // A fresh login on /otp routes itself once the verify call returns; this
      // effect does not re-run while it waits (the segments do not change).
      // Skipped when the rider moved on while the route was being worked out.
      if (loggedIn && inAuthFlow && session?.token) {
        let route: Href = "/signup";
        try {
          route = await resolveAuthenticatedRoute(session.token, { forceDetailsLanding: true });
        } catch {
          // keep /signup
        }
        if (mounted) resetTo(route);
      } else if (!loggedIn && (inProtectedFlow || inSignupFlow)) {
        // Signup without a session (ticket-only) is allowed; only kick protected screens.
        if (inProtectedFlow) resetTo("/phone");
      }
    })();

    return () => { mounted = false; };
  }, [authReady, segments, router]);

  // Mounted once above the whole Stack (not inside a single screen) so a
  // profile-change outcome is surfaced no matter which tab/screen the rider
  // happens to be on when the admin reviews it.
  const { outcome, dismiss } = useProfileChangeOutcomeGate(isLoggedIn);
  const reduceMotion = useReduceMotion();

  return (
    <ErrorBoundary>
      <View style={{ flex: 1, backgroundColor: Colors.bg }}>
        <StatusBar style="dark" />
        <Stack
          screenOptions={{
            headerShown: false,
            // Cream under every screen, so a push never flashes white.
            contentStyle: { backgroundColor: Colors.bg },
            // The iOS-style push on Android too (the pushed screen slides in
            // over the old one, which drifts left); none with "Reduce motion".
            animation: reduceMotion ? "none" : Platform.OS === "android" ? "ios_from_right" : "default",
          }}
        >
          {/* Listed first so it stays the stack's first route (the splash). */}
          <Stack.Screen name="index" />
          {/* One screen per order: opening the same order reuses its screen,
              another order opens on top of it (router.navigate would otherwise
              swap the order under the screen's state, lib/navigation.ts). */}
          <Stack.Screen name="delivery/[orderId]" dangerouslySingular />
        </Stack>
        <ProfileChangeOutcomeModal outcome={outcome} onDismiss={dismiss} />
        {/* Above everything: an install below the server's minimum build is asked to update (2026-11-17). */}
        <UpdateRequiredGate />
        {/* After a crash: report it automatically on the next start, with a short banner (lib/crashReport.ts). */}
        <CrashAutoReporter />
      </View>
    </ErrorBoundary>
  );
}
