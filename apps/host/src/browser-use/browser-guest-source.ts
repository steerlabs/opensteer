import { readFileSync } from "node:fs";

export const browserGuestModuleNames = [
  "page.mjs",
  "page-functions.mjs",
  "keyboard-layout.mjs",
] as const;

export type BrowserGuestModules = Readonly<Record<string, string>>;

/** Every Host bundle defines this through `hostBuildPlugins`. */
declare const __OPENSTEER_BROWSER_GUEST_MODULES__: BrowserGuestModules | undefined;

/** The guest modules as the checkout has them: what source runs read and each build embeds. */
export function readBrowserGuestModules(): BrowserGuestModules {
  return Object.fromEntries(
    browserGuestModuleNames.map((name) => [
      name,
      readFileSync(new URL(`../../../runner/browser-harness/${name}`, import.meta.url), "utf8"),
    ]),
  );
}

/**
 * The browser harness modules a script's guest loads, by file name. Resolved as
 * the Host loads, so a bundle built without them never starts instead of
 * failing on the first browser call.
 */
export const browserGuestModules: BrowserGuestModules = (() => {
  if (typeof __OPENSTEER_BROWSER_GUEST_MODULES__ !== "undefined")
    return __OPENSTEER_BROWSER_GUEST_MODULES__;
  try {
    return readBrowserGuestModules();
  } catch (cause) {
    throw new Error(
      "This Host carries no browser guest modules: bundle it with hostBuildPlugins (scripts/host-build-options.ts)",
      { cause },
    );
  }
})();
