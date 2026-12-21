import { apiFetch, POLL_REQUEST, type RequestOptions } from "../constants/api";
import { isAnswerUnknown } from "./requestPolicy";
import { createSharedRequest, type SharedRequestOptions } from "./sharedRequest";
import { setRiderVerificationCache } from "./riderVerificationCache";
import {
  fetchVerificationDocuments,
  isVehicleRegistrationRequired,
  REQUIRED_DOC_KEYS,
  type VerificationDocument,
} from "./riderVerificationDocuments";

export type RiderProfileStatus =
  | "pending_verification"
  | "active"
  | "suspended"
  | "offboarded"
  | string;

export type RiderVerificationProfile = {
  status?: RiderProfileStatus | null;
  name?: string | null;
  is_online?: boolean;
  is_approved?: boolean | null;
  vehicle_type?: string | null;
  vehicle_number?: string | null;
  vehicle_image_url?: string | null;
  profile_image_url?: string | null;
  verification_submitted_at?: string | null;
};

/** All required documents (accounting for the vehicle_type-conditional vehicle_registration) have a file uploaded. */
export function areRiderDocumentsUploaded(
  documents: VerificationDocument[] | null | undefined,
  vehicleType: string | null | undefined
): boolean {
  if (!documents || documents.length === 0) return false;
  const byType = new Map(documents.map((d) => [d.doc_type, d]));
  return REQUIRED_DOC_KEYS.every((key) => {
    if (key === "vehicle_registration" && !isVehicleRegistrationRequired(vehicleType)) return true;
    return !!byType.get(key)?.url;
  });
}

/**
 * Full app access only after admin approval and docs are on file.
 * Prefer is_approved (backend source of truth); status=active is also accepted.
 */
export function isRiderVerified(
  profile: RiderVerificationProfile | null | undefined,
  documentsUploaded = false
): boolean {
  if (!documentsUploaded) return false;
  // A suspended/offboarded rider is never verified, even if is_approved was
  // left true by an older backend path — status is the authoritative
  // "may operate right now" signal.
  if (profile?.status === "suspended" || profile?.status === "offboarded") return false;
  if (profile?.is_approved === true) return true;
  return profile?.status === "active";
}

export async function fetchRiderProfile(
  token: string,
  options: RequestOptions = {}
): Promise<RiderVerificationProfile | null> {
  const res = await apiFetch<{ success?: boolean; profile?: RiderVerificationProfile }>(
    "/delivery-partner/profile",
    { ...options },
    token
  );
  return res.profile ?? null;
}

/**
 * How long a profile answer is handed to other callers. Under every poll's
 * interval, so each poll still asks the server; it only merges the bursts
 * (Home's status poll, the gates and Profile all refresh on foreground).
 */
const PROFILE_REUSE_MS = 5_000;
const sharedProfile = createSharedRequest((token) => fetchRiderProfile(token, POLL_REQUEST), {
  reuseMs: PROFILE_REUSE_MS,
});

/**
 * GET /delivery-partner/profile shared by every caller asking at the same
 * time (keyed by token), with POLL_REQUEST timeouts. After a local change
 * pass { startedAfter: Date.now() } so an answer sent before it is not
 * reused. A read-back that must be fresh (the online toggle's) should call
 * fetchRiderProfile directly instead.
 */
export function fetchRiderProfileShared(
  token: string,
  opts?: SharedRequestOptions
): Promise<RiderVerificationProfile | null> {
  return sharedProfile.get(token, opts);
}

/** Forget the shared profile answer, e.g. after saving the profile. */
export function invalidateRiderProfileShared(): void {
  sharedProfile.invalidate();
}

export type RiderVerificationResult = {
  verified: boolean;
  status: RiderProfileStatus;
  profile: RiderVerificationProfile | null;
  documents: VerificationDocument[];
  documentsUploaded: boolean;
  /**
   * True when the profile and/or documents request failed (network, 5xx, 401).
   * In that case `verified`/`documentsUploaded` are NOT a real negative —
   * they only reflect what little could be fetched — and callers must not
   * redirect or cache on them. Previously every failure was folded into
   * "not verified, no documents", which bounced already-verified riders to
   * /documents on any connectivity blip.
   */
  fetchFailed: boolean;
};

