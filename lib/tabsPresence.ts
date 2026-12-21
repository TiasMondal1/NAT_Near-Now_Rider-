/**
 * Whether the main tabs are mounted anywhere in the root stack (ported from
 * the shopkeeper app, a1cf6de). A counter, not a flag: during a replace two
 * copies can briefly exist.
 *
 * Used by lib/navigation.ts openHome / openTab: with the tabs in the stack
 * they go back to them; without, the tabs replace the stack. Pushing them
 * stacked a second copy (two Homes, two GPS loops, two offer rings), and
 * replacing into them left a verification screen underneath, so back from
 * Home went there instead of leaving the app.
 */
let tabsMounted = 0;
let mountWaiters: (() => void)[] = [];

/** Call on TabLayout mount; the returned function on unmount. */
export function noteTabsMounted(): () => void {
  tabsMounted += 1;
  const waiters = mountWaiters;
  mountWaiters = [];
  waiters.forEach((run) => run());
  let done = false;
  return () => {
    if (done) return;
    done = true;
    tabsMounted -= 1;
  };
}

export function areTabsMounted(): boolean {
  return tabsMounted > 0;
}

/**
 * Run `run` once the tabs are mounted (at once if they are), or after
 * `timeoutMs` if they never mount (the splash went to a verification screen).
 * For the cold-start push replay: the splash's replace into the tabs has not
 * rendered yet, and acting before it replaced the new tabs with a second copy.
 */
export function whenTabsMounted(run: () => void, timeoutMs: number): void {
  if (tabsMounted > 0) {
    run();
    return;
  }
  let fired = false;
  const once = () => {
    if (fired) return;
    fired = true;
    clearTimeout(timer);
    mountWaiters = mountWaiters.filter((w) => w !== once);
    run();
  };
  const timer = setTimeout(once, timeoutMs);
  mountWaiters.push(once);
}
