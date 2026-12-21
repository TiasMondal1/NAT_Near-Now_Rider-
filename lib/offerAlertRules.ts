/**
 * Pure rules for the delivery-request alerts: no React Native or native
 * modules, so scripts/check-offer-alerts.mjs can test them in plain Node.
 * Ported from the shopkeeper app's lib/orderAlertRules.ts and
 * lib/orderPushChime.ts (17618e4, a1cf6de, d90c007, 5e9b11a), adapted to
 * rider offers: ids are offer_id, answers are Accept / Ignore, and a rider
 * offer has no server time window.
 *
 * lib/offerRingAlert.ts (Notifee) and lib/backgroundNotifications.ts act on
 * these answers.
 */

/** Push `data.type` of a delivery request (backend notifyRiderOrderOffer and the driver broadcasts). */
export const OFFER_PUSH_TYPE = "new_order_offer";

/** AsyncStorage key of the offers ignored on this phone (Home, and Ignore on the ringing alert). */
export const IGNORED_OFFERS_KEY = "rider_ignored_offer_ids";

/** The expo-notifications background task that rings for a data-only offer push. */
export const OFFER_BACKGROUND_TASK = "near-now-rider-offer-background";

/**
 * The ringing alert's Android channel. The "orders_ring" prefix is what the
 * lock-screen card (modules/device-lock OrderAlertActivity.findRing) looks
 * for, so keep it if the id ever changes.
 */
export const OFFER_RING_CHANNEL_ID = "orders_ring_v1";
/** Resource name of the order sound (res/raw/order_chime.mp3, the same file the orders_v2 channel uses). */
export const OFFER_RING_SOUND = "order_chime";
export const OFFER_RING_ID_PREFIX = "offer-ring-";
/** The ring raised from a push, which has no offer id. */
export const PUSH_RING_ID = `${OFFER_RING_ID_PREFIX}push`;
/** pressAction id of the full-screen launch; Android opening the card is not an answer. */
export const FULL_SCREEN_ACTION_ID = "full_screen";
/** The native lock-screen card (modules/device-lock). Never "default": MainActivity must not open over the lock screen. */
export const OFFER_CARD_ACTIVITY = "com.nearandnow.devicelock.OrderAlertActivity";
/**
 * How long an unanswered ring keeps ringing. Unlike the shopkeeper's
 * 2-minute offer window, a rider offer has no time limit on the server (it
 * ends when another rider takes it or the order is cancelled), so this is a
 * product choice: two minutes, so a forgotten phone does not ring for ever.
 * The offer itself stays on Home until it is gone.
 */
export const OFFER_RING_TIMEOUT_MS = 120_000;

/** The `type` field of a push, wherever expo-notifications / FCM put it. */
export function findPushType(payload: any): string | null {
  const candidates = [
    payload?.data?.type,
    payload?.notification?.data?.type,
    payload?.notification?.request?.content?.data?.type,
    payload?.data?.body?.type,
  ];
  for (const c of candidates) if (typeof c === "string") return c;
  // A data-only push reaches the background task with `body` as a JSON string.
  const body = payload?.data?.body;
  if (typeof body === "string") {
    try {
      const parsed = JSON.parse(body);
      if (typeof parsed?.type === "string") return parsed.type;
    } catch {
      // not JSON
    }
  }
  return null;
}

/** The push title or body, wherever it was put. */
export function findPushText(payload: any, key: "title" | "body"): string | null {
  // A data-only push reaches the background task with its data as a JSON
  // string in data.body: the title and text are inside it, and that string
  // itself is not the text (the shopkeeper's lock screen showed raw JSON).
  let packed: any = null;
  const rawBody = payload?.data?.body;
  if (typeof rawBody === "string" && rawBody.trim().startsWith("{")) {
    try {
      packed = JSON.parse(rawBody);
    } catch {
      packed = null;
    }
  }
  const candidates = [
    payload?.notification?.request?.content?.[key],
    payload?.notification?.[key],
    packed?.[key],
    // Never the packed JSON string itself.
    packed && key === "body" ? undefined : payload?.data?.[key],
    payload?.data?.notification?.[key],
  ];
  for (const c of candidates) if (typeof c === "string" && c.trim()) return c;
  return null;
}

