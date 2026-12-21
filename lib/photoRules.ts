/**
 * Pure rules for picked photos (ported from the shopkeeper's
 * lib/productPhoto.ts and components/kyc/useDocFilePicker.ts). No React
 * Native imports, so scripts/check-forms.mjs can load it in plain Node, and
 * session.ts can read the marker key without pulling in the image picker.
 */

/**
 * Longest side of a document or profile photo after the downscale. Phone
 * cameras give 3000-4000 px (often 4-8 MB); 1600 px keeps a licence or
 * Aadhaar readable at a few hundred KB.
 */
export const MAX_UPLOAD_PHOTO_DIMENSION = 1600;

/**
 * Resize that caps the longest side at `max`, or null when the photo already
 * fits or its size is unknown.
 */
export function photoResize(
  width: number | undefined,
  height: number | undefined,
  max: number = MAX_UPLOAD_PHOTO_DIMENSION
): { width: number } | { height: number } | null {
  const w = width ?? 0;
  const h = height ?? 0;
  if (w <= 0 || h <= 0) return null;
  if (Math.max(w, h) <= max) return null;
  return w >= h ? { width: max } : { height: max };
}

// Android can kill the app while the camera or gallery is open; the photo then
// never reaches the awaited promise. A marker saved before the launch lets the
// screen, when it opens again, get the photo back or say why it is gone.
export const PICK_MARKER_KEY = "rider.pickInProgress";
export const PICK_MARKER_MAX_AGE_MS = 30 * 60 * 1000;
export const INTERRUPTED_PICK_MESSAGE = "The app closed before your photo was added. Please add it again.";

/** Picker name used by the Documents screen's markers. */
export const DOCUMENTS_PICKER = "documents";

export type PickMarker = { picker: string; key: string; at: number };

/** The stored marker, or null when absent or unreadable. */
export function parsePickMarker(raw: string | null | undefined): PickMarker | null {
  if (!raw) return null;
  try {
    const m = JSON.parse(raw) as Partial<PickMarker> | null;
    if (!m || typeof m.picker !== "string" || typeof m.key !== "string" || typeof m.at !== "number") return null;
    return { picker: m.picker, key: m.key, at: m.at };
  } catch {
    return null;
  }
}

/** True when this marker belongs to `picker` and is young enough to act on. */
export function isFreshPickMarker(marker: PickMarker | null, picker: string, now: number): boolean {
  if (!marker || marker.picker !== picker) return false;
  const age = now - marker.at;
  return age >= 0 && age <= PICK_MARKER_MAX_AGE_MS;
}
