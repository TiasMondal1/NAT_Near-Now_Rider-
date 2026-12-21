/**
 * Gets a photo back when Android kills the app while the camera or gallery is
 * open (ported from the shopkeeper's components/kyc/useDocFilePicker.ts).
 * Riders photograph Aadhaar/PAN/licence/RC with the camera, the most common
 * case on low-memory phones; the photo and the place in the flow used to be
 * lost with no word.
 *
 * The screen saves a marker before launching the picker and removes it when
 * the picker returns. If the app died in between, the marker is still there
 * when the screen opens again: it collects the photo Android kept
 * (getPendingResultAsync, Android only) or says it is gone.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as ImagePicker from "expo-image-picker";
import { isFreshPickMarker, parsePickMarker, PICK_MARKER_KEY, type PickMarker } from "./photoRules";

export async function markPickStarted(picker: string, key: string): Promise<void> {
  try {
    await AsyncStorage.setItem(PICK_MARKER_KEY, JSON.stringify({ picker, key, at: Date.now() } satisfies PickMarker));
  } catch {
    // best effort: only the recovery is lost
  }
}

export async function markPickDone(): Promise<void> {
  try {
    await AsyncStorage.removeItem(PICK_MARKER_KEY);
  } catch {
    // best effort
  }
}

async function readMarker(): Promise<PickMarker | null> {
  try {
    return parsePickMarker(await AsyncStorage.getItem(PICK_MARKER_KEY));
  } catch {
    return null;
  }
}

/** True when `picker` was cut off recently (the splash reopens its screen). */
export async function hasFreshPickMarker(picker: string): Promise<boolean> {
  return isFreshPickMarker(await readMarker(), picker, Date.now());
}

/**
 * For this picker's launch that never returned: the photo Android kept
 * (`asset`), or null when it is gone. Resolves null when nothing of this
 * picker's was interrupted; another picker's marker is left alone.
 */
export async function recoverInterruptedPick(
  picker: string
): Promise<{ key: string; asset: ImagePicker.ImagePickerAsset | null } | null> {
  const marker = await readMarker();
  if (!marker || marker.picker !== picker) return null;
  await markPickDone();
  if (!isFreshPickMarker(marker, picker, Date.now())) return null;
  let asset: ImagePicker.ImagePickerAsset | null = null;
  try {
    const result = await ImagePicker.getPendingResultAsync();
    if (result && "assets" in result && !result.canceled && result.assets?.[0]) asset = result.assets[0];
  } catch {
    // no pending result
  }
  return { key: marker.key, asset };
}
