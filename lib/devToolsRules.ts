/**
 * Rules for the developer tools (lib/devTools.ts), kept free of React Native
 * imports so scripts/check-dev-tools.mjs can run them in plain Node.
 */

/** Taps on the build number that switch the developer tools on. */
export const DEV_TOOLS_TAPS_TO_UNLOCK = 7;
/** A pause longer than this between taps starts the count again. */
export const DEV_TOOLS_TAP_WINDOW_MS = 2000;

/**
 * Every build carries the developer tools, production included (2026-12, the
 * same decision as the shopkeeper app): support has to diagnose real riders'
 * Play installs without a separate build. They stay hidden on each phone until
 * the build number is tapped 7 times and the password below is entered, and
 * every screen and helper checks the per-phone unlocked flag, never only this.
 * Set to false to take the tools out of every build again.
 */
export const DEV_TOOLS_IN_BUILD: boolean = true;

// ─── Unlocked on this phone ──────────────────────────────────────────────────

/**
 * v2: the tools moved into production builds, so an "on" flag left by an old
 * preview build (v1) is ignored and every phone starts locked.
 */
export const DEV_TOOLS_ENABLED_KEY = "dev_tools_enabled_v2";

/** The bit of AsyncStorage the flag and the password lock use; injected so plain Node can test them. */
export type KeyValueStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

export type DevToolsFlag = {
  /** Unlocked on this phone? Reads storage once (one shared read), then memory. */
  isEnabled(): Promise<boolean>;
  /** Synchronous answer for code that cannot wait; false until the first read finished. */
  unlockedNow(): boolean;
  set(v: boolean): Promise<void>;
  onChange(listener: (v: boolean) => void): () => void;
};

