import { pluginFrameworkTests } from "./packages/plugin-framework/testing/plugin.ts";
import CiSequencer from "./scripts/ci-sequencer.js";
import "./apps/desktop/vitest.config.js";
import {
  darwinOnlyTests,
  realBrowserTests,
  defaultTestInclude,
  defaultTestExclude,
} from "./.github/scripts/ci-test-files.mjs";
import { availableParallelism, homedir } from "node:os";
import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [pluginFrameworkTests],
  // Vitest runs last-failed, then slowest, files first from the results it keeps
  // here, keyed by path relative to the root; outside the checkout, fresh worktrees
  // inherit them.
  cacheDir: path.join(homedir(), ".cache/opensteer/vitest/unit"),
  resolve: {
    alias: { electron: path.resolve(import.meta.dirname, "tests/electron-unit.test-support.ts") },
  },
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
    },
    // Date-formatting assertions must not depend on the machine's timezone.
    env: { TZ: "UTC" },
    environment: "node",
    // Engine qualification drives real engines on real accounts: `pnpm test:engines`.
    // Device tests drive a real Android phone or emulator: `pnpm test:agent-phone`.
    exclude: [
      ...configDefaults.exclude,
      ...defaultTestExclude,
      ...realBrowserTests,
      ...(process.platform === "darwin" ? [] : darwinOnlyTests),
    ],
    include: defaultTestInclude,
    // Other work and agents run beside these workers; leave cores for them.
    maxWorkers: Math.max(2, Math.floor(availableParallelism() / 3)),
    sequence: { sequencer: CiSequencer },
    setupFiles: ["./tests/process-supervisor-setup.test-support.ts"],
    pool: "forks",
    retry: 0,
    runner: "./scripts/quarantine-runner.ts",
    restoreMocks: true,
  },
});
