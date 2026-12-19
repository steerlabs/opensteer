import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** Every Host bundle defines this through `hostBuildPlugins`. */
declare const __OPENSTEER_VISUAL_FONT__: string | undefined;

/** Inter's Latin subset, base64, from the installed package: what source runs read and each build embeds. */
export function readVisualFont(): string {
  return readFileSync(
    createRequire(import.meta.url).resolve(
      "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2",
    ),
    "base64",
  );
}

/** The typeface visuals carry, since they run with no network to fetch one from. */
export const visualFont: string = (() => {
  if (typeof __OPENSTEER_VISUAL_FONT__ !== "undefined") return __OPENSTEER_VISUAL_FONT__;
  try {
    return readVisualFont();
  } catch (cause) {
    throw new Error(
      "This Host carries no visual font: bundle it with hostBuildPlugins (scripts/host-build-options.ts)",
      { cause },
    );
  }
})();
