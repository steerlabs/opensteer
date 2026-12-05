import type { Plugin } from "esbuild";
import { readBrowserGuestModules } from "../apps/host/src/browser-use/browser-guest-source.js";
import { embedSource } from "./embed-source.js";
import { pluginEngineBuildPlugin } from "./plugin-engine/node-build.js";

/**
 * What every bundle of the Host needs to run, whoever builds it: the Host's own
 * tsup config, the desktop Personal runtime, a test. A bundler that leaves
 * these out produces a Host that fails as it loads.
 */
export const hostBuildPlugins: readonly Plugin[] = [
  pluginEngineBuildPlugin,
  embedSource("browser-guest-modules", "__OPENSTEER_BROWSER_GUEST_MODULES__", () =>
    readBrowserGuestModules(),
  ),
];
