import { build, defineConfig } from "tsup";

const outDir =
  process.env.OPENSTEER_ELECTRON_CAPTURE_LIFECYCLE_OUTDIR ?? ".electron-capture-lifecycle";

export default defineConfig({
  clean: true,
  entry: ["scripts/electron-capture-lifecycle-smoke.ts"],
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
  onSuccess: async () => {
    await Promise.all([
      build({
        clean: false,
        config: false,
        entry: {
          "browser-media-encoder-page": "src/browser/capture/encoder-page.ts",
          "browser-media-encoder-worker": "src/browser/capture/encoder-worker.ts",
        },
        format: ["iife"],
        noExternal: [/.*/],
        outDir,
        outExtension: () => ({ js: ".js" }),
        platform: "browser",
        silent: true,
        splitting: false,
        target: "es2024",
      }),
      build({
        clean: false,
        config: false,
        entry: {
          "browser-media-encoder-preload": "src/browser/capture/encoder-preload.ts",
        },
        external: ["electron"],
        format: ["cjs"],
        noExternal: [/^@opensteer\//],
        outDir,
        outExtension: () => ({ js: ".cjs" }),
        platform: "node",
        silent: true,
        target: "node24",
      }),
    ]);
  },
});
