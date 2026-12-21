/**
 * Plain-Node checks for the forms and screen-state rules: the Profile edit
 * form seeding (lib/profileEdit.ts, ported from the shopkeeper's
 * __tests__/profile-settingsFixes.test.tsx "Profile edit form keeps a pending
 * change"), photo downscale and the interrupted-pick marker
 * (lib/photoRules.ts, from __tests__/kyc-docsFixes.test.tsx), the signup
 * failure outcomes and draft (lib/signupRules.ts, from
 * __tests__/signupFixes.test.tsx), item quantities (lib/orderText.ts) and the
 * Earnings midnight timer (lib/earnings.ts msToNextDay).
 *
 *   node scripts/check-forms.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import "./ts-resolve-hooks.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const {
  editFormSeed,
  formIsDirty,
  isNoChangesAnswer,
  patchMatchesPending,
  pendingIdentityChanges,
  reseedValue,
  samePendingIdentity,
} = await import("../lib/profileEdit.ts");
const {
  INTERRUPTED_PICK_MESSAGE,
  isFreshPickMarker,
  MAX_UPLOAD_PHOTO_DIMENSION,
  parsePickMarker,
  photoResize,
  PICK_MARKER_MAX_AGE_MS,
} = await import("../lib/photoRules.ts");
const {
  classifySignupFailure,
  draftHasContent,
  needsPhoneReverify,
  parseSignupDraft,
  SIGNUP_DRAFT_MAX_AGE_MS,
  SIGNUP_REVERIFY_COPY,
} = await import("../lib/signupRules.ts");
const { quantityText } = await import("../lib/orderText.ts");
const { msToNextDay } = await import("../lib/earnings.ts");

const APPROVED = { name: "Ravi Kumar", email: "ravi@example.com", address: "12 MG Road" };
const request = (changes) => ({
  id: "req-1",
  changes: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { old: null, new: v }])),
});

test("profile edit: a pending value seeds the form instead of the approved one", () => {
  const pending = request({ name: "Ravi K", upi_id: "ravi@upi" });
  assert.deepEqual(editFormSeed(APPROVED, pending), { name: "Ravi K", email: "ravi@example.com", address: "12 MG Road" });
  assert.deepEqual(editFormSeed(APPROVED, null), APPROVED);
  assert.deepEqual(editFormSeed(null, null), { name: "", email: "", address: "" });
  // upi_id belongs to Billing: never one of Profile's fields.
  assert.deepEqual(pendingIdentityChanges(pending), { name: "Ravi K" });
  assert.deepEqual(pendingIdentityChanges(request({ email: "   " })), {});
});

test("profile edit: a decision mid-edit moves only untouched fields", () => {
  const from = editFormSeed(APPROVED, request({ name: "Ravi K" }));
  // Rejected: the approved name comes back.
  const to = editFormSeed(APPROVED, null);
  assert.equal(reseedValue("Ravi K", from.name, to.name), "Ravi Kumar");
  assert.equal(reseedValue("  Ravi K ", from.name, to.name), "Ravi Kumar");
  // Her own typing stays.
  assert.equal(reseedValue("Ravi Kumar Singh", from.name, to.name), "Ravi Kumar Singh");
  assert.equal(samePendingIdentity(request({ name: "A" }), request({ name: "A", upi_id: "x@y" })), true);
  assert.equal(samePendingIdentity(request({ name: "A" }), request({ name: "B" })), false);
  assert.equal(samePendingIdentity(null, null), true);
});

test("profile edit: dirty check and a Save identical to the pending request", () => {
  const seed = editFormSeed(APPROVED, null);
  assert.equal(formIsDirty({ ...seed }, seed), false);
  assert.equal(formIsDirty({ ...seed, address: "13 MG Road" }, seed), true);
  assert.equal(formIsDirty({ ...seed, address: "13 MG Road" }, null), false);
  assert.equal(patchMatchesPending({ name: "Ravi K" }, { name: "Ravi K" }), true);
  assert.equal(patchMatchesPending({ name: "Ravi K", address: "1 Road" }, { name: "Ravi K" }), false);
  assert.equal(patchMatchesPending({}, {}), false);
});

test("profile edit: the backend's 400 'No changes' is not an error", () => {
  assert.equal(isNoChangesAnswer({ status: 400, error: "No changes to submit" }), true);
  assert.equal(isNoChangesAnswer({ status: 400, message: "no changes detected" }), true);
  assert.equal(isNoChangesAnswer({ status: 400, error: "Invalid email" }), false);
  assert.equal(isNoChangesAnswer({ status: 500, error: "No changes" }), false);
  assert.equal(isNoChangesAnswer(null), false);
});

test("photos: the longest side is capped at 1600 px; unknown sizes are left alone", () => {
  assert.equal(MAX_UPLOAD_PHOTO_DIMENSION, 1600);
  assert.deepEqual(photoResize(4000, 3000), { width: 1600 });
  assert.deepEqual(photoResize(3000, 4000), { height: 1600 });
  assert.deepEqual(photoResize(4000, 4000), { width: 1600 });
  assert.equal(photoResize(1600, 1200), null);
  assert.equal(photoResize(undefined, 3000), null);
  assert.equal(photoResize(0, 0), null);
  assert.deepEqual(photoResize(2000, 1000, 1024), { width: 1024 });
});

test("interrupted pick: only this picker's recent marker counts", () => {
  const now = 1_000_000_000;
  const marker = parsePickMarker(JSON.stringify({ picker: "documents", key: "pan_front", at: now - 60_000 }));
  assert.deepEqual(marker, { picker: "documents", key: "pan_front", at: now - 60_000 });
  assert.equal(isFreshPickMarker(marker, "documents", now), true);
  assert.equal(isFreshPickMarker(marker, "billing", now), false);
  assert.equal(isFreshPickMarker(marker, "documents", now - 60_000 + PICK_MARKER_MAX_AGE_MS + 1), false);
  assert.equal(isFreshPickMarker(null, "documents", now), false);
  assert.equal(parsePickMarker(null), null);
  assert.equal(parsePickMarker("not json"), null);
  assert.equal(parsePickMarker(JSON.stringify({ picker: "documents" })), null);
  assert.match(INTERRUPTED_PICK_MESSAGE, /add it again/);
});

test("signup: an unknown outcome is never answered with another submit", () => {
  const timeout = Object.assign(new Error("No answer"), { code: "TIMEOUT" });
  assert.equal(classifySignupFailure(timeout), "unknown");
  assert.equal(classifySignupFailure(new Error("Network request failed")), "unknown");
  assert.equal(classifySignupFailure({ status: 502 }), "unknown");
  assert.equal(classifySignupFailure({ status: 403 }), "expired");
  assert.equal(classifySignupFailure({ status: 401 }), "expired");
  assert.equal(classifySignupFailure({ status: 409 }), "already_registered");
  assert.equal(classifySignupFailure({ status: 400, error: "Invalid email" }), "rejected");
  assert.equal(needsPhoneReverify("unknown"), true);
  assert.equal(needsPhoneReverify("rejected"), false);
  for (const kind of ["unknown", "expired", "already_registered"]) {
    assert.ok(SIGNUP_REVERIFY_COPY[kind].title && SIGNUP_REVERIFY_COPY[kind].message);
  }
});

test("signup draft: restored only for the same phone and while recent", () => {
  const now = 2_000_000_000;
  const raw = JSON.stringify({
    phone: "+919876543210",
    name: "Ravi",
    email: "",
    address: "12 MG Road",
    vehicleType: "bike",
    savedAt: now - 5 * 60_000,
  });
  const draft = parseSignupDraft(raw, "+919876543210", now);
  assert.equal(draft?.name, "Ravi");
  assert.equal(draft?.vehicleType, "bike");
  // The OTP screen may hand over the number without the +.
  assert.equal(parseSignupDraft(raw, "919876543210", now)?.name, "Ravi");
  assert.equal(parseSignupDraft(raw, "+919999999999", now), null);
  assert.equal(parseSignupDraft(raw, "+919876543210", now + SIGNUP_DRAFT_MAX_AGE_MS), null);
  assert.equal(parseSignupDraft("{", "+919876543210", now), null);
  assert.equal(parseSignupDraft(null, "+919876543210", now), null);
  assert.equal(parseSignupDraft(raw, "", now), null);
  assert.equal(draftHasContent({ name: " ", email: "", address: "", vehicleType: null }), false);
  assert.equal(draftHasContent({ name: "", email: "", address: "", vehicleType: "cycle" }), true);
});

test("item quantities read as '2 × 500 ml'", () => {
  assert.equal(quantityText({ quantity: 2, unit: "500 ml" }), "2 \u00D7 500 ml");
  assert.equal(quantityText({ quantity: 1, unit: "1kg" }), "1 \u00D7 1kg");
  assert.equal(quantityText({ quantity: 0.35, unit: "kg" }), "0.35 kg");
  assert.equal(quantityText({ quantity: 3, unit: "pcs" }), "3 pcs");
  assert.equal(quantityText({ quantity: 3, unit: null }), "3");
  assert.equal(quantityText({ quantity: 3, unit: "  " }), "3");
});

test("earnings: the midnight timer fires at the next local midnight", () => {
  const evening = new Date(2026, 11, 18, 23, 59, 0).getTime();
  assert.equal(msToNextDay(evening), 60_000);
  const morning = new Date(2026, 11, 18, 6, 0, 0).getTime();
  assert.equal(msToNextDay(morning), 18 * 60 * 60 * 1000);
  // Never a zero-delay loop right at midnight.
  assert.ok(msToNextDay(new Date(2026, 11, 19, 0, 0, 0).getTime()) >= 1_000);
});
