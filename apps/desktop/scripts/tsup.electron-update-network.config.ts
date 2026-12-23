import { electronSmokeBanner } from "./electron-smoke-banner.js";
import { defineConfig } from "tsup";

const outDir = process.env.OPENSTEER_ELECTRON_UPDATE_NETWORK_OUTDIR ?? ".electron-update-network";

export default defineConfig({
  clean: true,
  entry: ["scripts/electron-update-network-smoke.ts"],
  external: ["electron"],
  banner: electronSmokeBanner,
  format: ["esm"],
  noExternal: [/^@opensteer\//],
  outDir,
  outExtension: () => ({ js: ".mjs" }),
  platform: "node",
  removeNodeProtocol: false,
  sourcemap: true,
  target: "node24",
});
