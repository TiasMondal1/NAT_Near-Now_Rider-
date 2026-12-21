/**
 * Plain-Node checks for lib/navigationRules.ts: the double-tap guard used to
 * open screens (lib/navigation.ts openDelivery / openScreen), where each push
 * type takes the rider (push taps and Inbox rows), the once-per-tap rule for
 * the cold-start replay, the signed-out notice and the phone field cleanup.
 *
 *   node scripts/check-navigation.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanPhoneInput,
  createHoldCounter,
  createTapDeduper,
  createTapGuard,
  DELIVERY_TAP_GUARD_MS,
  signedOutNotice,
  tapAllowedDuringDeliveryRequest,
  tapTarget,
} from "../lib/navigationRules.ts";

test("a second tap on the same order inside the window is ignored", () => {
  let clock = 1_000;
  const allow = createTapGuard(DELIVERY_TAP_GUARD_MS, () => clock);
  assert.equal(allow("order-1"), true);
  clock += 100;
  assert.equal(allow("order-1"), false, "double tap");
  clock += DELIVERY_TAP_GUARD_MS;
  assert.equal(allow("order-1"), true, "a later tap opens it again (after going back)");
});

test("the guard is per key: another order opens at once", () => {
  let clock = 0;
  const allow = createTapGuard(800, () => clock);
  assert.equal(allow("a"), true);
  clock += 10;
  assert.equal(allow("b"), true);
  assert.equal(allow("a"), false);
});

test("a blocked tap does not extend the window", () => {
  let clock = 0;
  const allow = createTapGuard(800, () => clock);
  allow("a");
  clock = 700;
  assert.equal(allow("a"), false);
  clock = 801;
  assert.equal(allow("a"), true, "measured from the tap that went through");
});

test("new_order opens its delivery; without an orderId it falls back to Home", () => {
  assert.deepEqual(tapTarget("new_order", { orderId: "o1", type: "new_order" }), { kind: "delivery", orderId: "o1" });
  assert.deepEqual(tapTarget("new_order", {}), { kind: "home" });
  assert.deepEqual(tapTarget("new_order", { orderId: 42 }), { kind: "home" });
  assert.deepEqual(tapTarget("new_order", null), { kind: "home" });
});

test("each rider push type has its screen", () => {
  assert.deepEqual(tapTarget("new_order_offer", { orderIds: ["a"] }), { kind: "home" });
  assert.deepEqual(tapTarget("rider_approved", { riderId: "r" }), { kind: "home" });
  assert.deepEqual(tapTarget("document_rejected", { riderId: "r" }), { kind: "documents" });
  assert.deepEqual(tapTarget("profile_change_reviewed", { riderId: "r" }), { kind: "profile" });
});

test("unknown or missing types have no screen (the Inbox shows the full text)", () => {
  assert.equal(tapTarget("something_new", {}), null);
  assert.equal(tapTarget(undefined, undefined), null);
  assert.equal(tapTarget(null, "not an object"), null);
});

test("a tap is handled once: listener and cold-start replay never both", () => {
  const taps = createTapDeduper();
  assert.equal(taps.claim("n1"), true, "live listener");
  assert.equal(taps.claim("n1"), false, "replay of the same last response");
  assert.equal(taps.claim("n2"), true, "a new tap");
  assert.equal(taps.claim("n2"), false, "after logout and login in the same run");
});

test("a response without an id is not handled", () => {
  const taps = createTapDeduper();
  assert.equal(taps.claim(undefined), false);
  assert.equal(taps.claim(null), false);
  assert.equal(taps.claim(""), false);
});

test("signed-out notice says why, only for known reasons", () => {
  assert.match(signedOutNotice("expired")?.title ?? "", /30 days/);
  assert.match(signedOutNotice("elsewhere")?.title ?? "", /another phone/);
  assert.match(signedOutNotice("expired")?.message ?? "", /delivery requests/);
  assert.equal(signedOutNotice(undefined), null);
  assert.equal(signedOutNotice("other"), null);
  assert.equal(signedOutNotice(["expired"]), null);
});

test("phone field keeps 10 digits, also from a pasted +91 number", () => {
  assert.equal(cleanPhoneInput("98765 43210"), "9876543210");
  assert.equal(cleanPhoneInput("+91 98765 43210"), "9876543210");
  assert.equal(cleanPhoneInput("+91-98765-43210"), "9876543210");
  assert.equal(cleanPhoneInput("98765"), "98765");
  assert.equal(cleanPhoneInput("(+#*)"), "");
  assert.equal(cleanPhoneInput("919876543210"), "9876543210");
  assert.equal(cleanPhoneInput("09876543210"), "9876543210");
  assert.equal(cleanPhoneInput("0091 98765 43210"), "9876543210");
});

test("an 11th digit typed on a full phone field is dropped, not shifted in", () => {
  assert.equal(cleanPhoneInput("98765432101"), "9876543210");
  assert.equal(cleanPhoneInput("9187654321" + "5"), "9187654321", "11 digits starting 91 is not a +91 paste");
  assert.equal(cleanPhoneInput("987654321012"), "9876543210", "12 digits not starting 91");
});

test("a delivery request in flight holds Home/Profile taps, not deliveries", () => {
  const { hold, held } = createHoldCounter();
  assert.equal(held(), false);
  const releaseA = hold();
  const releaseB = hold();
  releaseA();
  releaseA();
  assert.equal(held(), true, "a double release does not drop another screen's hold");
  releaseB();
  assert.equal(held(), false);

  assert.equal(tapAllowedDuringDeliveryRequest({ kind: "delivery", orderId: "o1" }), true);
  assert.equal(tapAllowedDuringDeliveryRequest({ kind: "documents" }), true);
  assert.equal(tapAllowedDuringDeliveryRequest({ kind: "home" }), false);
  assert.equal(tapAllowedDuringDeliveryRequest({ kind: "profile" }), false);
  assert.equal(tapAllowedDuringDeliveryRequest(null), false);
});

test("each order gets its own delivery screen; the splash stays the first route (app/_layout.tsx)", async () => {
  // router.navigate to /delivery/[orderId] reuses the top screen when the route
  // has no id, which would swap order B under order A's screen state.
  const { readFile } = await import("node:fs/promises");
  const layout = await readFile(new URL("../app/_layout.tsx", import.meta.url), "utf8");
  const delivery = layout.search(/<Stack\.Screen name="delivery\/\[orderId\]" dangerouslySingular \/>/);
  const index = layout.search(/<Stack\.Screen name="index" \/>/);
  assert.ok(delivery > 0, "delivery/[orderId] has no dangerouslySingular id");
  assert.ok(index > 0 && index < delivery, "index must be listed before the delivery screen");
});
