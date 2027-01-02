import { defineConfig } from "tsup";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { nodeApp } from "../../scripts/tsup-node-app.js";
import { runnerBuildPlugins, runnerExternals } from "../../scripts/runner-build-options.js";

import { stagePasskeysAddon } from "./scripts/build-passkeys-addon.js";
import { signingBuildPlugin } from "./scripts/signing-build-plugin.js";

export default defineConfig([
  nodeApp({
    entry: ["src/main.ts", "src/release-artifact-worker.ts", "src/runner-worker.ts"],
    esbuildPlugins: [signingBuildPlugin(), ...runnerBuildPlugins],
    define: {
      "process.env.VITE_OPENSTEER_HOME_WAKE": JSON.stringify(
        process.env.VITE_OPENSTEER_HOME_WAKE ?? "",
      ),
    },
    metafile: true,
    external: [...runnerExternals],
    optional: [
      // Electron supplies this module itself; it is never installed with the app.
      "electron",
    ],
    onSuccess: async () => {
      await stagePasskeysAddon();
      await mkdir("dist", { recursive: true });
      const releaseTarget = path.join("dist", "desktop-release.json");
      // Release builds copy the manifest prepare-release-resources staged and
      // validated. This config loads without the workspace's TypeScript sources,
      // so it never imports them; development builds drop the feed and the
      // production services, so they never update or reach the real Account.
      if (process.env.OPENSTEER_DESKTOP_RELEASE === "1") {
        await copyFile(path.join("generated-resources", "desktop", "release.json"), releaseTarget);
      } else {
        const release = JSON.parse(
          await readFile(path.join("src", "releases", "desktop-release.json"), "utf8"),
        ) as Record<string, unknown>;
        delete release.updates;
        delete release.accountUrl;
        delete release.portalUrl;
        await writeFile(releaseTarget, JSON.stringify(release, null, 2) + "\n");
      }
    },
  }),
  {
    clean: false,
    esbuildPlugins: [signingBuildPlugin()],
    entry: {
      "autofill-preload": "src/browser/autofill-preload.ts",
      "glass-preload": "src/browser/glass-preload.ts",
      "menu-bar-preload": "src/app/menu-bar-preload.ts",
      "browser-page-preload": "src/browser/browser-page-preload.ts",
      "browser-media-encoder-preload": "src/browser/capture/encoder-preload.ts",
      "chrome-extension-api-preload": "src/browser/extensions/chrome-extension-api-preload.ts",
      "chrome-web-store-preload": "src/browser/extensions/chrome-web-store-preload.ts",
      preload: "src/preload.ts",
    },
    // A sandboxed preload cannot resolve ordinary Node packages. Keep this
    // bridge self-contained and leave only Electron's provided API external.
    external: ["electron"],
    format: ["cjs"],
    noExternal: [/^@opensteer\//, "zod"],
    outExtension: () => ({ js: ".cjs" }),
    sourcemap: true,
    target: "node24",
  },
  {
    clean: false,
    esbuildPlugins: [signingBuildPlugin()],
    entry: {
      "browser-media-encoder-page": "src/browser/capture/encoder-page.ts",
      "browser-media-encoder-worker": "src/browser/capture/encoder-worker.ts",
    },
    format: ["iife"],
    noExternal: [/.*/],
    outExtension: () => ({ js: ".js" }),
    platform: "browser",
    sourcemap: true,
    splitting: false,
    target: "es2024",
  },
]);
