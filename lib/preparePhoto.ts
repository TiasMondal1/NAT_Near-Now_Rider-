/**
 * Downscales picked photos before they are checked and uploaded (ported from
 * the shopkeeper's components/kyc/useDocFilePicker.ts prepareImageForUpload
 * and lib/storage.ts shrinkForUpload).
 *
 * Why: the 4 MB check ran on the camera original, so a normal 5-8 MB photo of
 * a licence was refused with "File too large" although it shrinks to a few
 * hundred KB; and full-size profile photos took minutes on 3G.
 */
import { MAX_UPLOAD_PHOTO_DIMENSION, photoResize } from "./photoRules";

type ImageManipulatorModule = typeof import("expo-image-manipulator");

/**
 * Loaded on first use, not at import: the module calls requireNativeModule when
 * it is evaluated, which throws in a binary built before it was added. A static
 * import would stop the whole bundle loading (every route imports this through
 * storage/documents/signup); lazily, a missing module just means no downscale.
 */
async function loadImageManipulator(): Promise<ImageManipulatorModule> {
  return await import("expo-image-manipulator");
}

const DOC_JPEG_QUALITY = 0.75;
const PROFILE_JPEG_QUALITY = 0.8;

/** Byte size of a local file, or undefined when it can't be read. */
async function localFileSize(uri: string): Promise<number | undefined> {
  try {
    const blob = await (await fetch(uri)).blob();
    return blob.size || undefined;
  } catch {
    return undefined;
  }
}

export type PreparedImage = { ok: true; uri: string; type: string; size?: number } | { ok: false; error: string };

type PickedImage = {
  uri: string;
  mimeType?: string | null;
  fileSize?: number | null;
  width?: number;
  height?: number;
};

/**
 * MIME check, then the 1600 px JPEG downscale, then the size check on the file
 * that will really be sent. Falls back to the original when re-encoding fails.
 * Another image type (HEIC from an iPhone gallery) is converted to JPEG rather
 * than refused, since it is re-encoded anyway.
 */
export async function prepareImageForUpload(
  asset: PickedImage,
  opts: { allowedTypes: readonly string[]; maxBytes: number; formatsHint: string }
): Promise<PreparedImage> {
  const originalType = asset.mimeType || "image/jpeg";
  const mustConvert = !opts.allowedTypes.includes(originalType);
  if (mustConvert && !originalType.startsWith("image/")) {
    return { ok: false, error: `Unsupported format. ${opts.formatsHint}.` };
  }

  let uri = asset.uri;
  let type = originalType;
  let size = asset.fileSize ?? undefined;
  const resize = photoResize(asset.width, asset.height, MAX_UPLOAD_PHOTO_DIMENSION);
  const tooBig = !!asset.fileSize && asset.fileSize > opts.maxBytes;
  // Re-encode an oversized file even when its size in pixels already fits.
  if (resize || tooBig || mustConvert) {
    try {
      const ImageManipulator = await loadImageManipulator();
      const out = await ImageManipulator.manipulateAsync(asset.uri, resize ? [{ resize }] : [], {
        compress: DOC_JPEG_QUALITY,
        format: ImageManipulator.SaveFormat.JPEG,
      });
      uri = out.uri;
      type = "image/jpeg";
      size = await localFileSize(out.uri);
    } catch {
      // keep the original picked file, unless the server would not take it
      if (mustConvert) return { ok: false, error: `Unsupported format. ${opts.formatsHint}.` };
    }
  }
  if (size && size > opts.maxBytes) {
    return { ok: false, error: `File too large. ${opts.formatsHint}.` };
  }
  return { ok: true, uri, type, size };
}

/** A picked photo's size, from the image picker's asset. */
export type PhotoSize = { width?: number; height?: number };

/**
 * A JPEG copy at most 1600 px on its long side, for the profile photo upload.
 * One pass when the picker gave the size; otherwise a first pass to learn it.
 * Falls back to the original so the photo can still go up.
 */
export async function shrinkForUpload(
  localUri: string,
  mimeType: string,
  size?: PhotoSize
): Promise<{ uri: string; mime: string }> {
  try {
    const ImageManipulator = await loadImageManipulator();
    const options = { compress: PROFILE_JPEG_QUALITY, format: ImageManipulator.SaveFormat.JPEG };
    if (size?.width && size.width > 0 && size.height && size.height > 0) {
      const resize = photoResize(size.width, size.height, MAX_UPLOAD_PHOTO_DIMENSION);
      const once = await ImageManipulator.manipulateAsync(localUri, resize ? [{ resize }] : [], options);
      if (typeof once?.uri !== "string" || !once.uri) return { uri: localUri, mime: mimeType };
      return { uri: once.uri, mime: "image/jpeg" };
    }
    const first = await ImageManipulator.manipulateAsync(localUri, [], options);
    if (typeof first?.uri !== "string" || !first.uri) return { uri: localUri, mime: mimeType };
    const resize = photoResize(first.width, first.height, MAX_UPLOAD_PHOTO_DIMENSION);
    const final = resize ? await ImageManipulator.manipulateAsync(first.uri, [{ resize }], options) : first;
    if (typeof final?.uri !== "string" || !final.uri) return { uri: localUri, mime: mimeType };
    return { uri: final.uri, mime: "image/jpeg" };
  } catch {
    return { uri: localUri, mime: mimeType };
  }
}
