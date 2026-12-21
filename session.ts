import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { PICK_MARKER_KEY } from "./lib/photoRules";

const SESSION_KEY = "nearandnow_delivery_session";
const TOKEN_KEY = "nearandnow_rider_token";
const SUPABASE_SESSION_KEY = "nearandnow_rider_supabase_session";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export type UserSession = {
  token: string;
  expiresAt: number; // Unix ms timestamp
  /** OTP verified but /signup/complete not finished yet */
  needsSignupCompletion?: boolean;
  signupTicket?: string;
  /**
   * A real, narrowly-scoped Supabase Auth session minted by the backend at
   * login (see backend/src/services/riderAuthBridge.service.ts) — used only
   * to populate auth.uid() so this rider's own delivery_partners row can be
   * subscribed to via Realtime. Never used for this app's own API calls,
   * which stay on `token` above. Optional: absent if the mint failed
   * server-side (non-fatal — the app just falls back to polling).
   */
  supabaseSession?: {
    accessToken: string;
    refreshToken: string;
  };
  user: {
    id: string;
    name: string;
    role: string;
    phone?: string;
    email?: string;
  };
};

// In-memory cache — eliminates AsyncStorage/SecureStore reads after the first load.
// undefined = not yet loaded; null = loaded, no session.
let _cache: UserSession | null | undefined = undefined;

// Set when the most recent getSession() returned null because the token
// could not be READ (transient SecureStore failure), as opposed to there
// genuinely being no session. Callers that would otherwise treat null as
// "logged out" (redirect to /phone) should check this and skip that cycle.
let _lastReadFailed = false;
export function lastSessionReadFailed(): boolean {
  return _lastReadFailed;
}

// Set when getSession() dropped a session past its 30 days, so the splash can
// tell the rider why they are on the login screen (ported from the shopkeeper).
let _expiredOnLoad = false;

/** True once after getSession() dropped an expired session; then false. */
export function takeExpiredOnLoad(): boolean {
  const expired = _expiredOnLoad;
  _expiredOnLoad = false;
  return expired;
}

/**
 * The active session's token without touching storage: a string when signed
 * in, null when signed out, undefined when the session has not been read yet
 * (or the last read failed). constants/api.ts uses it to tell a 401 for the
 * current login from a late one for a previous login.
 */
export function peekSessionToken(): string | null | undefined {
  if (_cache === undefined) return undefined;
  return _cache?.token ?? null;
}

