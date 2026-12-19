import type { Plugin } from "esbuild";
import { readBrowserGuestModules } from "../apps/host/src/browser-use/browser-guest-source.js";
import { readDefaultPluginSources } from "../apps/host/src/plugins/default-plugin-source.js";
import {
  checkoutSourceRevision,
  validSourceRevision,
} from "../apps/host/src/ui/source-revision.js";
import { readVisualFont } from "../apps/host/src/visuals/font.js";
import { embedSource } from "./embed-source.js";
import { pluginEngineBuildPlugin } from "./plugin-engine/node-build.js";

/**
 * What every bundle of the Host needs to run, whoever builds it: the Host's own
 * tsup config, the desktop Personal runtime, a test. A bundler that leaves
 * these out produces a Host that fails as it loads.
 */
export const hostBuildPlugins: readonly Plugin[] = [
  pluginEngineBuildPlugin,
  embedSource(
    "host-source-revision",
    "__OPENSTEER_HOST_SOURCE_REVISION__",
    () =>
      validSourceRevision(process.env.OPENSTEER_SOURCE_REVISION) ??
      checkoutSourceRevision(process.cwd()),
  ),
  embedSource("browser-guest-modules", "__OPENSTEER_BROWSER_GUEST_MODULES__", () =>
    readBrowserGuestModules(),
  ),
  embedSource("default-plugins", "__OPENSTEER_DEFAULT_PLUGIN_SOURCES__", () =>
    readDefaultPluginSources(),
  ),
  embedSource("visual-font", "__OPENSTEER_VISUAL_FONT__", () => readVisualFont()),
];
