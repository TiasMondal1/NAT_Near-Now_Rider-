/**
 * Plain-Node checks for the delivery-request alerts: lib/offerAlertRules.ts
 * (push parsing, in-app sounds, the ring's content, answers from the ring,
 * the background push) and lib/offerRingHandoff.ts (in-app ring vs. the
 * ringing notification). Ported from the shopkeeper app's
 * lockScreenAlertPayload, orderAlertRules, backgroundNewOrder, alertsFixes
 * and pushSoundInApp tests.
 *
 *   node scripts/check-offer-alerts.mjs
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 23.6+).
 */
import "./ts-resolve-hooks.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

const rules = await import("../lib/offerAlertRules.ts");
const { createOfferRingHandoff, FRONT_SETTLE_MS } = await import("../lib/offerRingHandoff.ts");
const {
  buildOfferRingNotification,
  findPushText,
  findPushType,
  FULL_SCREEN_ACTION_ID,
  handleBackgroundOfferPush,
  isOfferPush,
  isReplaceableOfferBanner,
  mergeIgnoredOffer,
  OFFER_CARD_ACTIVITY,
  OFFER_RING_CHANNEL_ID,
  OFFER_RING_TIMEOUT_MS,
  OFFER_TAP_TTL_MS,
  offerRingFor,
  pushHasVisibleText,
  pushPlaysSoundInApp,
  readOfferAlertPress,
  resolveOfferTap,
} = rules;

const C = { categoryCall: "call", importanceHigh: 4, visibilityPublic: 1 };

// ─── Push parsing ────────────────────────────────────────────────────────────

test("a data-only offer push is recognised, and its text is read from inside the packed body", () => {
  const data = { body: JSON.stringify({ type: "new_order_offer", title: "T", body: "B" }) };
  assert.equal(findPushType({ data }), "new_order_offer");
  assert.equal(isOfferPush({ data }), true);
  assert.equal(findPushText({ data }, "title"), "T");
  assert.equal(findPushText({ data }, "body"), "B");
});

test("the packed JSON string itself is never used as the text", () => {
  const data = { body: JSON.stringify({ type: "new_order_offer", title: "Only a title" }) };
  assert.equal(findPushText({ data }, "body"), null);
  assert.equal(findPushText({ data: { body: "{not json" } }, "body"), "{not json");
});

test("an ordinary push's type and text are still read", () => {
  const n = { notification: { request: { content: { title: "New order", body: "2 stores", data: { type: "new_order_offer" } } } } };
  assert.equal(findPushType(n), "new_order_offer");
  assert.equal(findPushText(n, "title"), "New order");
  assert.equal(findPushText(n, "body"), "2 stores");
  assert.equal(findPushType({ data: { type: "rider_approved" } }), "rider_approved");
  assert.equal(findPushType({ data: {} }), null);
});

test("a tap (response with actionIdentifier) and other types are not offer pushes", () => {
  assert.equal(isOfferPush({ actionIdentifier: "default", notification: { data: { type: "new_order_offer" } } }), false);
  assert.equal(isOfferPush({ data: { type: "new_order" } }), false);
  assert.equal(isOfferPush({ data: { type: "rider_approved" } }), false);
  assert.equal(isOfferPush(null), false);
});

test("only work chimes in the app: requests ring there anyway, news is silent", () => {
  assert.equal(pushPlaysSoundInApp("new_order"), true);
  assert.equal(pushPlaysSoundInApp(undefined), true);
  assert.equal(pushPlaysSoundInApp("something_new"), true);
  for (const type of ["new_order_offer", "rider_approved", "document_rejected", "profile_change_reviewed"]) {
    assert.equal(pushPlaysSoundInApp(type), false, type);
  }
});

test("a data-only push has no visible text, so it gets no empty banner", () => {
  assert.equal(pushHasVisibleText({ request: { content: { title: null, body: null, data: { body: "{}" } } } }), false);
  assert.equal(pushHasVisibleText({ request: { content: { title: " ", body: "" } } }), false);
  assert.equal(pushHasVisibleText({ request: { content: { title: "New order", body: null } } }), true);
});

test("the ring replaces plain offer banners; demo banners only for the app's own hand-off", () => {
  assert.equal(isReplaceableOfferBanner({ type: "new_order_offer" }), true);
  assert.equal(isReplaceableOfferBanner({ type: "new_order_offer", demo: true }), false);
  assert.equal(isReplaceableOfferBanner({ type: "new_order_offer", demo: true }, true), true);
  assert.equal(isReplaceableOfferBanner({ type: "new_order" }, true), false);
  assert.equal(isReplaceableOfferBanner({ body: JSON.stringify({ type: "new_order_offer" }) }), true);
});

