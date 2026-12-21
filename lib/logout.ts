import { Alert } from "react-native";
import { apiFetch } from "../constants/api";
import { clearSession, getSession } from "../session";
import { stopBackgroundLocationTracking } from "./backgroundLocationTask";
import { setCrashUser } from "./crashReporting";
import { resetTo } from "./navigation";
import { setRiderOnline } from "./riderOnline";
import { discardSignupDraft } from "./signupDraft";
import { cancelAllOfferRings } from "./offerRingAlert";
import { forgetWeather } from "./weather";

/**
 * Going offline at logout: one attempt plus a read-back of the real status
 * (lib/riderOnlineRules.ts), so signing out waits about 16 s at most instead
 * of the toggle's 27 s.
 */
const LOGOUT_OFFLINE_ATTEMPTS = 1;
/** The active-delivery check before logout. Short: on a bad link logout must still work. */
const ACTIVE_ORDER_CHECK_MS = 8_000;

/**
 * The one logout path for every screen (profile, signup "go back",
 * pending-verification). Order matters:
 *
 *  1. Mark the rider offline so dispatch stops offering them orders.
 *  2. Clear the Expo push token server-side — on a shared device the next
 *     rider would otherwise receive this rider's order/status pushes.
 *  3. Stop the background location task so the foreground service and its
 *     "Sharing your location…" notification don't outlive the session.
 *  4. Wipe the local session and go to /phone, closing every screen first
 *     (resetTo), so back from the login screen cannot show the old account.
 *
 * Steps 1–3 are best-effort here: logging out must never be blocked by them.
 * A verified rider logs out through logoutGoingOffline below, which makes
 * sure step 1 worked (or that the rider chose to log out anyway) first.
 */
export async function logout(opts: { markOffline?: boolean } = {}): Promise<void> {
  try {
    const session = await getSession();
    if (session?.token) {
      if (opts.markOffline) {
        await setRiderOnline({ isOnline: false, token: session.token, attempts: LOGOUT_OFFLINE_ATTEMPTS });
      }
      await apiFetch(
        "/delivery-partner/push-token",
        { method: "PATCH", body: { expo_push_token: null } },
        session.token,
        0
      ).catch(() => {});
    }
  } catch {
    // Non-fatal.
  }
  await stopBackgroundLocationTracking().catch(() => {});
  // The ringing request alert is ongoing (cannot be swiped away): it must not
  // outlive the login it rang for.
  await cancelAllOfferRings().catch(() => {});
  setCrashUser(null);
  // "Use a different number" on signup logs out: its half-filled form must
  // not come back for the next number.
  await discardSignupDraft();
  // The weather is for this rider's area: the next login must not see it.
  await forgetWeather().catch(() => {});
  await clearSession();
  resetTo("/phone");
}

export type LogoutOutcome = "logged_out" | "cancelled" | "blocked";

function ask(title: string, message: string, buttons: { text: string; value: string; style?: "cancel" | "destructive" }[]) {
  return new Promise<string>((resolve) => {
    Alert.alert(
      title,
      message,
      buttons.map((b) => ({ text: b.text, style: b.style, onPress: () => resolve(b.value) })),
      // Android back / tap outside: the same as Cancel.
      { cancelable: true, onDismiss: () => resolve("cancel") }
    );
  });
}

/**
 * Logout for a rider who may be online (Profile, the tabs' "Couldn't verify"
 * screen). Call after the rider confirmed.
 *
 * - An active delivery blocks it: logging out stops the customer's live
 *   tracking and leaves an assigned order unattended (Home blocks going
 *   offline mid-delivery for the same reason). If that check gets no answer,
 *   logout goes on, so a rider on a dead link is never stuck.
 * - Going offline must work first. A logged-out phone hears no order alerts,
 *   so a rider left online server-side kept being offered orders nobody saw
 *   (the PATCH used to be fire-and-forget). If it can't be confirmed, the
 *   rider chooses: Try again, or Log out anyway (always works).
 *
 * midDelivery "warn" (the tabs' "Couldn't verify" screen) turns the block
 * into a warning with "Log out anyway": that screen is the way out when the
 * verification check keeps failing, and the delivery screen is behind the
 * same check, so a hard block there would leave the rider with no way to
 * either finish the delivery or leave.
 */
export async function logoutGoingOffline(
  opts: { midDelivery?: "block" | "warn" } = {}
): Promise<LogoutOutcome> {
  const midDelivery = opts.midDelivery ?? "block";
  const session = await getSession().catch(() => null);
  const token = session?.token;
  if (!token) {
    await logout();
    return "logged_out";
  }

  let active: { order_code?: string } | undefined;
  try {
    const res = await apiFetch<{ orders?: { order_code?: string }[] }>(
      "/delivery-partner/orders?status=active",
      { timeoutMs: ACTIVE_ORDER_CHECK_MS, retries: 0, retryOnTimeout: false },
      token
    );
    active = res.orders?.[0];
  } catch {
    // Unknown: don't trap the rider on a bad link.
  }
  if (active) {
    const label = `You have an active delivery${active.order_code ? ` (#${active.order_code})` : ""}.`;
    if (midDelivery === "block") {
      Alert.alert(
        "Finish your delivery first",
        `${label} Complete it before logging out, so the customer keeps seeing your location.`
      );
      return "blocked";
    }
    const choice = await ask(
      "You have an active delivery",
      `${label} Logging out stops the customer seeing your location and leaves the order unattended. Log out anyway?`,
      [
        { text: "Cancel", value: "cancel", style: "cancel" },
        { text: "Log out anyway", value: "force", style: "destructive" },
      ]
    );
    if (choice !== "force") return "cancelled";
  }

  for (;;) {
    const result = await setRiderOnline({ isOnline: false, token, attempts: LOGOUT_OFFLINE_ATTEMPTS });
    if (result.ok || result.isOnline === false) {
      await logout();
      return "logged_out";
    }
    const choice = await ask(
      "Couldn't go offline",
      "You may still get delivery requests after logging out. Check your internet and try again, or log out anyway.",
      [
        { text: "Cancel", value: "cancel", style: "cancel" },
        { text: "Try again", value: "retry" },
        { text: "Log out anyway", value: "force", style: "destructive" },
      ]
    );
    if (choice === "retry") continue;
    if (choice === "force") {
      await logout();
      return "logged_out";
    }
    return "cancelled";
  }
}