/**
 * True only for a newly received delivery-request push. A notification
 * response (a tap; it carries `actionIdentifier`) and every other type is
 * not a reason to ring.
 */
export function isOfferPush(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  if ("actionIdentifier" in payload) return false;
  return findPushType(payload) === OFFER_PUSH_TYPE;
}

/**
 * Push types that are news, not work. The backend sends every rider push on
 * the orders_v2 channel, whose sound is the order chime, so with the app open
 * an approval or a rejected document sounded exactly like a delivery
 * request. These still show a banner, silently.
 */
const SILENT_IN_APP_PUSH_TYPES: ReadonlySet<string> = new Set([
  "rider_approved",
  "document_rejected",
  "profile_change_reviewed",
  "admin_broadcast",
]);

/**
 * Whether a push shown while the app is on screen plays its sound. A
 * delivery request is muted because the in-app ring (lib/orderRing.ts)
 * already rings for it; news is muted (above). An assigned order
 * ("new_order") and an unknown or untyped push keep their sound: a missed
 * order costs more than an extra chime.
 */
export function pushPlaysSoundInApp(type: unknown): boolean {
  if (typeof type !== "string") return true;
  if (type === OFFER_PUSH_TYPE) return false;
  return !SILENT_IN_APP_PUSH_TYPES.has(type);
}

/**
 * A data-only push (no title and no text) shown while the app is open would
 * be an empty banner. The handler hides those; the push still tells Home to
 * fetch.
 */
export function pushHasVisibleText(notification: unknown): boolean {
  const content = (notification as { request?: { content?: { title?: unknown; body?: unknown } } } | null)?.request?.content;
  const filled = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  return filled(content?.title) || filled(content?.body);
}

// ─── The ring's content ──────────────────────────────────────────────────────

export type OfferRingData = { offer_id?: string; order_id?: string; demo?: string };

export type OfferRingPayload = {
  /** Stable id: the same offer updates instead of stacking. */
  id: string;
  title: string;
  body: string;
  /** Only with a single known offer: then the ring gets Accept / Ignore. */
  data?: OfferRingData;
};

/** What the ring needs from one of Home's offers. */
export type RingOffer = {
  offer_id: string;
  order_id?: string;
  order_code?: string;
  total_amount?: number | null;
  store_count?: number | null;
  stores?: readonly { name?: string | null }[] | null;
  /** Distance to the first pickup, already formatted ("1.2 km"), if known. */
  distance?: string | null;
  demo?: boolean;
};

export function offerRingIdFor(offerId: string): string {
  return `${OFFER_RING_ID_PREFIX}${offerId}`;
}

function pickupsText(o: RingOffer): string | null {
  const count = o.store_count ?? o.stores?.length ?? 0;
  if (count > 1) return `${count} pickups`;
  const name = o.stores?.[0]?.name?.trim();
  return name || null;
}

/**
 * One ring for every waiting offer. With more than one it has no buttons:
 * they could only answer one of them, and a tap opens Home with all of them.
 */
export function offerRingFor(offers: readonly RingOffer[]): OfferRingPayload | null {
  const first = offers[0];
  if (!first) return null;
  if (offers.length > 1) {
    const codes = offers.map((o) => (o.order_code ? `#${o.order_code}` : null)).filter(Boolean);
    return {
      id: offerRingIdFor(first.offer_id),
      title: `${offers.length} new delivery requests`,
      body: [codes.length ? codes.join(", ") : null, "Tap to open"].filter(Boolean).join(" · "),
    };
  }
  const amount =
    typeof first.total_amount === "number" && Number.isFinite(first.total_amount) && first.total_amount > 0
      ? `₹${Math.round(first.total_amount)}`
      : null;
  return {
    id: offerRingIdFor(first.offer_id),
    title: first.order_code ? `New delivery request #${first.order_code}` : "New delivery request",
    body: [pickupsText(first), first.distance ? `${first.distance} away` : null, amount, "Accept or ignore"]
      .filter(Boolean)
      .join(" · "),
    data: {
      offer_id: first.offer_id,
      ...(first.order_id ? { order_id: first.order_id } : {}),
      ...(first.demo ? { demo: "1" } : {}),
    },
  };
}