// ─── The ring ────────────────────────────────────────────────────────────────

const offer = (id, extra = {}) => ({ offer_id: id, order_id: `order-${id}`, order_code: `C${id}`, ...extra });

test("one offer: its code, pickup, distance and amount, with Accept / Ignore", () => {
  const ring = offerRingFor([offer("1", { total_amount: 249.6, stores: [{ name: "Fresh Mart" }], store_count: 1, distance: "1.2 km" })]);
  assert.equal(ring.title, "New delivery request #C1");
  assert.equal(ring.body, "Fresh Mart · 1.2 km away · ₹250 · Accept or ignore");
  assert.deepEqual(ring.data, { offer_id: "1", order_id: "order-1" });
  const n = buildOfferRingNotification(ring, C, "#16A34A");
  assert.deepEqual(n.android.actions.map((a) => a.pressAction.id), ["accept", "ignore"]);
  // Accept opens the app (through the unlock); Ignore is answered in the background.
  assert.equal(n.android.actions[0].pressAction.launchActivity, "default");
  assert.equal(n.android.actions[1].pressAction.launchActivity, undefined);
  assert.equal(n.data.offer_id, "1");
  assert.equal(n.data.type, "new_order_offer");
});

test("several offers → one ring, no buttons", () => {
  const ring = offerRingFor([offer("1", { store_count: 2 }), offer("2")]);
  assert.equal(ring.title, "2 new delivery requests");
  assert.equal(ring.body, "#C1, #C2 · Tap to open");
  assert.equal(ring.data, undefined);
  assert.equal(buildOfferRingNotification(ring, C, "#000").android.actions, undefined);
  assert.equal(offerRingFor([]), null);
});

test("the ring is incoming-call style and opens the lock-screen card, never the app", () => {
  const n = buildOfferRingNotification(offerRingFor([offer("1")]), C, "#16A34A");
  assert.equal(n.android.fullScreenAction.launchActivity, OFFER_CARD_ACTIVITY);
  assert.notEqual(n.android.fullScreenAction.launchActivity, "default");
  assert.equal(n.android.fullScreenAction.id, FULL_SCREEN_ACTION_ID);
  assert.equal(n.android.timeoutAfter, OFFER_RING_TIMEOUT_MS);
  assert.equal(n.android.ongoing, true);
  assert.equal(n.android.autoCancel, false);
  assert.equal(n.android.loopSound, true);
  assert.equal(n.android.sound, "order_chime");
  assert.equal(n.android.category, "call");
  assert.equal(n.android.lightUpScreen, true);
  // OrderAlertActivity.findRing looks for this prefix.
  assert.ok(n.android.channelId.startsWith("orders_ring"));
  assert.equal(n.android.channelId, OFFER_RING_CHANNEL_ID);
});

test("a push-raised ring (no offer id) has no buttons", () => {
  const n = buildOfferRingNotification({ id: "offer-ring-push", title: "T", body: "B" }, C, "#000");
  assert.equal(n.android.actions, undefined);
});

// ─── Presses on the ring ─────────────────────────────────────────────────────

test("Android opening the lock-screen card by itself does not stop the ring", () => {
  assert.equal(readOfferAlertPress({ notification: { id: "offer-ring-1" }, pressAction: { id: FULL_SCREEN_ACTION_ID } }), null);
});

test("an ordinary press stops the ring and parks the tap for its offer", () => {
  const press = readOfferAlertPress(
    { notification: { id: "offer-ring-1", data: { offer_id: "1" } }, pressAction: { id: "accept" } },
    1000
  );
  assert.deepEqual(press, { notificationId: "offer-ring-1", tap: { action: "accept", offerId: "1", at: 1000 } });
  assert.equal(readOfferAlertPress({ notification: { id: "x", data: {} }, pressAction: { id: "default" } }).tap.action, "open");
  assert.equal(readOfferAlertPress({ notification: { id: "x", data: { offer_id: "2" } }, pressAction: { id: "ignore" } }).tap.action, "ignore");
});

