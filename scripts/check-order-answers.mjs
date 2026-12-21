/**
 * Plain-Node checks for lib/orderAnswerRules.ts: what an accept or delivery
 * step really did when its answer was lost or refused, decided from the
 * order read back afterwards.
 *
 *   node scripts/check-order-answers.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import "./ts-resolve-hooks.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

// Loaded after the resolve hook: the module imports ./requestPolicy without an extension.
const { acceptOutcome, isDeliveredStatus, shouldReadBack, unconfirmedStepMessage } = await import(
  "../lib/orderAnswerRules.ts"
);

const timeout = () => Object.assign(new Error("No answer"), { code: "TIMEOUT" });
const network = () => Object.assign(new Error("No connection"), { code: "NETWORK" });
const http = (status, body = {}) => Object.assign(new Error(body.error ?? "Request failed"), { ...body, status });

test("a lost answer to an accept that went through is a success", () => {
  assert.equal(acceptOutcome(timeout(), "order-1", "order-1"), "accepted");
  assert.equal(acceptOutcome(network(), "order-1", "order-1"), "accepted");
});

test("a repeat accept refused for the rider's own order is a success, not 'Too slow!'", () => {
  assert.equal(acceptOutcome(http(409, { result: "already_taken" }), "order-1", "order-1"), "accepted");
  assert.equal(acceptOutcome(http(403, { result: "driver_not_eligible" }), "order-1", "order-1"), "accepted");
});

test("no answer and the order is not ours (or the read failed): unsure", () => {
  assert.equal(acceptOutcome(timeout(), null, "order-1"), "unsure");
  assert.equal(acceptOutcome(timeout(), undefined, "order-1"), "unsure");
  assert.equal(acceptOutcome(timeout(), "order-2", "order-1"), "unsure");
});

test("the server's real answers keep their meaning", () => {
  assert.equal(acceptOutcome(http(409, { result: "already_taken" }), null, "o"), "taken");
  assert.equal(acceptOutcome(http(409, { result: "already_taken" }), undefined, "o"), "taken");
  assert.equal(acceptOutcome(http(403, { result: "driver_not_eligible" }), null, "o"), "not_eligible");
  assert.equal(acceptOutcome(http(410, { result: "order_not_available" }), null, "o"), "gone");
  assert.equal(acceptOutcome(http(404, { result: "offer_not_found" }), null, "o"), "gone");
  assert.equal(acceptOutcome(http(500, { error: "Could not accept" }), null, "o"), "error");
  assert.equal(acceptOutcome(http(403, { error: "Go online to accept orders." }), null, "o"), "error");
});

test("delivered statuses", () => {
  assert.equal(isDeliveredStatus("order_delivered"), true);
  assert.equal(isDeliveredStatus("completed"), true);
  assert.equal(isDeliveredStatus("order_picked_up"), false);
  assert.equal(isDeliveredStatus(undefined), false);
});

test("read-back before an error: no answer or a 5xx; a 4xx is the server's real answer", () => {
  assert.equal(shouldReadBack(timeout()), true);
  assert.equal(shouldReadBack(network()), true);
  assert.equal(shouldReadBack(http(500)), true);
  assert.equal(shouldReadBack(http(502, { error: "Could not create the UPI QR right now" })), true);
  assert.equal(shouldReadBack(http(400, { error: "Incorrect code. Try again." })), false);
  assert.equal(shouldReadBack(http(429, { error: "Too many tries" })), false, "429 keeps its countdown");
  assert.equal(shouldReadBack(http(401)), false, "the login re-check owns a 401");
});

test("every step has words for an unconfirmed answer", () => {
  for (const step of ["delivered", "pickup", "otp", "cash", "qr"]) {
    assert.ok(unconfirmedStepMessage(step).length > 10);
  }
});