export async function checkRiderVerification(
  token: string,
  options: RequestOptions = {},
  // The shared check below reads the profile through fetchRiderProfileShared,
  // so it also joins Home's status poll when their ticks land together.
  readProfile: (token: string) => Promise<RiderVerificationProfile | null> = (t) => fetchRiderProfile(t, options)
): Promise<RiderVerificationResult> {
  // Both at once: one after the other doubled the wait on a slow link (the
  // splash and the post-login spinner each sat through both in turn).
  const [profileRes, documentsRes] = await Promise.allSettled([
    readProfile(token),
    fetchVerificationDocuments(token, options),
  ]);
  let fetchFailed = false;
  let profile: RiderVerificationProfile | null = null;
  if (profileRes.status === "fulfilled") profile = profileRes.value;
  else if (isAnswerUnknown(profileRes.reason)) fetchFailed = true;
  let documents: VerificationDocument[] = [];
  if (documentsRes.status === "fulfilled") documents = documentsRes.value;
  else if (isAnswerUnknown(documentsRes.reason)) fetchFailed = true;

  const documentsUploaded = areRiderDocumentsUploaded(documents, profile?.vehicle_type);

  return {
    verified: isRiderVerified(profile, documentsUploaded),
    status: profile?.status || "pending_verification",
    profile,
    documents,
    documentsUploaded,
    fetchFailed,
  };
}

// One verification check (profile + documents) at a time per token: the
// tabs gate, the delivery screen's gate and pending-verification used to send
// their own pair each on every poll, focus and foreground.
// A fresh check (startedAfter) also reads a fresh profile, or it could reuse
// a profile answer from before the change it was asked for.
const sharedVerification = createSharedRequest((token, opts) =>
  checkRiderVerification(token, POLL_REQUEST, (t) => fetchRiderProfileShared(t, opts))
);

/**
 * checkRiderVerification shared by concurrent callers, with POLL_REQUEST
 * timeouts (for polls and gates). A check the rider asks for (Check status,
 * Try again) passes { startedAfter: Date.now() } so it never joins or reuses
 * one from before an admin's decision.
 */
export function checkRiderVerificationShared(
  token: string,
  opts?: SharedRequestOptions
): Promise<RiderVerificationResult> {
  return sharedVerification.get(token, opts);
}

/**
 * Route lookups at login and cold start: 12 s per read, one quick retry on a
 * fast failure only. The default GET budget (15 s, two retries) made the
 * splash / Verify spinner wait far longer before landing anywhere.
 */
const ROUTE_REQUEST: Readonly<RequestOptions> = Object.freeze({ timeoutMs: 12_000, retries: 1, retryOnTimeout: false });

export async function resolveAuthenticatedRoute(
  token: string,
  opts?: { forceDetailsLanding?: boolean }
): Promise<"/(tabs)/home" | "/pending-verification" | "/documents" | "/signup"> {
  const result = await checkRiderVerification(token, ROUTE_REQUEST);
  const { verified, documentsUploaded, fetchFailed } = result;
  // A clean answer seeds the gates' cache, so the screen this lands on paints
  // at once instead of asking for the same profile and documents again.
  if (!fetchFailed) setRiderVerificationCache(result);
  if (verified) return "/(tabs)/home";
  // Couldn't reach the backend: we don't know this rider's state. Land on
  // home rather than the documents-upload page — home's gate re-checks every
  // 30s / on focus and will redirect once the network is back, whereas a
  // verified rider dumped on /documents had no automatic way out.
  if (fetchFailed) return "/(tabs)/home";
  // A returning, already-signed-up rider who isn't verified yet always lands
  // on Details first (from index.tsx/_layout.tsx re-entry) — they can then
  // move freely between Details/Documents/Billing/Status via
  // VerificationNavBar. This does NOT apply to signup.tsx's own post-submit
  // redirect, which should keep moving the rider forward to Documents.
  if (opts?.forceDetailsLanding) return "/signup";
  // Docs uploaded but waiting on admin → pending. Missing docs → upload page.
  return documentsUploaded ? "/pending-verification" : "/documents";
}