test("resolveOfferTap answers only the offer that rang", () => {
  const offers = [offer("first"), offer("rang")];
  const none = new Set();
  const tap = (action, offerId, at = 1000) => ({ action, offerId, at });
  assert.deepEqual(resolveOfferTap(tap("open", "rang"), offers, none, 1000), { kind: "drop", reason: "open" });
  assert.deepEqual(resolveOfferTap(tap("accept", null), offers, none, 1000), { kind: "drop", reason: "no-offer-id" });
  // Applies to its own offer even when another is first.
  assert.equal(resolveOfferTap(tap("accept", "rang"), offers, none, 1000).offer.offer_id, "rang");
  // Not loaded yet (the app just opened): waits while fresh, dropped after the TTL.
  assert.deepEqual(resolveOfferTap(tap("accept", "later"), [], none, 1000 + OFFER_TAP_TTL_MS), { kind: "wait" });
  assert.deepEqual(resolveOfferTap(tap("accept", "later"), [], none, 1001 + OFFER_TAP_TTL_MS), { kind: "drop", reason: "expired" });
  // Found once the list loads after a restart.
  assert.equal(resolveOfferTap(tap("accept", "later"), [offer("later")], none, 2000).kind, "apply");
  // Dropped at once when the server no longer has it.
  assert.deepEqual(resolveOfferTap(tap("accept", "rang"), [offer("first")], new Set(["rang"]), 2000), { kind: "drop", reason: "gone" });
  // Never applies to a different offer.
  assert.notEqual(resolveOfferTap(tap("accept", "missing"), offers, none, 1000).kind, "apply");
});

test("Ignore from the ring adds to the stored list without losing what is there", () => {
  assert.equal(mergeIgnoredOffer(null, "a"), '["a"]');
  assert.equal(mergeIgnoredOffer('["x","a"]', "a"), '["x","a"]');
  assert.equal(mergeIgnoredOffer('["x"]', "a"), '["x","a"]');
  assert.equal(mergeIgnoredOffer("garbage", "a"), '["a"]');
});

// ─── Background push ─────────────────────────────────────────────────────────

function fakeDeps(over = {}) {
  const calls = { shown: [], dismissed: 0, logs: [] };
  const deps = {
    available: true,
    appState: () => "background",
    ringAlreadyUp: async () => false,
    showRing: async (p) => {
      calls.shown.push(p);
      return p.id;
    },
    isShown: async () => true,
    dismissOfferBanners: async () => {
      calls.dismissed += 1;
    },
    log: (m) => calls.logs.push(m),
    ...over,
  };
  return { deps, calls };
}
const offerPush = { data: { body: JSON.stringify({ type: "new_order_offer", title: "New order request", body: "2 stores" }) } };

test("rings for a data-only offer push and removes the banner once the ring is on screen", async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await handleBackgroundOfferPush(offerPush, deps), "ring-shown");
  assert.equal(calls.shown[0].title, "New order request");
  assert.equal(calls.shown[0].body, "2 stores");
  assert.equal(calls.shown[0].data, undefined);
  assert.equal(calls.dismissed, 1);
});

test("keeps the banner when the ring could not be posted", async () => {
  const { deps, calls } = fakeDeps({ showRing: async () => null });
  assert.equal(await handleBackgroundOfferPush(offerPush, deps), "banner-kept");
  assert.equal(calls.dismissed, 0);
});

test("keeps the banner when the ring was posted but is not on screen", async () => {
  const { deps, calls } = fakeDeps({ isShown: async () => false });
  assert.equal(await handleBackgroundOfferPush(offerPush, deps), "banner-kept");
  assert.equal(calls.dismissed, 0);
  assert.match(calls.logs.join("\n"), /NOT on screen; banner kept/);
});

test("does nothing for other pushes, an open app, or a build without the ring", async () => {
  for (const [data, over] of [
    [{ data: { type: "rider_approved" } }, {}],
    [offerPush, { appState: () => "active" }],
    [offerPush, { available: false }],
    [{ ...offerPush, actionIdentifier: "default" }, {}],
  ]) {
    const { deps, calls } = fakeDeps(over);
    assert.equal(await handleBackgroundOfferPush(data, deps), "skipped");
    assert.equal(calls.shown.length, 0);
    assert.equal(calls.dismissed, 0);
  }
});

test("no second ring when the app already rings for its offers", async () => {
  const { deps, calls } = fakeDeps({ ringAlreadyUp: async () => true });
  assert.equal(await handleBackgroundOfferPush(offerPush, deps), "ring-shown");
  assert.equal(calls.shown.length, 0);
});

// ─── Hand-off between the in-app ring and the ringing notification ───────────

