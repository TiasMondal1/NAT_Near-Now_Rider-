/**
 * Pure helpers for the Profile tab's edit form (ported from the shopkeeper's
 * app/profile.tsx). No React Native imports, so scripts/check-forms.mjs can
 * load it in plain Node.
 *
 * Why: name/email/address edits go to admin review, and the backend's
 * ownedFields reconciliation drops every pending field the next request does
 * not send. The form used to start from the approved values, so changing only
 * the address while a name change was pending silently withdrew the name.
 * upi_id shares the same request queue (billing-info.tsx) but is not one of
 * these fields: Profile never sends or withdraws it.
 */

export const IDENTITY_FIELDS = ["name", "email", "address"] as const;
export type IdentityField = (typeof IDENTITY_FIELDS)[number];
export type IdentityValues = Record<IdentityField, string>;

export type PendingChangeRequest = {
  id: string;
  changes: Record<string, { old: string | null; new: string }>;
} | null;

type ApprovedIdentity = { name?: string | null; email?: string | null; address?: string | null } | null | undefined;

/** Name/email/address values still waiting for review (empty ones skipped). */
export function pendingIdentityChanges(request: PendingChangeRequest | undefined): Partial<IdentityValues> {
  const out: Partial<IdentityValues> = {};
  for (const f of IDENTITY_FIELDS) {
    const v = request?.changes?.[f]?.new;
    if (typeof v === "string" && v.trim()) out[f] = v.trim();
  }
  return out;
}

/** Start values for the edit form: a pending value wins over the approved one. */
export function editFormSeed(profile: ApprovedIdentity, request: PendingChangeRequest | undefined): IdentityValues {
  const pending = pendingIdentityChanges(request);
  return {
    name: pending.name ?? profile?.name ?? "",
    email: pending.email ?? profile?.email ?? "",
    address: pending.address ?? profile?.address ?? "",
  };
}

/**
 * A field after the seed changed mid-edit (request decided, or it loaded after
 * Edit): an untouched field (still the old seed) follows; typing stays.
 */
export function reseedValue(current: string, fromSeed: string, toSeed: string): string {
  return current.trim() === fromSeed.trim() ? toSeed : current;
}

/** True when two requests carry the same pending name/email/address. */
export function samePendingIdentity(a: PendingChangeRequest | undefined, b: PendingChangeRequest | undefined): boolean {
  const pa = pendingIdentityChanges(a);
  const pb = pendingIdentityChanges(b);
  return IDENTITY_FIELDS.every((f) => pa[f] === pb[f]);
}

/** True when the form differs from what it was opened with. */
export function formIsDirty(values: IdentityValues, seed: IdentityValues | null): boolean {
  if (!seed) return false;
  return IDENTITY_FIELDS.some((f) => values[f].trim() !== seed[f].trim());
}

/** True when the patch is exactly the pending request: nothing new to send. */
export function patchMatchesPending(patch: Record<string, string>, pending: Partial<IdentityValues>): boolean {
  const keys = Object.keys(pending) as IdentityField[];
  return keys.length > 0 && Object.keys(patch).length === keys.length && keys.every((k) => patch[k] === pending[k]);
}

/**
 * The backend's 400 "No changes to submit": the admin decided the request a
 * moment before Save, so there is nothing left to change. Not an error.
 */
export function isNoChangesAnswer(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown; error?: unknown } | null;
  if (e?.status !== 400) return false;
  const text = typeof e.error === "string" ? e.error : typeof e.message === "string" ? e.message : "";
  return /no changes/i.test(text);
}
