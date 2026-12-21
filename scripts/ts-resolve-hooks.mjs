/**
 * Lets the plain-Node check scripts load app modules that import their
 * siblings without an extension (`import … from "./pollGuard"`), as Metro and
 * TypeScript allow but Node's ESM loader does not: an extensionless relative
 * import that has a matching .ts file resolves to it.
 *
 * Import this first, then load the module under test with `await import()`:
 * static imports are all resolved before any module body runs.
 */
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
});
