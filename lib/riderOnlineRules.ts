/**
 * Going online or offline (PATCH /delivery-partner/status) without leaving the
 * rider guessing. No React Native imports, so scripts/check-rider-online.mjs
 * tests it in plain Node; lib/riderOnline.ts wires it to apiFetch.
 *
 * Ported from the shopkeeper app's lib/storeOnline.ts (near-now-store_owner
 * 8fe424c). Before, the toggle was one 15 s attempt; on any failure the switch
 * flipped back with only an error buzz. The server often had made the change
 * anyway (it keeps going after the app stops waiting), so the app could show
 * Offline, with GPS stopped, while dispatch kept offering the rider orders.
 * Now:
 *
 * - Each attempt waits at most 10 s. One with no answer (or a 5xx) is sent
 *   once more after 1 s. The PATCH sets an absolute is_online, so sending it
 *   twice is harmless (backend updateStatus: a plain update; going online
 *   also re-runs the missed-orders dispatch, which only offers orders the
 *   rider does not have yet).
 * - If every attempt fails, is_online is read back from the profile (6 s). A
 *   change that did land counts as success.
 * - A refusal (4xx, e.g. "Your account is not yet approved") is final: no
 *   retry, no read-back, the server's own words.
 *
 * Worst case about 27 s (10 + 1 + 10 + 6), with progress stages meanwhile.
 */

export const ONLINE_TOGGLE_ATTEMPT_MS = 10_000;
export const ONLINE_TOGGLE_ATTEMPTS = 2;
export const ONLINE_TOGGLE_RETRY_PAUSE_MS = 1_000;
export const ONLINE_STATUS_CHECK_MS = 6_000;
/** When the rider is told the answer is taking a while. */
export const ONLINE_TOGGLE_SLOW_MS = 5_000;
/** After an unconfirmed failure, Home reads the status again this much later (a late change). */
export const ONLINE_RECHECK_MS = 15_000;

export type OnlineToggleStage = "slow" | "retrying" | "checking";

export type OnlineToggleResult =
  | { ok: true; isOnline: boolean }
  /**
   * `isOnline`: the status the server last confirmed, or null when it could
   * not be read. `refused`: the server answered no (4xx), so nothing changed
   * and there is nothing to re-check later.
   */
  | { ok: false; message: string; isOnline: boolean | null; refused: boolean };

export function onlineToggleProgressText(stage: OnlineToggleStage): string {
  switch (stage) {
    case "slow":
      return "Still waiting for Near & Now…";
    case "retrying":
      return "No answer yet. Trying again…";
    case "checking":
      return "Checking your status…";
  }
}

function sentence(text: string): string {
  const t = text.trim();
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

const NO_ANSWER = "Near & Now didn't answer. Check your internet and try again.";

/**
 * What the rider reads when the change did not go through. `confirmed` is the
 * status the server reported (never equal to `target` here), or null when it
 * could not be read.
 */
export function onlineToggleFailureMessage(target: boolean, confirmed: boolean | null, reason?: string): string {
  if (confirmed === null) {
    return (
      `We couldn't reach Near & Now, so we can't tell if you went ${target ? "online" : "offline"}. ` +
      "Check your internet, then pull down on Home to check."
    );
  }
  return `You're still ${confirmed ? "online" : "offline"}. ${reason ? sentence(reason) : NO_ANSWER}`;
}

/** HTTP status on an apiFetch error, if the server answered at all. */
function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
}

/**
 * A 4xx that is the server's final word. 401 is not: apiFetch re-checks the
 * login in the background and the status may still have changed; 408 / 429
 * are "not now", worth the read-back.
 */
export function isRefusal(err: unknown): boolean {
  const s = statusOf(err);
  return s !== undefined && s >= 400 && s < 500 && s !== 401 && s !== 408 && s !== 429;
}

function serverWords(err: unknown): string | undefined {
  const e = err as { error?: unknown; message?: unknown } | null;
  if (typeof e?.error === "string" && e.error.trim()) return e.error;
  if (typeof e?.message === "string" && e.message.trim()) return e.message;
  return undefined;
}

export type OnlineToggleDeps = {
  /** Send the PATCH once with this per-attempt timeout; throws apiFetch's error. */
  send: (isOnline: boolean, timeoutMs: number) => Promise<unknown>;
  /** is_online as the server has it now, or null when it can't be read. Never throws. */
  read: (timeoutMs: number) => Promise<boolean | null>;
  onProgress?: (stage: OnlineToggleStage) => void;
  /** Default ONLINE_TOGGLE_ATTEMPTS. Logout passes 1, so signing out waits about 16 s at most. */
  attempts?: number;
  /** Test seams. */
  delay?: (ms: number) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

const realDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runOnlineToggle(target: boolean, deps: OnlineToggleDeps): Promise<OnlineToggleResult> {
  const {
    send,
    read,
    onProgress,
    attempts = ONLINE_TOGGLE_ATTEMPTS,
    delay = realDelay,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  } = deps;
  const slowTimer = setTimer(() => onProgress?.("slow"), ONLINE_TOGGLE_SLOW_MS);
  try {
    let serverReason: string | undefined;
    for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
      if (attempt > 1) {
        onProgress?.("retrying");
        await delay(ONLINE_TOGGLE_RETRY_PAUSE_MS);
      }
      try {
        await send(target, ONLINE_TOGGLE_ATTEMPT_MS);
        return { ok: true, isOnline: target };
      } catch (err) {
        if (isRefusal(err)) {
          // Refused before anything changed (not approved, suspended…).
          return {
            ok: false,
            refused: true,
            isOnline: !target,
            message: onlineToggleFailureMessage(target, !target, serverWords(err)),
          };
        }
        // A 5xx carries the server's words; no answer at all is described by
        // NO_ANSWER instead (apiFetch's TIMEOUT/NETWORK text says the same).
        const s = statusOf(err);
        serverReason = s !== undefined && s >= 500 ? serverWords(err) : undefined;
      }
    }

    onProgress?.("checking");
    const actual = await read(ONLINE_STATUS_CHECK_MS);
    if (actual === target) return { ok: true, isOnline: target };
    return { ok: false, refused: false, isOnline: actual, message: onlineToggleFailureMessage(target, actual, serverReason) };
  } finally {
    clearTimer(slowTimer);
  }
}
