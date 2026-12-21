/**
 * One in-flight request per key, shared by every caller that asks at the
 * same time, plus a short reuse of the last answer. No React Native imports
 * (scripts/check-request-policy.mjs tests it in Node).
 *
 * Why: GET /delivery-partner/profile was asked independently by Home's status
 * poll, Home's mount/refresh, the verification gate (tabs and delivery
 * screen) and Profile, often all at once on return to the foreground. On a
 * slow link those parallel copies held the phone's few connections to the
 * API. Same idea as the shopkeeper's fetchStoresShared (8fe424c).
 */

export type SharedRequestOptions = {
  /**
   * Only join a request (or reuse an answer) that started at or after this
   * time. Pass Date.now() after a local change (going online, saving the
   * profile) so an answer sent before the change is never shown.
   */
  startedAfter?: number;
};

export type SharedRequest<T> = {
  get(key: string, opts?: SharedRequestOptions): Promise<T>;
  /** Forget the last answer (e.g. after a write). In-flight requests still finish. */
  invalidate(): void;
};

export function createSharedRequest<T>(
  // Gets the options of the call that started it, so a fresh request can
  // also ask its own inner reads to be fresh.
  fetcher: (key: string, opts: SharedRequestOptions) => Promise<T>,
  { reuseMs = 0, now = Date.now }: { reuseMs?: number; now?: () => number } = {}
): SharedRequest<T> {
  let inFlight: { key: string; startedAt: number; promise: Promise<T> } | null = null;
  let last: { key: string; startedAt: number; at: number; value: T } | null = null;

  return {
    get(key, opts = {}) {
      const t = now();
      const after = opts.startedAfter;
      // Keyed (by session token): after logout and login as another rider, the
      // previous rider's answer must never be handed out.
      if (
        last &&
        last.key === key &&
        t - last.at < reuseMs &&
        (after === undefined || last.startedAt >= after)
      ) {
        return Promise.resolve(last.value);
      }
      if (inFlight && inFlight.key === key && (after === undefined || inFlight.startedAt >= after)) {
        return inFlight.promise;
      }
      const startedAt = t;
      const promise = fetcher(key, opts).then((value) => {
        if (!last || last.startedAt <= startedAt) last = { key, startedAt, at: now(), value };
        return value;
      });
      const entry = { key, startedAt, promise };
      inFlight = entry;
      const clear = () => {
        if (inFlight === entry) inFlight = null;
      };
      promise.then(clear, clear);
      return promise;
    },
    invalidate() {
      last = null;
    },
  };
}
