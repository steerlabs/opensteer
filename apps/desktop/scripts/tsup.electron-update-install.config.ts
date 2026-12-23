import type { Options } from "tsup";
import { electronSmokeBanner } from "./electron-smoke-banner.js";

// The driver supplies a fresh output directory shared by both versions.
export default {
  config: false,
  entry: ["scripts/electron-update-install-smoke.ts"],
  external: ["electron"],
  banner: electronSmokeBanner,
  format: ["esm"],
  noExternal: [/^electron-updater/, /^@opensteer\//],
  outExtension: () => ({ js: ".mjs" }),
  platform: "node",
  removeNodeProtocol: false,
  target: "node24",
} satisfies Options;
