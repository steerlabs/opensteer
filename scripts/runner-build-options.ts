import type { Plugin } from "esbuild";
import { readOpensteerCliSource } from "../apps/runner/src/agent/opensteer-cli.js";
import { embedSource } from "./embed-source.js";

export const runnerExternals = [
  // Retain SDK JavaScript; distributions exclude its optional Claude executables.
  "@anthropic-ai/claude-agent-sdk",
  // Cursor SDK runs inside an isolated Node worker and resolves `@cursor/sdk` and `@cursor/sdk/sqlite` at runtime.
  "@cursor/sdk",
  // Peer of that SDK; both must see the same module instance.
  "@modelcontextprotocol/sdk",
  // Native image decoder selects platform binaries at runtime.
  "sharp",
  // CJS with dynamic requires of Node builtins; bundling breaks at load.
  "ws",
  // One schema registry per process: bundled copies fail instanceof checks.
  "zod",
] as const;

/**
 * Copilot's SDK can also load its runtime into this process, through a native
 * module. Opensteer starts the person's own CLI instead, so that half stays out.
 * Bundled, its import would run as the Runner loads.
 */
const withoutInProcessCopilot: Plugin = {
  name: "without-in-process-copilot",
  setup(build) {
    build.onResolve({ filter: /\/ffiRuntimeHost\.js$/ }, ({ importer, path }) =>
      importer.includes("copilot-sdk") ? { external: true, path } : undefined,
    );
  },
};

/**
 * What every bundle of the Runner needs to run, whoever builds it: the Runner's
 * own tsup config, the desktop app's worker, the Personal runtime, a test. A
 * bundler that leaves these out produces a Runner that fails as it loads.
 */
export const runnerBuildPlugins: readonly Plugin[] = [
  embedSource("opensteer-cli", "__OPENSTEER_CLI_SOURCE__", () => readOpensteerCliSource()),
  withoutInProcessCopilot,
];
