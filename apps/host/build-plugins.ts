import type { Plugin } from "esbuild";
import { pluginEngineBuildPlugin } from "../../scripts/plugin-engine/node-build.js";
import { readBrowserGuestModules } from "./src/browser-use/browser-guest-source.js";

/** Inlines the Browser Harness guest modules, which otherwise load from the checkout. */
const browserGuestSourcePlugin: Plugin = {
  name: "browser-guest-source",
  setup(build) {
    const source = JSON.stringify(readBrowserGuestModules());
    build.initialOptions.define = {
      ...build.initialOptions.define,
      __OPENSTEER_BROWSER_GUEST_MODULES__: source,
    };
    build.onEnd((result) =>
      result.errors.length === 0 && source !== JSON.stringify(readBrowserGuestModules())
        ? { errors: [{ text: "Browser harness source changed during the Host build." }] }
        : undefined,
    );
  },
};

/**
 * Every esbuild plugin a runnable Host bundle needs. The Host's own build
 * (`tsup.config.ts`) and the desktop's personal runtime
 * (`apps/desktop/scripts/build-personal-runtime.ts`) both bundle the Host with
 * exactly this list, so the packaged Host cannot lose one the Host build has.
 */
export const hostBundlePlugins: readonly Plugin[] = [
  pluginEngineBuildPlugin,
  browserGuestSourcePlugin,
];
