import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { processStopTimeoutMs } from "@opensteer/shared/processControl";
import { expect, it, vi } from "vitest";
import { PluginService } from "./plugin-service.js";

vi.mock("./engine-storage.js", () => ({ engineActiveVersions: async () => new Map() }));
vi.mock("./engine-resources.js", async (original) => ({
  ...(await original<typeof import("./engine-resources.js")>()),
  pluginEngineUnavailableReason: async () => undefined,
}));

it("ends an engine that does not stop by itself while the Host still has time to close", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "plugin-shutdown-"));
  context.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const entry = join(directory, "engine.mjs");
  await writeFile(
    entry,
    `process.on("message", ({ type, id, operation }) => {
      if (type === "init") process.send({ type: "ready", pid: process.pid, startupMs: 0 });
      if (type === "request") process.send({ type: "result", id, operation, result: { pid: process.pid, rss: 1, startupMs: 0 } });
    });`,
  );
  const service = new PluginService({
    releaseVersion: "1.0.0",
    processEntry: pathToFileURL(entry),
    databaseUrl: "postgres://unused.invalid/unused",
    dataDirectory: directory,
    owner: "owner",
    origin: "https://fixture.invalid",
    credentialKey: new Uint8Array(32),
  });
  const { pid } = await service.health({}, { caller: "owner", mode: "automatic" });

  const started = performance.now();
  await service.close();

  expect(performance.now() - started).toBeLessThan(processStopTimeoutMs - 1_000);
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
});
