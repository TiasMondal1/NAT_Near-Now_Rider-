/**
 * What to do with a 401 from the rider API (used by constants/api.ts). No
 * React Native imports: the storage, network and navigation pieces are passed
 * in, so scripts/check-session-recheck.mjs can drive it in plain Node.
 *
 * Why: the backend's requireRider answers 401 "Invalid or expired token" both
 * for a token that was replaced (signed in on another phone) and when its own
 * database read fails for a moment. Signing out on the first 401 threw online
 * riders out mid-delivery and stopped their background location. A late 401
 * from a poll of the previous login also wiped a fresh login on a shared
 * phone. Ported from the shopkeeper's api-client (8fe424c).
 */

/** Why the app signed the rider out; passed to /phone as `signedOut`. */
export type SignedOutReason = "expired" | "elsewhere";

/** Before a 401 signs the rider out, the login is asked about again after these waits. */
export const SESSION_RECHECK_DELAYS_MS = [3_000, 12_000];
export const SESSION_RECHECK_TIMEOUT_MS = 10_000;
/** A sign-out this close to the saved expiry is reported as "expired". */
export const NEAR_EXPIRY_MS = 24 * 60 * 60 * 1000;

export type ProbeResult = { status: number | null; body: unknown };

export type SessionRecheckDeps = {
  /** The active session's token right now, or null when signed out. */
  currentToken: () => string | null;
  /** One plain GET with `token` (no recursion into the 401 handling). */
  probe: (token: string) => Promise<ProbeResult>;
  /** Saved expiry of the active session, if known. */
  expiresAt: () => Promise<number | null | undefined>;
  /** Clear the session and send the rider to the login screen. */
  endSession: (reason: SignedOutReason) => Promise<void>;
  bodySaysExpired: (body: unknown) => boolean;
  delay?: (ms: number) => Promise<void>;
  now?: () => number;
  delaysMs?: number[];
};

export type SessionRechecker = {
  /**
   * A request with `token` got a 401 with `body`. Returns "ignored" (not the
   * active login), "ended" (the server said the login expired; signed out
   * now) or "checking" (a background re-check started or was joined).
   */
  onUnauthorized(token: string, body: unknown): Promise<"ignored" | "ended" | "checking">;
  /** A request with `token` got a 2xx: the login works. */
  noteAuthOk(token: string): void;
  /** The running check, for tests. */
  pending(): Promise<void> | null;
};

export function createSessionRechecker(deps: SessionRecheckDeps): SessionRechecker {
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const delays = deps.delaysMs ?? SESSION_RECHECK_DELAYS_MS;
  let lastAuthOk: { token: string; at: number } | null = null;
  let check: Promise<void> | null = null;

  const authOkSince = (token: string, since: number) => lastAuthOk?.token === token && lastAuthOk.at >= since;

  async function end(token: string, reason: SignedOutReason): Promise<void> {
    // Already signed out, or another rider signed in meanwhile: nothing to do.
    // (Also keeps the first reason when several 401s land together.)
    if (deps.currentToken() !== token) return;
    await deps.endSession(reason);
  }

  function confirmSessionEnded(token: string): Promise<void> {
    if (check) return check;
    const startedAt = now();
    const run = async (): Promise<void> => {
      let expired = false;
      for (const wait of delays) {
        await delay(wait);
        if (authOkSince(token, startedAt) || deps.currentToken() !== token) return;
        const probe = await deps.probe(token);
        if (probe.status !== null && probe.status >= 200 && probe.status < 300) {
          lastAuthOk = { token, at: now() };
          return;
        }
        // A server error or no answer says nothing about the login: keep it.
        if (probe.status !== 401) return;
        if (deps.bodySaysExpired(probe.body)) {
          expired = true;
          break;
        }
      }
      if (authOkSince(token, startedAt)) return;
      let reason: SignedOutReason = expired ? "expired" : "elsewhere";
      if (!expired) {
        const expiresAt = await deps.expiresAt();
        if (expiresAt && expiresAt - now() < NEAR_EXPIRY_MS) reason = "expired";
      }
      await end(token, reason);
    };
    const running: Promise<void> = run()
      .catch(() => {})
      .finally(() => {
        if (check === running) check = null;
      });
    check = running;
    return running;
  }

  return {
    async onUnauthorized(token, body) {
      // A 401 for a token that is no longer the active one (a poll from the
      // previous login, or no session at all on the phone/OTP screens) must
      // not sign anyone out.
      if (deps.currentToken() !== token) return "ignored";
      if (deps.bodySaysExpired(body)) {
        await end(token, "expired");
        return "ended";
      }
      void confirmSessionEnded(token);
      return "checking";
    },
    noteAuthOk(token) {
      lastAuthOk = { token, at: now() };
    },
    pending() {
      return check;
    },
  };
}