export async function getSession(): Promise<UserSession | null> {
  _lastReadFailed = false;
  if (_cache !== undefined) return _cache;
  let raw: string | null;
  try {
    raw = await AsyncStorage.getItem(SESSION_KEY);
  } catch {
    // Couldn't read — unknown, not "logged out". Same soft failure as the
    // SecureStore read below: nothing cached, nothing cleared.
    _lastReadFailed = true;
    return null;
  }
  if (!raw) { _cache = null; return null; }

  let rest: Partial<UserSession>;
  try {
    rest = JSON.parse(raw) as Partial<UserSession>;
  } catch {
    // Corrupt AsyncStorage blob — clear it so every launch doesn't re-parse
    // the same garbage and behave as logged-out while leaving it in place.
    // This is the ONLY failure that wipes the session: everything below is
    // a storage call that can fail transiently on a perfectly good session.
    await clearSession();
    return null;
  }

  try {

    // `useRiderVerificationGate` calls getSession() extremely often (on
    // mount, on every screen focus, every 30s, and on every app-foreground),
    // so a rare but real transient SecureStore read failure (Android
    // Keystore hiccups are the known case — see the retry below) gets many
    // chances to fire per session. Previously any such failure was treated
    // identically to "definitely no token": clearSession() wiped the real,
    // still-valid token, and the caller immediately bounced the rider to
    // /phone for a fresh OTP login — a permanent logout over a momentary
    // glitch. A single quick retry absorbs most transient failures; if it
    // still fails, this call fails soft (returns null WITHOUT clearing the
    // real session or poisoning `_cache`), so the token survives for the
    // next check to find normally, instead of destroying a good session on
    // a bad read. Found 2026-08-14 from a direct user report ("apps keep
    // sending riders to the home/login screen randomly, increasing OTP
    // usage").
    let token: string | null = null;
    let secureStoreFailed = false;
    try {
      token = await SecureStore.getItemAsync(TOKEN_KEY);
    } catch {
      try {
        await new Promise<void>((resolve) => setTimeout(() => resolve(), 150));
        token = await SecureStore.getItemAsync(TOKEN_KEY);
      } catch {
        secureStoreFailed = true;
        token = null;
      }
    }

    // One-time migration: installs from before this change have the token sitting
    // in the same AsyncStorage blob as the rest of the session. Move it to
    // SecureStore and rewrite the AsyncStorage entry without it.
    if (!token && !secureStoreFailed && rest.token) {
      token = rest.token;
      delete rest.token;
      // The blob is only rewritten (dropping its copy of the token) once
      // SecureStore holds it. If either write fails, keep the token for this
      // call and leave the blob as it is, so the next launch retries the
      // move; a throw here used to reach the catch below, which wiped the
      // only copy of the token and forced a fresh OTP login.
      try {
        await SecureStore.setItemAsync(TOKEN_KEY, token);
        await AsyncStorage.setItem(SESSION_KEY, JSON.stringify(rest));
      } catch {
        // Retried on the next cold start.
      }
    }

    if (secureStoreFailed) {
      // Genuinely couldn't read the token this time — not the same as
      // confirming it doesn't exist. Fail this one call without touching
      // stored state; leave `_cache` as `undefined` so the very next call
      // (there will be one soon, given how often this runs) gets a full
      // fresh attempt rather than a cached negative.
      _lastReadFailed = true;
      return null;
    }

    if (!token) {
      await clearSession();
      return null;
    }

    let supabaseSession: UserSession['supabaseSession'];
    let supabaseReadFailed = false;
    try {
      const raw = await SecureStore.getItemAsync(SUPABASE_SESSION_KEY);
      if (raw) supabaseSession = JSON.parse(raw);
    } catch {
      // Same Keystore-hiccup class as the token read above. Don't cache the
      // result: caching `undefined` here silently disabled Realtime for the
      // rest of the runtime. Return this call's session but let the next
      // call re-read.
      supabaseReadFailed = true;
    }

    const session: UserSession = { ...(rest as Omit<UserSession, 'token'>), token, supabaseSession };

    if (session.expiresAt && Date.now() > session.expiresAt) {
      await clearSession();
      _expiredOnLoad = true;
      return null;
    }
    if (!supabaseReadFailed) _cache = session;
    return session;
  } catch {
    // Any other storage failure: unknown, not "logged out". Fail this call
    // soft without clearing anything (the corrupt-blob case is handled above).
    _lastReadFailed = true;
    return null;
  }
}

export async function saveSession(session: Omit<UserSession, "expiresAt"> & { expiresAt?: number }) {
  const withExpiry: UserSession = {
    ...session,
    expiresAt: session.expiresAt ?? Date.now() + SESSION_TTL_MS,
  };
  _cache = withExpiry;
  _expiredOnLoad = false;
  // The auth token is the one field that lets someone impersonate this rider —
  // keep it in SecureStore (Android Keystore / iOS Keychain), not plain
  // AsyncStorage, which is trivially readable via filesystem access on a
  // rooted/jailbroken device or a device backup extraction. Everything else
  // (user id/name/role, expiry, signup flags) is non-sensitive and stays in
  // AsyncStorage.
  const { token, supabaseSession, ...rest } = withExpiry;
  // `_cache` is already set above, so this rider is logged in for the rest
  // of this JS runtime session regardless of what happens below. A
  // transient SecureStore/AsyncStorage write failure here must not throw
  // back up into otp.tsx's catch block — that would show a false
  // "Verification Failed" to a rider whose OTP the backend already
  // accepted (same bug class fixed 2026-08-24 in the customer/store-owner
  // apps' equivalent saveSession, at the profile-check/route-resolution
  // layer rather than this storage-write layer).
  try {
    await Promise.all([
      SecureStore.setItemAsync(TOKEN_KEY, token),
      supabaseSession
        ? SecureStore.setItemAsync(SUPABASE_SESSION_KEY, JSON.stringify(supabaseSession))
        : SecureStore.deleteItemAsync(SUPABASE_SESSION_KEY).catch(() => {}),
      AsyncStorage.setItem(SESSION_KEY, JSON.stringify(rest)),
    ]);
  } catch {
    // Best-effort persistence — the in-memory session above still lets
    // this app session proceed as logged in.
  }
}

export async function clearSession() {
  _cache = null;
  await Promise.all([
    SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => {}),
    SecureStore.deleteItemAsync(SUPABASE_SESSION_KEY).catch(() => {}),
    // Caught like the two above: clearSession() runs inside getSession(),
    // the 401 handler and logout, none of which should reject over it.
    AsyncStorage.removeItem(SESSION_KEY).catch(() => {}),
    // A cut-off photo pick belongs to this rider: the next one to sign in
    // must not be sent to Documents or handed the photo.
    AsyncStorage.removeItem(PICK_MARKER_KEY).catch(() => {}),
  ]);
}
