import { defineConfig } from "tsup";

const outDir = process.env.OPENSTEER_ELECTRON_UPDATE_NETWORK_OUTDIR ?? ".electron-update-network";

export default defineConfig({
  clean: true,
  entry: ["scripts/electron-update-network-smoke.ts"],
  external: ["electron"],
  banner: {
    js: "import { createRequire as __smokeCreateRequire } from 'node:module'; const require = __smokeCreateRequire(import.meta.url);",
  },
  format: ["esm"],
  noExternal: [/^@opensteer\//],
  outDir,
  outExtension: () => ({ js: ".mjs" }),
  platform: "node",
  removeNodeProtocol: false,
  sourcemap: true,
  target: "node24",
});
