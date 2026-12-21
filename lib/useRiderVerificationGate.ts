import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { useFocusEffect, useIsFocused, useNavigation } from "@react-navigation/native";
import { getSession, lastSessionReadFailed } from "../session";
import {
  checkRiderVerificationShared,
  isRiderVerified,
  type RiderVerificationProfile,
} from "./riderVerification";
import { useSmartPoll } from "./useSmartPoll";
import type { VerificationDocument } from "./riderVerificationDocuments";
import { peekRiderVerification, setRiderVerificationCache } from "./riderVerificationCache";
import { resetTo } from "./navigation";

type GateMode = "require-verified" | "require-pending";

const POLL_INTERVAL_MS = 30_000;

export type GateOptions = {
  /**
   * false: no 30 s poll and no foreground re-check, only the mount check (and
   * re-focus). Default true. The poll and the redirects only run while the
   * screen using the gate is the one on top (see below), so a covered gate
   * (the tabs layout's, under the delivery screen) goes quiet on its own.
   */
  poll?: boolean;
};

/**
 * require-verified → blocks riders missing docs or admin approval from tabs / main app.
 * require-pending  → tracks status on pending-verification without auto-navigating.
 */
export function useRiderVerificationGate(mode: GateMode, { poll = true }: GateOptions = {}) {
  // Redirect and poll only from the screen on top. A redirect replaces
  // whatever screen is on top, so a gate left underneath (the tabs layout's
  // under Documents or a delivery) threw the rider off the screen they were
  // on, discarding picked files and typed numbers; two gates could also
  // redirect twice in a row. Coming back to the screen re-checks at once
  // (the focus effect below).
  const navigation = useNavigation();
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const isFocused = useIsFocused();
  const cached = peekRiderVerification();
  // Seed from cache when available so a screen the rider already visited
  // this session (via the verification nav bar) renders real content
  // immediately instead of a blank spinner — `evaluate()` below still runs
  // and refreshes it in the background regardless.
  const [checking, setChecking] = useState(!cached);
  const [profile, setProfile] = useState<RiderVerificationProfile | null>(cached?.profile ?? null);
  const [documents, setDocuments] = useState<VerificationDocument[]>(cached?.documents ?? []);
  const [documentsUploaded, setDocumentsUploaded] = useState(cached?.documentsUploaded ?? false);
  const [verified, setVerified] = useState(cached?.verified ?? false);
  // True when the most recent check could not reach the backend. Not a
  // verification verdict — see the catch block in evaluate().
  const [checkFailed, setCheckFailed] = useState(false);
  // Mirrors `verified` for evaluate() to read without going stale — evaluate
  // is a useCallback with only `mode` in its deps, so referencing `verified`
  // directly inside it would close over whatever value existed when this
  // particular evaluate() instance was created, not the current one.
  const verifiedRef = useRef(verified);
  useEffect(() => {
    verifiedRef.current = verified;
  }, [verified]);

  // fresh: a check the rider asked for (or a realtime row change) must not
  // join a poll's check or reuse a profile answer from before the change.
  const evaluate = useCallback(async (opts?: { fresh?: boolean }) => {
    const session = await getSession();
    if (!session?.token) {
      // A transient SecureStore read failure returns null WITHOUT clearing
      // the real session (see session.ts). That's "unknown", not "logged
      // out" — skip this cycle instead of bouncing to /phone, where
      // _layout.tsx would immediately see the valid session and bounce back.
      if (lastSessionReadFailed()) return null;
      // Signed out: every screen goes, wherever this gate sits.
      resetTo("/phone");
      return null;
    }

    let result;
    try {
      // Shared by every gate (and joined with Home's profile poll) when they
      // ask at the same time; POLL_REQUEST timeouts.
      result = await checkRiderVerificationShared(
        session.token,
        opts?.fresh ? { startedAfter: Date.now() } : undefined
      );
      // Partial/failed fetch: not a real negative — treat like the network
      // failure below rather than redirecting or poisoning the cache.
      if (result.fetchFailed) throw new Error("verification fetch failed");
    } catch {
      // A network failure here doesn't mean the rider actually failed
      // verification — it just means this particular check couldn't
      // complete. Never redirect on it: a verified rider must not be
      // bounced to /pending-verification or /documents over a connectivity
      // blip (cold start offline included — there is no cache yet then).
      // Instead expose `checkFailed` so the gated layout can show a
      // "couldn't verify, retry" state rather than a blank spinner, and let
      // the 30s poll / focus / foreground re-checks self-heal.
      setCheckFailed(true);
      return null;
    }

    setCheckFailed(false);
    setProfile(result.profile);
    setDocuments(result.documents);
    setDocumentsUploaded(result.documentsUploaded);
    setVerified(result.verified);
    setRiderVerificationCache(result);

    if (mode === "require-verified" && !result.verified && navigationRef.current.isFocused()) {
      // resetTo: the verification screen becomes the root. A plain replace
      // left the tabs (Home, its GPS and polls) mounted underneath, so back
      // from Status showed them for a moment before this gate bounced again.
      resetTo(result.documentsUploaded ? "/pending-verification" : "/documents");
      return result;
    }

    return result;
  }, [mode]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await evaluate();
      if (!cancelled) setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [evaluate]);

  // Re-check on RE-focus only; the mount effect above already ran the first
  // evaluate(), and useFocusEffect also fires on initial focus, which doubled
  // the profile + documents requests on every mount.
  const hasFocusedRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (!hasFocusedRef.current) { hasFocusedRef.current = true; return; }
      void evaluate();
    }, [evaluate])
  );

  // One check at a time (a tick is skipped while the last one waits), paused
  // in the background. The foreground re-check is the listener below.
  useSmartPoll(evaluate, { intervalMs: POLL_INTERVAL_MS, enabled: poll && isFocused, refreshOnForeground: false });

  // The cache seeded above (peekRiderVerification) only proves the rider was
  // verified as of the last check — potentially made stale by an admin
  // suspending them, or a document getting invalidated, while this screen
  // sat in the background. `checking`/`verified` alone don't catch that: both
  // are seeded from the same stale cache, so the screen would otherwise
  // render real content on the very first frame after foregrounding, before
  // evaluate()'s background re-check has a chance to redirect it away.
  // Foregrounding the app doesn't fire useFocusEffect on its own (the screen
  // was never blurred by React Navigation), so it needs its own listener,
  // same pattern as home.tsx's AppState-driven location handoff. This
  // deliberately re-blocks on every foreground rather than trusting the
  // cache indefinitely — the ordinary in-session screen-to-screen bounce
  // (Details → Status → Documents) never triggers an AppState transition, so
  // that fast-paint case this cache exists for is untouched.
  const evaluateRef = useRef(evaluate);
  evaluateRef.current = evaluate;
  useEffect(() => {
    if (!poll) return;
    const handleAppStateChange = (nextState: AppStateStatus) => {
      if (nextState !== "active") return;
      // Covered by another screen: that screen's own gate (or this one's
      // focus re-check on return) handles it.
      if (!navigationRef.current.isFocused()) return;
      // Only show the blocking spinner (which unmounts the whole
      // `(tabs)` tree, including home.tsx — see _layout.tsx's `checking ||
      // !verified` guard) when we don't already have a confirmed verified
      // state. Previously fired unconditionally on *every* foreground
      // transition, including ones the app itself causes — e.g. the OS
      // Settings round-trip for granting "Allow all the time" location
      // permission backgrounds the app and immediately re-foregrounds it.
      // That unmounted/remounted home.tsx mid-permission-request, letting
      // its mount effect call Location.request*PermissionsAsync() a second
      // time while the original call was still in flight — expo-location
      // rejects the overlapping request ("Different authorization request
      // is already in progress"), and with no try/catch anywhere in that
      // chain it surfaced as a crash/refresh loop right after granting
      // background location. evaluate() below still runs every time and
      // still redirects immediately (resetTo) if
      // verification status genuinely changed — this only skips the extra
      // blank-spinner interruption (and the unmount it causes) for the
      // common case of re-confirming a rider who was already verified.
      if (!verifiedRef.current) setChecking(true);
      void evaluateRef.current().finally(() => setChecking(false));
    };
    const sub = AppState.addEventListener("change", handleAppStateChange);
    return () => sub.remove();
  }, [poll]);

  return {
    checking,
    profile,
    documents,
    documentsUploaded,
    verified,
    checkFailed,
    isVerified: isRiderVerified(profile, documentsUploaded),
    refresh: evaluate,
  };
}
