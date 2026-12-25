import { defineConfig } from "tsup";
import { nodeApp } from "../../scripts/tsup-node-app.js";
import { runnerBuildPlugins, runnerExternals } from "../../scripts/runner-build-options.js";

export default defineConfig(
  nodeApp({
    entry: ["src/main.ts", "src/receive-agent-home-main.ts", "src/verify-harness-runtimes-main.ts"],
    esbuildPlugins: [...runnerBuildPlugins],
    external: runnerExternals,
  }),
);
