import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import type { DesktopPrivateFilesystem } from "../secrets/desktop-private-files.js";
import {
  CloudflaredConnectorSupervisor,
  type CloudflaredChildProcess,
  type CloudflaredConnectorStatus,
} from "./cloudflared-connector-supervisor.js";
import type { PersonalHostRuntimeSource } from "./personal-host-runtime.js";

/** One cloudflared the supervisor started. `ready` is what its next local check hears. */
export class TestConnectorProcess extends EventEmitter implements CloudflaredChildProcess {
  /** Stops only when it is killed outright. */
  ignoresTermination = false;
  ready = true;
  running = true;
  readonly stderr = null;
  readonly stdout = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.ignoresTermination && signal === "SIGTERM") return true;
    this.running = false;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }
}

/** Real connector supervisors at their real intervals; only the processes and files are not. */
export async function testConnectors() {
  const resourcesDirectory = await mkdtemp(path.join(tmpdir(), "opensteer-test-connectors-"));
  onTestFinished(() => rm(resourcesDirectory, { force: true, recursive: true }));
  const directory = path.join(resourcesDirectory, "cloudflared");
  const binary = "fixture-cloudflared";
  await mkdir(directory);
  await writeFile(path.join(directory, "cloudflared"), binary, { mode: 0o755 });
  await writeFile(
    path.join(directory, "release.json"),
    JSON.stringify({
      architecture: arch() === "x64" ? "amd64" : arch(),
      binarySha256: createHash("sha256").update(binary).digest("hex"),
      operatingSystem: platform(),
      schemaVersion: 1,
      version: "2026.8.0",
    }),
  );
  /** Every process so far, by its order: each answers its checks on a port of its own. */
  const processes: TestConnectorProcess[] = [];
  const firstPort = 20_000;
  return {
    processes,
    running: () => processes.filter(({ running }) => running),
    supervisor: (options: {
      readonly onStatus: (status: CloudflaredConnectorStatus) => void;
      readonly runtime: PersonalHostRuntimeSource;
    }) =>
      new CloudflaredConnectorSupervisor({
        ...options,
        allocateMetricsPort: async () => firstPort + processes.length,
        fetch: async (input) => {
          const asked = processes[Number(new URL(String(input)).port) - firstPort];
          return new Response(null, { status: asked?.running && asked.ready ? 200 : 503 });
        },
        privateFiles: {
          ensureDirectory: async () => undefined,
          removeFile: async () => undefined,
          root: resourcesDirectory,
          writeFileAtomic: async () => undefined,
        } as unknown as DesktopPrivateFilesystem,
        resourcesDirectory,
        spawn: () => {
          const process = new TestConnectorProcess();
          processes.push(process);
          return process;
        },
      }),
  };
}