/** Accept / Ignore go on the ring only when it knows which offer it is for. */
export function offerAlertHasActions(data?: OfferRingData | null): boolean {
  return typeof data?.offer_id === "string" && data.offer_id.length > 0;
}

/** Notifee constants the notification needs, passed in so this stays testable. */
export type RingConstants = { categoryCall: unknown; importanceHigh: unknown; visibilityPublic: unknown };

/**
 * The Notifee notification for a ring: incoming-call style, loops the order
 * sound, wakes the screen, stays pinned until answered or OFFER_RING_TIMEOUT_MS.
 * Its full-screen intent opens the native lock-screen card, never the app
 * (opening MainActivity behind the lock screen removed the alert on the
 * shopkeeper's test phone: "half a second of sound").
 */
export function buildOfferRingNotification(payload: OfferRingPayload, c: RingConstants, color: string) {
  const data: Record<string, string> = { type: OFFER_PUSH_TYPE };
  for (const [k, v] of Object.entries(payload.data ?? {})) if (typeof v === "string") data[k] = v;
  return {
    id: payload.id,
    title: payload.title,
    body: payload.body,
    data,
    android: {
      channelId: OFFER_RING_CHANNEL_ID,
      category: c.categoryCall,
      importance: c.importanceHigh,
      visibility: c.visibilityPublic,
      smallIcon: "notification_icon",
      color,
      colorized: true,
      loopSound: true,
      sound: OFFER_RING_SOUND,
      vibrationPattern: [300, 700, 300, 700],
      lightUpScreen: true,
      ongoing: true,
      autoCancel: false,
      timeoutAfter: OFFER_RING_TIMEOUT_MS,
      showTimestamp: true,
      pressAction: { id: "default", launchActivity: "default" },
      fullScreenAction: { id: FULL_SCREEN_ACTION_ID, launchActivity: OFFER_CARD_ACTIVITY },
      ...(offerAlertHasActions(payload.data)
        ? {
            actions: [
              // Opens the app (through the unlock): the accept is sent once Home has the offer.
              { title: "Accept", pressAction: { id: "accept", launchActivity: "default" } },
              // No launch: handled in the background, the offer is hidden on this phone.
              { title: "Ignore", pressAction: { id: "ignore" } },
            ],
          }
        : {}),
    },
  };
}

// ─── A press on the ring → applied by Home to exactly that offer ─────────────

/** How long a tapped Accept waits for its offer to load. */
export const OFFER_TAP_TTL_MS = 90_000;

export type OfferTap = {
  action: "accept" | "ignore" | "open";
  offerId: string | null;
  /** When it was tapped (epoch ms). */
  at: number;
};

type PressDetail = {
  notification?: { id?: string; data?: Record<string, unknown> } | null;
  pressAction?: { id?: string } | null;
};

/**
 * Read a Notifee press. Null when it is not an answer: the full-screen
 * launch (Android opening the lock-screen card by itself, so the ring must go
 * on). Otherwise the ring to stop (it is "ongoing", so a button press alone
 * does not remove it) and the tap to apply.
 */
export function readOfferAlertPress(
  detail: PressDetail,
  now: number = Date.now()
): { notificationId: string | null; tap: OfferTap } | null {
  const actionId = detail.pressAction?.id;
  if (actionId === FULL_SCREEN_ACTION_ID) return null;
  const data = detail.notification?.data ?? {};
  const action: OfferTap["action"] = actionId === "accept" || actionId === "ignore" ? actionId : "open";
  const offerId = typeof data.offer_id === "string" && data.offer_id ? data.offer_id : null;
  return { notificationId: detail.notification?.id ?? null, tap: { action, offerId, at: now } };
}

/**
 * "Open request" on the native lock-screen card (OrderAlertActivity). It
 * opens the app without a Notifee press, so the app parks this tap itself:
 * Home comes forward, like a tap on the ringing notification, and nothing is
 * answered (resolveOfferTap drops an "open").
 */
export function lockScreenCardTap(now: number = Date.now()): OfferTap {
  return { action: "open", offerId: null, at: now };
}

