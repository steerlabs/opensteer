import { ensureMainComputerRow, readMainComputer } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { expect, it, vi } from "vitest";
import { RunFileRelay } from "../agents/run-file-relay.js";
import { builtPluginEngine } from "../runtime/machine-access-protocol.test-support.js";
import {
  claimPrivateMachineOwner,
  startPrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime } from "../runtime/runtime.js";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import { pluginFixture } from "./parts/server-runner.test-support.js";
import { publishSandbox } from "./plugin-publish.test-support.js";
import { PluginService } from "./plugin-service.js";

it("serves an installed plugin page after an ordinary offline start without a lease", async ({
  onTestFinished,
}) => {
  const clone = await cloneTestDatabase("host");
  onTestFinished(() => clone.drop());
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry();
  onTestFinished(() => registry.close());
  const pluginEngine = { ...builtPluginEngine, npmRegistry: registry.origin };
  const relay = new RunFileRelay();
  let files: HomeFilesTransport;
  const host = await startPrivateMachineHost(clone.url, {
    logger: false,
    pluginEngine,
    homeFilesTransport: { relay, requestHomeFile: (...args) => files.requestHomeFile(...args) },
  });
  onTestFinished(() => host.close());
  files = createInProcessHomeFilesTransport({
    relay,
    runnerId: host.agentHome.computerId,
    agentHomePath: host.agentHome.path,
    helperBinary: testNativeFsHelperBinary,
  }).transport;
  const { pluginId } = await publishSandbox(host, {
    name: "Local page",
    folder: "local-page",
    files: [...pluginFixtureFiles(1), { path: "ui/index.html", content: "<h1>Local page</h1>" }],
  });
  await ensureMainComputerRow(host.store.database);
  await host.runtime.close();
  const start = vi.spyOn(PluginService.prototype, "start");
  const offline = await createHostRuntime(host.config, { logger: false, pluginEngine });
  try {
    await offline.listen();
    const headers = await claimPrivateMachineOwner(offline, host.config);
    expect(await readMainComputer(offline.store.database)).toMatchObject({
      leaseUntil: null,
      restoreId: null,
    });
    expect(start).toHaveBeenCalledOnce();
    const view = await testRpcData(
      host.origin,
      "plugins.page.view",
      { pluginId, theme: "dark" },
      { headers },
    );
    const page = await fetch(new URL(view.path, host.origin), { headers });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Local page");
  } finally {
    await offline.close();
  }
}, 120000);
