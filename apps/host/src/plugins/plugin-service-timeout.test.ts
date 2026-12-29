import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { noCompanyInEngine } from "./engine-protocol.js";
import { PluginService } from "./plugin-service.js";

const readinessGate = vi.hoisted(() => ({
  onStart: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("./engine-resources.js", () => ({ pluginEngineUnavailableReason: async () => undefined }));
vi.mock("./engine-storage.js", () => ({
  engineActiveVersions: async () => new Map(),
  engineDemand: async () => ({ busy: false, dueInMs: null }),
  engineInventoryEmpty: async () => false,
}));
vi.mock("@opensteer/shared/withTimeout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opensteer/shared/withTimeout")>();
  return {
    ...actual,
    withTimeout: <T>(
      operation: Promise<T>,
      timeoutMs: number,
      options: Parameters<typeof actual.withTimeout>[2],
    ): Promise<T> => {
      if (timeoutMs === 30_000 && readinessGate.onStart) {
        const wait = readinessGate.onStart;
        readinessGate.onStart = undefined;
        return Promise.race([
          operation,
          wait().then(() => {
            void operation.catch(() => undefined);
            throw options.timeoutError();
          }),
        ]);
      }
      return actual.withTimeout(operation, timeoutMs, options);
    },
  };
});

it.skipIf(process.platform === "win32")(
  "restarts after a timed-out engine start that ignores SIGTERM instead of disabling plugins",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-timeout-test-"));
    const markerPath = join(directory, "first-started");
    const entryPath = join(directory, "stub-engine.mjs");
    await writeFile(
      entryPath,
      `import { closeSync, openSync } from "node:fs";
process.on("SIGTERM", () => {});
const marker = ${JSON.stringify(markerPath)};
let first = false;
try {
  closeSync(openSync(marker, "wx"));
  first = true;
} catch {}
if (first) {
  setInterval(() => {}, 60_000);
} else {
  process.removeAllListeners("SIGTERM");
  process.on("message", (message) => {
    if (message?.type === "init") {
      process.send?.({ type: "ready", pid: process.pid, startupMs: 1 });
    } else if (message?.type === "stop") {
      process.exit(0);
    } else if (message?.type === "request" && message.operation === "health") {
      process.send?.({
        type: "result",
        id: message.id,
        operation: message.operation,
        result: { pid: process.pid, rss: 1, startupMs: 1 },
      });
    }
  });
}
`,
    );

    const service = new PluginService({
      processEntry: pathToFileURL(entryPath),
      databaseUrl: "postgres://unused.invalid/unused",
      dataDirectory: directory,
      owner: "owner",
      credentialKey: new Uint8Array(32),
      origin: "https://fixture.invalid",
      company: async () => noCompanyInEngine,
    });
    const caller = { caller: "owner", mode: "automatic" } as const;
    readinessGate.onStart = () => vi.waitFor(() => access(markerPath), { timeout: 4_000 });
    try {
      await expect(service.health({}, caller)).rejects.toThrow("Plugin engine readiness timed out");
      // The end of the first one can be heard a moment later.
      await vi.waitFor(
        async () =>
          expect(await service.health({}, caller)).toMatchObject({
            pid: expect.any(Number),
            rss: 1,
            startupMs: 1,
          }),
        { timeout: 4_000 },
      );
      expect(service.state().status).toBe("ready");
    } finally {
      readinessGate.onStart = undefined;
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")(
  "still disables plugins after three timed-out starts in a row",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-three-timeouts-"));
    const entryPath = join(directory, "stub-engine-hang.mjs");
    let launches = 0;
    const markerPath = (n: number) => join(directory, `started-${n}`);
    await writeFile(
      entryPath,
      `import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
process.on("SIGTERM", () => {});
for (let n = 1; n <= 3; n += 1) {
  try {
    closeSync(openSync(join(${JSON.stringify(directory)}, \`started-\${n}\`), "wx"));
    break;
  } catch {}
}
setInterval(() => {}, 60_000);
`,
    );

    const service = new PluginService({
      processEntry: pathToFileURL(entryPath),
      databaseUrl: "postgres://unused.invalid/unused",
      dataDirectory: directory,
      owner: "owner",
      credentialKey: new Uint8Array(32),
      origin: "https://fixture.invalid",
      company: async () => noCompanyInEngine,
    });
    const caller = { caller: "owner", mode: "automatic" } as const;
    const armNextTimeout = () => {
      launches += 1;
      const target = markerPath(launches);
      readinessGate.onStart = async () => {
        await vi.waitFor(() => access(target), { timeout: 4_000 });
        if (launches < 3) armNextTimeout();
      };
    };
    armNextTimeout();
    try {
      await expect(service.health({}, caller)).rejects.toThrow("Plugin engine readiness timed out");
      await vi.waitFor(() => expect(service.state().status).toBe("unavailable"), {
        timeout: 4_000,
      });
      expect(service.state().reason).toBe("Plugin engine repeatedly stopped");
    } finally {
      readinessGate.onStart = undefined;
      await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