export type OfferTapDecision<O> =
  /** Answer exactly this offer. */
  | { kind: "apply"; offer: O }
  /** The offer has not loaded yet; ask again when the list changes. */
  | { kind: "wait" }
  /** Nothing to answer. */
  | { kind: "drop"; reason: "open" | "no-offer-id" | "gone" | "expired" };

/**
 * What a tapped Accept does now. Matches by offer id only and never falls
 * back to another offer: an Accept tapped on the lock screen could otherwise
 * answer whichever request happened to be first on Home.
 * `goneIds`: offers that left the server list after they were seen.
 */
export function resolveOfferTap<O extends { offer_id: string }>(
  tap: OfferTap,
  offers: readonly O[],
  goneIds: ReadonlySet<string>,
  now: number = Date.now()
): OfferTapDecision<O> {
  if (tap.action !== "accept") return { kind: "drop", reason: "open" };
  if (!tap.offerId) return { kind: "drop", reason: "no-offer-id" };
  const offer = offers.find((o) => o.offer_id === tap.offerId);
  if (offer) return { kind: "apply", offer };
  if (goneIds.has(tap.offerId)) return { kind: "drop", reason: "gone" };
  if (now - tap.at > OFFER_TAP_TTL_MS) return { kind: "drop", reason: "expired" };
  return { kind: "wait" };
}

/** Add an id to a stored ignored-offers list (JSON array), keeping what is there. */
export function mergeIgnoredOffer(raw: string | null, offerId: string): string {
  let ids: string[] = [];
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) ids = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    ids = [];
  }
  if (!ids.includes(offerId)) ids.push(offerId);
  return JSON.stringify(ids);
}

// ─── Data-only push in the background ────────────────────────────────────────

export type BackgroundPushDeps = {
  /** Notifee is in this build (Android). */
  available: boolean;
  appState: () => string;
  /** A ring the app raised itself is already up. */
  ringAlreadyUp: () => Promise<boolean>;
  showRing: (payload: OfferRingPayload) => Promise<string | null>;
  isShown: (id: string) => Promise<boolean>;
  /** Remove the plain new_order_offer banners (not demo ones). */
  dismissOfferBanners: () => Promise<void>;
  log?: (message: string) => void;
};

export type BackgroundPushOutcome = "skipped" | "banner-kept" | "ring-shown";

/**
 * A push received while the app is not on screen (the expo-notifications
 * background task; Android runs it only for data-only pushes). Rings for a
 * delivery request, and removes the plain banner ONLY once the ring is
 * verifiably on screen: the shopkeeper's build 30 removed it regardless, and
 * where the ring failed the owner saw "one smallest blink and nothing".
 * The push has no offer id, so this ring has no buttons; a tap opens Home.
 */
export async function handleBackgroundOfferPush(data: unknown, deps: BackgroundPushDeps): Promise<BackgroundPushOutcome> {
  if (!deps.available || !isOfferPush(data)) return "skipped";
  // App open: Home's in-app ring covers it; a second ring would play twice.
  if (deps.appState() === "active") return "skipped";
  if (await deps.ringAlreadyUp()) {
    // The app (alive in the background) already rings for its offers.
    deps.log?.("offer push: ring already up");
    await deps.dismissOfferBanners();
    return "ring-shown";
  }
  const id = await deps.showRing({
    id: PUSH_RING_ID,
    title: findPushText(data, "title") ?? "New delivery request",
    body: findPushText(data, "body") ?? "Tap to see the request",
  });
  const shown = id ? await deps.isShown(id) : false;
  deps.log?.(shown ? "lock-screen ring on screen (from push)" : "lock-screen ring NOT on screen; banner kept");
  if (!shown) return "banner-kept";
  await deps.dismissOfferBanners();
  return "ring-shown";
}

/**
 * Whether a presented notification is a plain offer banner the ring
 * replaces. The background task leaves demo banners alone (as the shopkeeper
 * does); the app's own hand-off removes them too, so a demo shows what a
 * real request does.
 */
export function isReplaceableOfferBanner(data: unknown, includeDemo: boolean = false): boolean {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (d.demo && !includeDemo) return false;
  return findPushType({ data: d }) === OFFER_PUSH_TYPE;
}