function harness({ lockScreen = true, state = "active" } = {}) {
  const log = [];
  const timers = new Map();
  let nextTimer = 1;
  const env = {
    state,
    log,
    raised: [],
    // What the next raises resolve to (false: the ring did not reach the screen).
    raiseShows: true,
    flush() {
      const due = [...timers.values()];
      timers.clear();
      due.forEach((t) => t());
    },
    pendingTimers: () => timers.size,
  };
  const handoff = createOfferRingHandoff({
    lockScreen,
    appState: () => env.state,
    startInApp: () => log.push("in-app start"),
    stopInApp: () => log.push("in-app stop"),
    raise: (list) => {
      env.raised.push(list.map((o) => o.offer_id));
      log.push(`raise ${list.map((o) => o.offer_id).join(",")}`);
      return Promise.resolve(env.raiseShows);
    },
    cancel: () => log.push("cancel"),
    setTimer: (run, ms) => {
      assert.equal(ms, FRONT_SETTLE_MS);
      const id = nextTimer++;
      timers.set(id, run);
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });
  env.go = (s) => {
    env.state = s;
    handoff.appStateChanged(s);
  };
  return { handoff, env };
}

test("rings on the lock screen when the screen turns off with an offer up, and stops once it is gone", () => {
  const { handoff, env } = harness();
  handoff.update([offer("1")]);
  assert.deepEqual(env.log, ["cancel", "in-app start"]);
  env.log.length = 0;
  env.go("background");
  assert.deepEqual(env.log, ["in-app stop", "raise 1"]);
  env.log.length = 0;
  handoff.update([]);
  assert.deepEqual(env.log, ["cancel"]);
  assert.equal(handoff.ringCovers(), null);
});

test("a split-second return to the front keeps the lock-screen ring; staying 1.5 s swaps it", () => {
  const { handoff, env } = harness();
  handoff.update([offer("1")]);
  env.go("background");
  env.log.length = 0;
  // The phone flashes the app forward behind the lock screen and back.
  env.go("active");
  env.go("background");
  assert.equal(env.pendingTimers(), 0);
  assert.deepEqual(env.log, []);
  // Now it really comes back and stays.
  env.go("active");
  assert.deepEqual(env.log, []);
  env.flush();
  assert.deepEqual(env.log, ["cancel", "in-app start"]);
});

test("does not swap to the in-app ring if the app left again before the settle time", () => {
  const { handoff, env } = harness();
  handoff.update([offer("1")]);
  env.go("background");
  env.go("active");
  env.state = "background"; // left without the change event reaching us yet
  env.log.length = 0;
  env.flush();
  assert.deepEqual(env.log, []);
});

test("a new offer in the background replaces the ring and covers every waiting one, minus offers the same poll dropped", () => {
  const { handoff, env } = harness({ state: "background" });
  handoff.update([offer("1"), offer("2")]);
  assert.deepEqual(env.raised, [["1", "2"]]);
  handoff.update([offer("2"), offer("3")]);
  assert.deepEqual(env.raised, [["1", "2"], ["2", "3"]]);
  // The same offers again (every poll): no re-raise.
  handoff.update([offer("2"), offer("3")]);
  assert.equal(env.raised.length, 2);
});

test("an offer leaving a several-offer ring keeps it until none is waiting", () => {
  const { handoff, env } = harness({ state: "background" });
  handoff.update([offer("1"), offer("2")]);
  env.log.length = 0;
  handoff.update([offer("2")]);
  assert.deepEqual(env.log, []);
  assert.deepEqual(handoff.ringCovers(), ["2"]);
  handoff.update([]);
  assert.deepEqual(env.log, ["cancel"]);
});

test("the two rings never play together, and leaving Home silences both", () => {
  const { handoff, env } = harness();
  handoff.update([offer("1")]);
  env.go("background");
  env.go("active");
  env.flush();
  let inApp = false;
  let ring = false;
  for (const line of env.log) {
    if (line === "in-app start") inApp = true;
    if (line === "in-app stop") inApp = false;
    if (line.startsWith("raise")) ring = true;
    if (line === "cancel") ring = false;
    assert.ok(!(inApp && ring), `both rings at "${line}": ${env.log.join(" | ")}`);
  }
  env.log.length = 0;
  handoff.dispose();
  assert.deepEqual(env.log, ["in-app stop", "cancel"]);
});

test("back in front with nothing waiting removes a ring left from a push", () => {
  const { handoff, env } = harness({ state: "background" });
  handoff.update([]);
  env.go("active");
  assert.deepEqual(env.log, ["cancel"]);
});

test("without the ringing notification the in-app ring runs whenever offers wait (old behaviour)", () => {
  const { handoff, env } = harness({ lockScreen: false, state: "background" });
  handoff.update([offer("1")]);
  env.go("active");
  env.go("background");
  handoff.update([]);
  assert.deepEqual(env.log, ["in-app start", "in-app stop"]);
  assert.equal(env.raised.length, 0);
});

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("a ring that never reaches the screen (notifications or the ring channel off) hands back to the in-app ring", async () => {
  const { handoff, env } = harness();
  handoff.update([offer("1")]);
  env.raiseShows = false;
  env.go("background");
  env.log.length = 0;
  await settled();
  // The unseen ring goes, then the in-app ring covers the background (it waits out the push sound itself).
  assert.deepEqual(env.log, ["cancel", "in-app start"]);
  assert.equal(handoff.ringCovers(), null);
  env.log.length = 0;
  // Later polls, even with a new offer, keep it ringing instead of re-raising.
  handoff.update([offer("1")]);
  handoff.update([offer("1"), offer("2")]);
  await settled();
  assert.deepEqual(env.log, []);
  // Nothing waiting: silent.
  handoff.update([]);
  assert.deepEqual(env.log, ["in-app stop"]);
});

test("a ring that fails for an offer arriving in the background also falls back", async () => {
  const { handoff, env } = harness({ state: "background" });
  env.raiseShows = false;
  handoff.update([offer("1")]);
  await settled();
  assert.deepEqual(env.log, ["raise 1", "cancel", "in-app start"]);
});

test("after a fallback, the next trip to the background tries the ring again", async () => {
  const { handoff, env } = harness({ state: "background" });
  env.raiseShows = false;
  handoff.update([offer("1")]);
  await settled();
  env.raiseShows = true;
  env.go("active");
  env.flush();
  env.log.length = 0;
  env.go("background");
  await settled();
  assert.deepEqual(env.log, ["in-app stop", "raise 1"]);
  assert.deepEqual(handoff.ringCovers(), ["1"]);
});

test("no fallback when the failed raise was overtaken: back in front, offer gone, or left Home", async () => {
  for (const overtake of ["front", "gone", "dispose"]) {
    const { handoff, env } = harness({ state: "background" });
    let finish;
    env.raiseShows = new Promise((resolve) => (finish = resolve));
    handoff.update([offer("1")]);
    if (overtake === "front") env.go("active");
    if (overtake === "gone") handoff.update([]);
    if (overtake === "dispose") handoff.dispose();
    env.log.length = 0;
    finish(false);
    await settled();
    assert.deepEqual(env.log, [], overtake);
  }
});

test("a newer raise's failure is the one that counts", async () => {
  const { handoff, env } = harness({ state: "background" });
  let finishFirst;
  env.raiseShows = new Promise((resolve) => (finishFirst = resolve));
  handoff.update([offer("1")]);
  env.raiseShows = true;
  handoff.update([offer("1"), offer("2")]);
  env.log.length = 0;
  finishFirst(false);
  await settled();
  assert.deepEqual(env.log, []);
  assert.deepEqual(handoff.ringCovers(), ["1", "2"]);
});

test("'Open request' on the lock-screen card parks an open tap: Home comes forward, nothing is answered", async () => {
  const tap = rules.lockScreenCardTap(5_000);
  assert.deepEqual(tap, { action: "open", offerId: null, at: 5_000 });
  assert.deepEqual(resolveOfferTap(tap, [{ offer_id: "1" }], new Set(), 5_000), { kind: "drop", reason: "open" });
  // The native side sets the flag and the module hands it to JS once.
  const { readFile } = await import("node:fs/promises");
  const dir = "../modules/device-lock/android/src/main/java/com/nearandnow/devicelock/";
  const activity = await readFile(new URL(dir + "OrderAlertActivity.kt", import.meta.url), "utf8");
  const module = await readFile(new URL(dir + "DeviceLockModule.kt", import.meta.url), "utf8");
  const launch = /private fun launchApp\(\) \{([\s\S]*?)\n  \}/.exec(activity);
  assert.ok(launch, "launchApp not found");
  assert.ok(launch[1].indexOf("openRequested = true") >= 0 && launch[1].indexOf("openRequested = true") < launch[1].indexOf("startActivity"));
  assert.match(module, /Function\("takeOpenRequest"\)[\s\S]*?OrderAlertActivity\.openRequested = false/);
  const ring = await readFile(new URL("../lib/offerRingAlert.ts", import.meta.url), "utf8");
  assert.match(ring, /takeOpenRequest/);
  assert.match(ring, /parkTap\(lockScreenCardTap\(\)\)/);
});
