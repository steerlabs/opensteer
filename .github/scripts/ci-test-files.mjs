import testExtraInputs from "./ci-test-extra-inputs.json" with { type: "json" };
export { testExtraInputs };
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
// Shared by Vitest discovery and the dependency-free CI/local lane selector.
export const integrationTestInclude = [
  "apps/**/*.integration.test.ts",
  "apps/**/*.integration.test.tsx",
  "packages/**/*.integration.test.ts",
  "tests/**/*.integration.test.ts",
];
export const realBrowserTests = [
  "apps/browser-runtime/src/browser/agent-cursor.test.ts",
  "apps/browser-runtime/src/browser/browser-test-lifecycle.test.ts",
  "apps/browser-runtime/src/browser/chromium-clipboard.test.ts",
  "apps/browser-runtime/src/browser/chromium-follow-view.test.ts",
  "apps/browser-runtime/src/browser/chromium-popup-follow.test.ts",
  "apps/browser-runtime/src/browser/chromium-renderer-leak.test.ts",
  "apps/browser-runtime/src/browser/chromium-runtime.test.ts",
  "apps/browser-runtime/src/browser/chromium-restart.test.ts",
  "apps/browser-runtime/src/browser/chromium-tab-identity.test.ts",
  "apps/browser-runtime/src/browser/chromium-tab-sleep.test.ts",
  "apps/browser-runtime/src/browser/chromium-teardown.test.ts",
  "apps/browser-runtime/src/browser/chromium-viewport-capture.test.ts",
  "apps/browser-runtime/src/browser/drag-cancel.test.ts",
  "apps/browser-runtime/src/browser/editing.test.ts",
  "apps/browser-runtime/src/browser/favicon.test.ts",
  "apps/browser-runtime/src/browser/harness-actions-deadlines.test.ts",
  "apps/browser-runtime/src/browser/harness-actions-input-lifecycle.test.ts",
  "apps/browser-runtime/src/browser/harness-actions.test.ts",
  "apps/browser-runtime/src/browser/home-refusal.test.ts",
  "apps/browser-runtime/src/browser/own-sign-in.test.ts",
  "apps/browser-runtime/src/browser/navigation.test.ts",
  "apps/browser-runtime/src/browser/passkey-provider.test.ts",
  "apps/browser-runtime/src/browser/person-save.test.ts",
  "apps/browser-runtime/src/browser/playwright-cdp.test.ts",
  "apps/browser-runtime/src/browser/session-files.test.ts",
  "apps/browser-runtime/tests/standard-clients-own-pages.test.ts",
  "apps/browser-runtime/tests/standard-clients.test.ts",
  "apps/control-plane/src/auth/sign-in-return.chromium.test.ts",
  "apps/control-plane/src/cloud-computers/browser-stop.chromium.test.ts",
  "apps/control-plane/src/portal/asks-again.chromium.test.ts",
  "apps/control-plane/src/portal/handoff-origin.chromium.test.ts",
  "apps/host/src/server/home-entry.chromium.test.ts",
  "apps/host/src/server/sign-out-origin.chromium.test.ts",
  "apps/host/src/visuals/page.chromium.test.ts",
  "apps/host/src/visuals/preview.chromium.test.ts",
  "apps/host/src/visuals/runtime.chromium.test.ts",
  "apps/web/src/components/apps/app-isolation.test.ts",
  "apps/web/src/components/browser/hosted-frame-host.chromium.test.ts",
  "apps/web/src/components/browser/hosted-page-focus.chromium.test.ts",
  "apps/web/src/components/dialog.chromium.test.ts",
  "apps/web/src/start-picture.chromium.test.ts",
  "apps/web/src/start-watch.chromium.test.ts",
  "apps/web/src/ui/address-text.chromium.test.tsx",
  "apps/web/src/components/workspace/workspace-tabs-chromium.interaction.test.tsx",
  "tests/browser-page-permissions.test.ts",
  "tests/browser-repl.test.ts",
  "tests/editing-far-model.test.ts",
  "tests/first-draft.chromium.test.ts",
  "tests/home-samesite.chromium.test.ts",
  "tests/passkey-relay-provider.test.ts",
  "tests/passkey-routing.test.ts",
  "tests/voice-media.chromium.test.ts",
];
export const defaultTestInclude = [
  "apps/**/*.test.ts",
  "apps/**/*.test.tsx",
  "packages/**/*.test.ts",
  "evals/**/*.test.ts",
  "tests/**/*.test.ts",
];
// These need Darwin: kernel locks (holdStorageLock in scripts/test-vm/retention.ts,
// kernelLock.ts), BSD group inheritance, the Mac helpers, or the Swift wire core. Elsewhere
// they skip every case, so Linux shards leave them out and the native-mac lane runs them.
export const darwinOnlyTests = [
  "tests/storage-retention.test.ts",
  "tests/desktop-public-release.test.ts",
  "tests/desktop-update-archive.test.ts",
  "tests/kernel-lock.test.ts",
  "tests/vm-slot-queue.test.ts",
  "tests/mac-app-delivery.test.ts",
  "tests/iphone-apps-wire.test.ts",
  "tests/workerd-macos-minos.test.ts",
  "apps/desktop/src/browser-exit/macos.test.ts",
  "apps/desktop/src/computer-use/computer-use-service.test.ts",
  "apps/desktop/src/passwords/broker-client.test.ts",
  "apps/desktop/src/plugin-apps/plugin-apps.test.ts",
  "apps/desktop/src/plugin-apps/takeover.test.ts",
  "apps/desktop/scripts/codesign-requirement.test.ts",
  "apps/host/src/plugins/parts/builtin-mcp-wire.test.ts",
];
// Opt-in measurements that skip every case unless their benchmark command supplies options, so
// integration discovery leaves them out: `pnpm bench:mobile-network`,
// OPENSTEER_PERSONAL_STATE_PERF=1 and OPENSTEER_PERSONAL_WRITE_PERF=1.
export const optInIntegrationBenchmarks = [
  "packages/database/src/personal-state-performance.integration.test.ts",
  "packages/database/src/personal-write-performance.integration.test.ts",
];
// These need the integration lane's time, not its database: they write and verify a package
// of the most files one may hold, over 10,000 real files each, start a plugin engine on a database
// of its own, or wait for real processes to finish (a sign-in renewal).
export const fileBoundIntegrationTests = [
  "apps/host/src/plugins/folder-plugin-package.integration.test.ts",
  "apps/runner/src/runtime/sign-in-renewal.integration.test.ts",
  "apps/runner/src/skills/plugin-cache.integration.test.ts",
  "packages/agent-plugins/src/loader.integration.test.ts",
  "packages/database/src/load-order.integration.test.ts",
  "packages/plugin-engine/sdk/src/implementation/idle-engine.integration.test.ts",
];
// Real Windows behaviour (the supervisor's Job, cmd, junctions, a non-administrator token).
// Only the native-windows lane runs them, through vitest.windows.config.ts.
export const windowsTestInclude = [
  "apps/**/*.windows.test.ts",
  "packages/**/*.windows.test.ts",
  "tests/**/*.windows.test.ts",
];
export const defaultTestExclude = [
  "**/*.integration.test.*",
  "**/*.gui.test.*",
  "**/*.engine.test.ts",
  "**/*.device.test.ts",
  "**/*.soak.test.ts",
  // Windows-real tests run on the Windows job through vitest.windows.config.ts.
  "**/*.windows.test.ts",
  // VM journeys select their own config inside pnpm test:vm.
  "**/*.vm.test.*",
];
// The native-mac lane runs `node .github/scripts/ci-test-files.mjs darwin-only`.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-test-files.mjs darwin-only\nPrints the test files owned by the native macOS lane.",
    );
    process.exit(0);
  }
  if (process.argv[2] !== "darwin-only") throw new Error("Usage: ci-test-files.mjs darwin-only");
  console.log(darwinOnlyTests.join("\n"));
}
