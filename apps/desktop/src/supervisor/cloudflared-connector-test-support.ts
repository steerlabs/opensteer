import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { onTestFinished } from "vitest";
import {
  DesktopPrivateFilesystemError,
  type DesktopPrivateFilesystem,
} from "../secrets/desktop-private-files.js";
import {
  CloudflaredConnectorSupervisor,
  type CloudflaredChildProcess,
  type CloudflaredConnectorStatus,
} from "./cloudflared-connector-supervisor.js";
import type { PersonalHostRuntimeSource } from "./personal-host-runtime.js";

/** One cloudflared the supervisor started. `ready` is what its next local check hears. */
export class TestConnectorProcess extends EventEmitter implements CloudflaredChildProcess {
  /** The mildest signal that ends it; null when none does. */
  endsOn: "SIGTERM" | "SIGKILL" | null = "SIGTERM";
  ready = true;
  running = true;
  readonly stderr = new PassThrough();
  readonly stdout = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.endsOn !== signal && this.endsOn !== "SIGTERM") return true;
    this.running = false;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  }
}

/**
 * Real connector supervisors at their real intervals; only the processes are not. Their files are
 * written at once, so a fake clock needs no real time, and a missing folder is refused as the
 * native helper refuses it.
 */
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
  const connectors = {
    dataDirectory: resourcesDirectory,
    /** Whether any of them can reach the internet, also one that starts now. */
    online: true,
    processes,
    running: () => processes.filter(({ running }) => running),
    supervisor: (options: {
      readonly healthIntervalMs?: number;
      readonly onStatus: (status: CloudflaredConnectorStatus) => void;
      readonly runtime: PersonalHostRuntimeSource;
    }) =>
      new CloudflaredConnectorSupervisor({
        ...options,
        allocateMetricsPort: async () => firstPort + processes.length,
        fetch: async (input) => {
          const asked = processes[Number(new URL(String(input)).port) - firstPort];
          const ready = connectors.online && asked?.running && asked.ready;
          return new Response(null, { status: ready ? 200 : 503 });
        },
        privateFiles: {
          ensureDirectory: async (directory) => void mkdirSync(directory, { recursive: true }),
          removeFile: async (file) => {
            if (!existsSync(path.dirname(file)))
              throw new DesktopPrivateFilesystemError("not-found", "Path does not exist");
            const existed = existsSync(file);
            rmSync(file, { force: true });
            return existed;
          },
          root: resourcesDirectory,
          writeFileAtomic: async (file, content) => writeFileSync(file, content),
        } satisfies Partial<DesktopPrivateFilesystem> as DesktopPrivateFilesystem,
        resourcesDirectory,
        spawn: () => {
          const process = new TestConnectorProcess();
          processes.push(process);
          return process;
        },
      }),
  };
  return connectors;
}
