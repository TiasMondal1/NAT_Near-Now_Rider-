/**
 * Pure rules for the signup form (ported from the shopkeeper's
 * app/store-owner-signup.tsx). No React Native imports, so
 * scripts/check-forms.mjs can load it in plain Node.
 */

/**
 * What a failed POST /delivery-partner/signup/complete means for the rider:
 * - unknown: no answer, or a server error. The account may have been made,
 *   so sending the form again could hit "already registered" (or make a
 *   second account). The rider verifies the phone again instead; otp.tsx's
 *   registration check then signs them in if the account exists.
 * - expired: 401/403, the OTP login or signup ticket was refused. Nothing
 *   was made; a fresh code fixes it.
 * - already_registered: 409, an earlier try went through. A fresh code signs
 *   the rider in.
 * - rejected: any other answer (e.g. a field the server refused). The rider
 *   can fix the form and submit again.
 */
export type SignupFailure = "unknown" | "expired" | "already_registered" | "rejected";

export function classifySignupFailure(err: unknown): SignupFailure {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return "unknown";
  if (status >= 500) return "unknown";
  if (status === 401 || status === 403) return "expired";
  if (status === 409) return "already_registered";
  return "rejected";
}

/** True when the failure must not be answered with another submit. */
export function needsPhoneReverify(failure: SignupFailure): failure is Exclude<SignupFailure, "rejected"> {
  return failure !== "rejected";
}

export const SIGNUP_REVERIFY_COPY: Record<Exclude<SignupFailure, "rejected">, { title: string; message: string }> = {
  unknown: {
    title: "We couldn't confirm your registration",
    message:
      "Your details may already be saved. Verify your phone again: if your account was made you'll be signed in, otherwise you'll come back here with this form filled in.",
  },
  expired: {
    title: "Your phone check has run out",
    message: "Verify your phone again to finish signing up. What you typed here is kept.",
  },
  already_registered: {
    title: "This number is already registered",
    message: "An earlier try went through. Verify your phone again to sign in.",
  },
};

/**
 * The half-filled form, saved on the phone so a re-verification (or Android
 * closing the app while the photo picker is open) does not lose it.
 */
export const SIGNUP_DRAFT_KEY = "rider.signupDraft";
export const SIGNUP_DRAFT_MAX_AGE_MS = 60 * 60 * 1000;

export type SignupDraft = {
  phone: string;
  name: string;
  email: string;
  address: string;
  vehicleType: string | null;
  savedAt: number;
};

/**
 * The 10 digits that identify a phone: the OTP screen and the session may
 * write "+919876543210" or "919876543210" for the same number.
 */
function phoneKey(phone: string): string {
  return phone.replace(/\D/g, "").slice(-10);
}

/** The saved draft for this phone, or null when absent, stale or someone else's. */
export function parseSignupDraft(raw: string | null | undefined, phone: string, now: number): SignupDraft | null {
  if (!raw || !phone || phoneKey(phone).length < 10) return null;
  try {
    const d = JSON.parse(raw) as Partial<SignupDraft> | null;
    if (!d || typeof d.phone !== "string" || phoneKey(d.phone) !== phoneKey(phone) || typeof d.savedAt !== "number") return null;
    const age = now - d.savedAt;
    if (age < 0 || age > SIGNUP_DRAFT_MAX_AGE_MS) return null;
    return {
      phone: d.phone,
      name: typeof d.name === "string" ? d.name : "",
      email: typeof d.email === "string" ? d.email : "",
      address: typeof d.address === "string" ? d.address : "",
      vehicleType: typeof d.vehicleType === "string" ? d.vehicleType : null,
      savedAt: d.savedAt,
    };
  } catch {
    return null;
  }
}

/** True when the form has anything worth saving. */
export function draftHasContent(d: Pick<SignupDraft, "name" | "email" | "address" | "vehicleType">): boolean {
  return !!(d.name.trim() || d.email.trim() || d.address.trim() || d.vehicleType);
}