export function createDevToolsFlag(storage: KeyValueStorage, inBuild: boolean = DEV_TOOLS_IN_BUILD): DevToolsFlag {
  let mem: boolean | null = null;
  let loading: Promise<boolean> | null = null;
  const listeners = new Set<(v: boolean) => void>();

  return {
    isEnabled() {
      if (!inBuild) return Promise.resolve(false);
      if (mem != null) return Promise.resolve(mem);
      if (!loading) {
        loading = storage
          .getItem(DEV_TOOLS_ENABLED_KEY)
          .then((raw) => raw === "1")
          .catch(() => false)
          .then((v) => {
            // A set() while the read was in flight wins over the stored value.
            if (mem == null) mem = v;
            loading = null;
            return mem;
          });
      }
      return loading;
    },
    unlockedNow() {
      return inBuild && mem === true;
    },
    async set(v) {
      if (!inBuild) return;
      mem = v;
      listeners.forEach((l) => {
        try {
          l(v);
        } catch {
          // One listener failing must not stop the others or the save.
        }
      });
      try {
        await storage.setItem(DEV_TOOLS_ENABLED_KEY, v ? "1" : "0");
      } catch {
        // The in-memory flag still applies for this run.
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type UnlockTaps = { count: number; lastAt: number };

/** One tap on the build number. `unlocked` is true on the seventh quick tap. */
export function registerUnlockTap(prev: UnlockTaps, now: number): UnlockTaps & { unlocked: boolean } {
  const count = now - prev.lastAt > DEV_TOOLS_TAP_WINDOW_MS ? 1 : prev.count + 1;
  const unlocked = count >= DEV_TOOLS_TAPS_TO_UNLOCK;
  return { count: unlocked ? 0 : count, lastAt: now, unlocked };
}

// ─── Password ────────────────────────────────────────────────────────────────

/**
 * The seventh tap asks for a password before the tools switch on. Only its
 * salted SHA-256 is kept here: this repository is public, and a build's
 * JavaScript can be read out of the APK, so the password itself must not
 * appear in the code, the tests or the docs. To change it:
 *   node -e "console.log(require('crypto').createHash('sha256').update('near-now-rider-dev-tools:' + 'NEW PASSWORD').digest('hex'))"
 *
 * Since the tools ship in production builds, this password is all that stands
 * between a rider and them. It is checked on the phone against a hash in the
 * app's code, so it stops a curious user, not a determined one who extracts
 * the bundle. That is acceptable because the tools act only on the phone they
 * run on (demo orders and the demo login never reach the server), and the
 * prompt locks for a minute after repeated wrong tries (below).
 */
const DEV_TOOLS_PASSWORD_SALT = "near-now-rider-dev-tools:";
const DEV_TOOLS_PASSWORD_SHA256 = "e6eda5a2e0d4fcc1231c7832a56df2d8f2f2a28a9fa0b6be1b96c4298d100fae";

export function isDevToolsPassword(input: string): boolean {
  return sha256Hex(DEV_TOOLS_PASSWORD_SALT + input) === DEV_TOOLS_PASSWORD_SHA256;
}

// ─── Wrong tries ─────────────────────────────────────────────────────────────

/** Wrong passwords in a row before the prompt locks. */
export const MAX_WRONG_TRIES = 5;
/** How long the prompt stays locked after MAX_WRONG_TRIES. */
export const PASSWORD_LOCK_MS = 60_000;
/** Saved on the phone, so closing and reopening the app does not give fresh tries. */
export const PASSWORD_LOCK_KEY = "dev_tools_pw_lock_v1";

export type PasswordLock = { wrongTries: number; lockedUntil: number };
export type PasswordResult = "ok" | "wrong" | "locked";

/** Milliseconds the prompt stays locked; 0 when it can be tried. */
export function lockRemainingMs(state: PasswordLock, now: number): number {
  return state.lockedUntil > now ? state.lockedUntil - now : 0;
}

/**
 * One try. The MAX_WRONG_TRIES-th wrong one in a row locks the prompt for
 * PASSWORD_LOCK_MS; while locked nothing is checked.
 */
export function tryPassword(
  state: PasswordLock,
  correct: boolean,
  now: number
): { result: PasswordResult; next: PasswordLock } {
  if (lockRemainingMs(state, now) > 0) return { result: "locked", next: state };
  if (correct) return { result: "ok", next: { wrongTries: 0, lockedUntil: 0 } };
  const wrongTries = state.wrongTries + 1;
  if (wrongTries >= MAX_WRONG_TRIES) return { result: "locked", next: { wrongTries: 0, lockedUntil: now + PASSWORD_LOCK_MS } };
  return { result: "wrong", next: { wrongTries, lockedUntil: state.lockedUntil } };
}

/**
 * Merge a saved lock into the current one. Math.max, so a slow storage read
 * that lands after some wrong tries cannot reset the count; the lock is capped
 * at PASSWORD_LOCK_MS from now, so a phone clock set back cannot lock it for
 * days; a saved count never locks by itself.
 */
export function restoreLock(current: PasswordLock, savedRaw: string | null, now: number): PasswordLock {
  type Saved = { wrongTries?: unknown; lockedUntil?: unknown };
  let saved: Saved | null = null;
  try {
    const parsed: unknown = savedRaw ? JSON.parse(savedRaw) : null;
    if (parsed && typeof parsed === "object") saved = parsed as Saved;
  } catch {
    // Corrupt: keep the current state.
  }
  if (!saved) return current;
  const tries = typeof saved.wrongTries === "number" && saved.wrongTries > 0 ? Math.min(saved.wrongTries, MAX_WRONG_TRIES - 1) : 0;
  const until = typeof saved.lockedUntil === "number" ? Math.min(saved.lockedUntil, now + PASSWORD_LOCK_MS) : 0;
  return { wrongTries: Math.max(current.wrongTries, tries), lockedUntil: Math.max(current.lockedUntil, until) };
}

export type PasswordGuard = {
  /** Reads the saved tries and lock once; safe to call again. */
  load(now?: number): Promise<void>;
  remainingMs(now?: number): number;
  attempt(input: string, now?: number): PasswordResult;
};

/** The password prompt's state, saved after every wrong try and cleared on success. */
export function createPasswordGuard(
  storage: KeyValueStorage,
  check: (input: string) => boolean = isDevToolsPassword
): PasswordGuard {
  let state: PasswordLock = { wrongTries: 0, lockedUntil: 0 };
  let loaded: Promise<void> | null = null;
  const save = () => {
    void storage.setItem(PASSWORD_LOCK_KEY, JSON.stringify(state)).catch(() => {});
  };
  return {
    load(now = Date.now()) {
      if (!loaded) {
        loaded = storage
          .getItem(PASSWORD_LOCK_KEY)
          .then((raw) => {
            state = restoreLock(state, raw, now);
          })
          .catch(() => {});
      }
      return loaded;
    },
    remainingMs(now = Date.now()) {
      return lockRemainingMs(state, now);
    },
    attempt(input, now = Date.now()) {
      const before = state;
      // Not hashed at all while locked.
      const { result, next } = tryPassword(state, lockRemainingMs(state, now) > 0 ? false : check(input), now);
      state = next;
      if (next.wrongTries !== before.wrongTries || next.lockedUntil !== before.lockedUntil) save();
      return result;
    },
  };
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
];

/** SHA-256 of a string (as UTF-8), in hex. Plain JS so it runs in Hermes and in Node alike. */
export function sha256Hex(text: string): string {
  // UTF-8 bytes without TextEncoder, which Hermes does not always have.
  const bytes: number[] = [];
  const utf8 = unescape(encodeURIComponent(text));
  for (let i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i));

  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((high >>> shift) & 0xff);
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((low >>> shift) & 0xff);

  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array<number>(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
}
