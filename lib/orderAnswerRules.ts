/**
 * What a rider's order action (accept an offer, pickup code, delivery OTP,
 * mark delivered, cash/QR) really did when the answer was not a clean
 * success. No React Native imports, so scripts/check-order-answers.mjs tests
 * it in plain Node.
 *
 * The shopkeeper's rule (near-now-store_owner a1cf6de, IncomingOrderAlertHost
 * and lib/orders alreadyAnswered): these POSTs are never re-sent on their own,
 * and "no answer" does not mean "failed". The server keeps working after the
 * app stops waiting, so the screen reads the order back before it says
 * anything. Before, a lost answer to an accept that went through showed
 * "Failed to accept order", and the rider's second tap got "Too slow!" for
 * their own order.
 */
import { isUnsureFailure } from "./requestPolicy";

export type AcceptOutcome =
  /** The order is this rider's now (the answer was lost, or a repeat was refused). */
  | "accepted"
  /** Another rider won it. */
  | "taken"
  /** The rider may not accept right now (offline, suspended, already busy). */
  | "not_eligible"
  /** Cancelled or the offer expired. */
  | "gone"
  /** No answer, and the read-back could not show the order as ours. */
  | "unsure"
  /** Any other refusal or server error. */
  | "error";

/**
 * Decide after a failed accept POST. `activeOrderId` is the rider's active
 * order read right after the failure: a string, null for none, or undefined
 * when that read failed too.
 */
export function acceptOutcome(err: unknown, activeOrderId: string | null | undefined, offerOrderId: string): AcceptOutcome {
  // Checked first: a repeat accept of an order the first (lost) accept already
  // gave this rider comes back as already_taken or driver_not_eligible.
  if (activeOrderId && activeOrderId === offerOrderId) return "accepted";
  const result = (err as { result?: unknown } | null)?.result;
  if (result === "already_taken") return "taken";
  if (result === "driver_not_eligible") return "not_eligible";
  if (result === "order_not_available" || result === "offer_not_found") return "gone";
  if (isUnsureFailure(err)) return "unsure";
  return "error";
}

/** Statuses that mean the order has been delivered. */
export function isDeliveredStatus(status: unknown): boolean {
  return status === "order_delivered" || status === "completed" || status === "delivered";
}

/**
 * Whether a failed delivery-step POST is worth a read-back of the order
 * before showing an error: no answer at all, or a 5xx (the step may have been
 * saved before something after it failed). A 4xx is the server's real answer
 * ("Incorrect code", "must be picked up first"); a repeat of a step that
 * already went through is answered 200 already_done by the backend, so it
 * needs no special case. A 429 keeps its own countdown.
 */
export function shouldReadBack(err: unknown): boolean {
  if (isUnsureFailure(err)) return true;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 500;
}

/** The words for a delivery step whose answer never came and whose read-back did not show it done. */
export function unconfirmedStepMessage(step: "delivered" | "pickup" | "otp" | "cash" | "qr"): string {
  switch (step) {
    case "delivered":
      return "Couldn't confirm the delivery was recorded. Check your internet and tap Mark Delivered again.";
    case "pickup":
      return "Couldn't confirm the code. Check your internet and tap Verify again.";
    case "otp":
      return "Couldn't confirm the OTP. Check your internet and tap Verify again.";
    case "cash":
      return "Couldn't confirm the cash was recorded. Check your internet and try again.";
    case "qr":
      return "Couldn't load the QR. Check your internet and try again.";
  }
}
