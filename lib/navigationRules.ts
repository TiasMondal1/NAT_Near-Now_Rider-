/**
 * Navigation decisions with no React Native in them, so the plain-Node check
 * (scripts/check-navigation.mjs) can test them. lib/navigation.ts and the
 * screens act on these answers.
 */

/** A second tap on the same order within this window is ignored. */
export const DELIVERY_TAP_GUARD_MS = 800;
/** Same idea for buttons that open a screen (bell, Profile rows). */
export const SCREEN_TAP_GUARD_MS = 600;

/**
 * Returns `allow(key)`: true for the first call with a key, false for the same
 * key again within `windowMs`. A quick double tap pushed two copies of a
 * screen, so back looked dead on the first press. Keyed, so opening another
 * order (or another screen) right away still works.
 */
export function createTapGuard(windowMs: number, now: () => number = Date.now): (key: string) => boolean {
  const last = new Map<string, number>();
  return (key: string) => {
    const t = now();
    const prev = last.get(key);
    if (prev !== undefined && t - prev < windowMs) return false;
    last.set(key, t);
    return true;
  };
}

/** Where a notification (push tap or Inbox row) should take the rider. */
export type TapTarget =
  | { kind: "delivery"; orderId: string }
  | { kind: "home" }
  | { kind: "documents" }
  | { kind: "profile" }
  | null;

/**
 * Push types the backend sends a rider (notification.service.ts):
 *  - new_order {orderId}: the order is assigned to this rider, open it.
 *  - new_order_offer {orderIds}: answered on Home, where the request rings.
 *  - rider_approved: Home (the tabs check the approval themselves).
 *  - document_rejected: Documents, to upload it again.
 *  - profile_change_reviewed: Profile, where the change shows.
 * Anything else has no screen (null): the Inbox shows its full text instead.
 */
export function tapTarget(type: unknown, data: unknown): TapTarget {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  switch (type) {
    case "new_order": {
      const orderId = d.orderId;
      return typeof orderId === "string" && orderId ? { kind: "delivery", orderId } : { kind: "home" };
    }
    case "new_order_offer":
    case "rider_approved":
      return { kind: "home" };
    case "document_rejected":
      return { kind: "documents" };
    case "profile_change_reviewed":
      return { kind: "profile" };
    default:
      return null;
  }
}

/**
 * The OS keeps the last tapped notification as the "last response". A tap is
 * handled once: by the live listener, or by the cold-start replay, never both,
 * and never again after a logout and login in the same run.
 */
export function createTapDeduper(): { claim: (id: string | null | undefined) => boolean } {
  let lastId: string | null = null;
  return {
    claim(id) {
      if (!id || id === lastId) return false;
      lastId = id;
      return true;
    },
  };
}

/** Why the rider is on the login screen (`signedOut` param), or null. */
export function signedOutNotice(reason: unknown): { title: string; message: string } | null {
  const message = "Log in again to keep getting delivery requests.";
  if (reason === "expired") return { title: "You were signed out because your login is 30 days old.", message };
  if (reason === "elsewhere") {
    return { title: "You were signed out because this account was logged in on another phone.", message };
  }
  return null;
}

/** Country / trunk prefixes a pasted Indian mobile number can carry. */
const PHONE_PREFIXES = ["0091", "091", "91", "0"];

/**
 * Phone field: keep digits only, and on a paste such as "+91 98765 43210"
 * drop the prefix (the +91 is shown separately). A plain maxLength of 10
 * counted "+", spaces and dashes, so the paste was cut to an invalid number.
 * Any other extra digit is a stray key press on a full field: keep the first
 * 10, as maxLength did. Keeping the last 10 shifted the number left and the
 * OTP went to the wrong phone.
 */
export function cleanPhoneInput(text: string): string {
  const digits = text.replace(/\D/g, "");
  if (digits.length <= 10) return digits;
  for (const prefix of PHONE_PREFIXES) {
    if (digits.length === prefix.length + 10 && digits.startsWith(prefix)) return digits.slice(prefix.length);
  }
  return digits.slice(0, 10);
}

/**
 * A counter of "holds", released once each (a double release is ignored).
 * Used while the delivery screen waits for the server: several delivery
 * screens can be stacked, each with its own request.
 */
export function createHoldCounter(): { hold: () => () => void; held: () => boolean } {
  let count = 0;
  return {
    hold() {
      count += 1;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        count -= 1;
      };
    },
    held: () => count > 0,
  };
}

/**
 * Whether a notification tap may act while a delivery request (Mark
 * Delivered, OTP, pickup code, cash/QR) is in flight. Home and Profile close
 * the delivery screen, which would hide the server's answer; a delivery or
 * Documents opens on top and leaves it running underneath.
 */
export function tapAllowedDuringDeliveryRequest(target: TapTarget): boolean {
  return !!target && (target.kind === "delivery" || target.kind === "documents");
}
