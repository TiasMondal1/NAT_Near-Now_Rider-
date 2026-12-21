/**
 * Gate for the developer tools screens (app/dev-tools.tsx, app/dev-log.tsx,
 * app/dev-weather.tsx),
 * ported from the shopkeeper app (a86b503).
 *
 * Every build carries the tools and the screens can be opened by deep link
 * (nearandnow-delivery://dev-tools), so each screen renders nothing until this
 * says the tools are unlocked on this phone, and leaves when they are locked,
 * including when they are locked while it is open.
 */
import { useEffect, useState } from "react";
import type { Href } from "expo-router";
import { isDevToolsEnabled, onDevToolsEnabledChange } from "./devTools";
import { goBackOr } from "./navigation";

/**
 * true: unlocked. null: still checking (render nothing). false: on the way out.
 * `leaveTo` is used only when there is no history (a deep link); the default,
 * the splash, routes a signed-in rider to the tabs and anyone else to /phone.
 */
export function useDevToolsUnlocked(leaveTo: Href = "/"): boolean | null {
  const [unlocked, setUnlocked] = useState<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    void isDevToolsEnabled().then((v) => {
      if (alive) setUnlocked(v);
    });
    const off = onDevToolsEnabledChange((v) => {
      if (alive) setUnlocked(v);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  useEffect(() => {
    // Pop when there is history (Profile or the login screen is usually right
    // below), so locking does not stack a second copy; replace only after a
    // deep link.
    if (unlocked === false) goBackOr(leaveTo);
    // leaveTo is a constant per screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked]);

  return unlocked;
}
