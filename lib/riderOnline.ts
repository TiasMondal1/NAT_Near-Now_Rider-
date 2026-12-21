import { apiFetch } from "../constants/api";
import { fetchRiderProfile, invalidateRiderProfileShared } from "./riderVerification";
import { runOnlineToggle, type OnlineToggleResult, type OnlineToggleStage } from "./riderOnlineRules";

export {
  onlineToggleProgressText,
  ONLINE_RECHECK_MS,
  type OnlineToggleResult,
  type OnlineToggleStage,
} from "./riderOnlineRules";

/**
 * is_online as the server has it now, or null when the read fails. A fresh
 * request on purpose: the shared profile read may hand back an answer sent
 * before the change.
 */
export async function readRiderOnline(token: string, timeoutMs: number): Promise<boolean | null> {
  try {
    const profile = await fetchRiderProfile(token, { timeoutMs, retries: 0, retryOnTimeout: false });
    return typeof profile?.is_online === "boolean" ? profile.is_online : null;
  } catch {
    return null;
  }
}

/**
 * Go online / offline with bounded attempts and a read-back of the real
 * status (lib/riderOnlineRules.ts). Never throws.
 */
export async function setRiderOnline(opts: {
  isOnline: boolean;
  token: string;
  onProgress?: (stage: OnlineToggleStage) => void;
  attempts?: number;
}): Promise<OnlineToggleResult> {
  const { isOnline, token, onProgress, attempts } = opts;
  const result = await runOnlineToggle(isOnline, {
    send: (target, timeoutMs) =>
      // retries 0: runOnlineToggle decides about the second attempt itself.
      apiFetch("/delivery-partner/status", { method: "PATCH", body: { is_online: target }, timeoutMs, retries: 0 }, token),
    read: (timeoutMs) => readRiderOnline(token, timeoutMs),
    onProgress,
    attempts,
  });
  // The shared profile answer may predate the change.
  invalidateRiderProfileShared();
  return result;
}
