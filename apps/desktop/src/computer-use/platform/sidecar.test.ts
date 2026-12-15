import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputerUseHelperFailure } from "../helper-client.js";
import { linuxComputerUseStrategy } from "./linux.js";
import {
  PortableComputerUseSidecar,
  portableComputerUseDriverKeepsStopping,
  portableComputerUseHelperChanged,
  portableComputerUseHelperLocation,
  portableComputerUseHelperNotBuilt,
  portableComputerUseHelperNotShipped,
  resolvePortableComputerUseHelper,
  type PortableComputerUseHelperFiles,
  type PortableComputerUseSidecarOptions,
  type PortableComputerUseSidecarState,
} from "./sidecar.js";
import { windowsComputerUseStrategy } from "./windows.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("where a Windows or Linux build keeps its computer use driver", () => {
  it("finds a packaged driver in resources and a development one in generated-native", () => {
    expect(
      portableComputerUseHelperLocation({
        platform: "win32",
        arch: "x64",
        packaged: true,
        resourcesPath: "C:\\Program Files\\Opensteer\\resources",
        developmentRoot: "C:\\src\\opensteer",
      }),
    ).toEqual({
      packaged: true,
      executable:
        "C:\\Program Files\\Opensteer\\resources\\computer-use\\opensteer-computer-use.exe",
      releaseManifest: "C:\\Program Files\\Opensteer\\resources\\computer-use\\release.json",
    });
    expect(
      portableComputerUseHelperLocation({
        platform: "linux",
        arch: "x64",
        packaged: false,
        resourcesPath: undefined,
        developmentRoot: "/src/opensteer",
      }),
    ).toEqual({
      packaged: false,
      executable: "/src/opensteer/apps/desktop/generated-native/linux-amd64/opensteer-computer-use",
      releaseManifest: null,
    });
    expect(
      portableComputerUseHelperLocation({
        platform: "win32",
        arch: "arm64",
        packaged: false,
        resourcesPath: undefined,
        developmentRoot: "C:\\src\\opensteer",
      })?.executable,
    ).toBe(
      "C:\\src\\opensteer\\apps\\desktop\\generated-native\\windows-arm64\\opensteer-computer-use.exe",
    );
  });

  it("has none for a CPU it is not built for, or a packaged app without resources", () => {
    const base = { platform: "linux", developmentRoot: "/src", resourcesPath: undefined } as const;
    expect(portableComputerUseHelperLocation({ ...base, arch: "ia32", packaged: false })).toBe(
      null,
    );
    expect(portableComputerUseHelperLocation({ ...base, arch: "x64", packaged: true })).toBe(null);
  });
});

describe("which driver a build may launch", () => {
  const binary = Buffer.from("\x7fELF a computer use driver");
  const digest = createHash("sha256").update(binary).digest("hex");
  const packaged = {
    packaged: true,
    executable: "/opt/Opensteer/resources/computer-use/opensteer-computer-use",
    releaseManifest: "/opt/Opensteer/resources/computer-use/release.json",
  };
  const development = { ...packaged, packaged: false, releaseManifest: null };
  const linux = { platform: "linux", arch: "x64" } as const;

  function files(entries: Record<string, Buffer | string>): PortableComputerUseHelperFiles {
    return {
      isFile: async (file) => file in entries,
      read: async (file) => {
        const entry = entries[file];
        if (entry === undefined) throw new Error("ENOENT");
        return Buffer.isBuffer(entry) ? entry : Buffer.from(entry);
      },
    };
  }
  const manifest = (fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      architecture: "amd64",
      binarySha256: digest,
      operatingSystem: "linux",
      schemaVersion: 1,
      ...fields,
    });

  it("launches a packaged driver only while it still has the digest its release pinned", async () => {
    await expect(
      resolvePortableComputerUseHelper(
        packaged,
        linux,
        files({ [packaged.executable]: binary, [packaged.releaseManifest]: manifest() }),
      ),
    ).resolves.toEqual({ kind: "found", executable: packaged.executable });

    const changed = { kind: "unavailable", reason: portableComputerUseHelperChanged };
    for (const release of [
      manifest({ binarySha256: "0".repeat(64) }),
      manifest({ architecture: "arm64" }),
      manifest({ operatingSystem: "win32" }),
      manifest({ schemaVersion: 2 }),
      manifest({ binarySha256: "not a digest" }),
      "not json",
    ])
      await expect(
        resolvePortableComputerUseHelper(
          packaged,
          linux,
          files({ [packaged.executable]: binary, [packaged.releaseManifest]: release }),
        ),
      ).resolves.toEqual(changed);
    await expect(
      resolvePortableComputerUseHelper(packaged, linux, files({ [packaged.executable]: binary })),
    ).resolves.toEqual(changed);
  });

  it("says why there is no driver, in words that fit the build, and never fails", async () => {
    await expect(resolvePortableComputerUseHelper(packaged, linux, files({}))).resolves.toEqual({
      kind: "unavailable",
      reason: portableComputerUseHelperNotShipped,
    });
    await expect(resolvePortableComputerUseHelper(development, linux, files({}))).resolves.toEqual({
      kind: "unavailable",
      reason: portableComputerUseHelperNotBuilt,
    });
    await expect(resolvePortableComputerUseHelper(null, linux, files({}))).resolves.toEqual({
      kind: "unavailable",
      reason: portableComputerUseHelperNotShipped,
    });
    // A development build launches what its own build wrote; nothing pins it.
    await expect(
      resolvePortableComputerUseHelper(
        development,
        linux,
        files({ [development.executable]: "anything" }),
      ),
    ).resolves.toEqual({ kind: "found", executable: development.executable });
  });
});

class FakeChild extends EventEmitter {
  readonly pid: number;
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly signals: (NodeJS.Signals | number | undefined)[] = [];
  /** Whether it ends when asked to; a stuck driver does not. */
  obeys = true;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.obeys) {
      this.killed = true;
      queueMicrotask(() => this.exit(null, typeof signal === "string" ? signal : "SIGTERM"));
    }
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

function fakeSpawn(options: { readonly fail?: NodeJS.ErrnoException } = {}) {
  const children: FakeChild[] = [];
  const calls: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
  const spawn = vi.fn((command: string, args: readonly string[], spawnOptions: SpawnOptions) => {
    calls.push({ command, args, options: spawnOptions });
    const child = new FakeChild(1_000 + children.length);
    children.push(child);
    queueMicrotask(() => (options.fail ? child.emit("error", options.fail) : child.emit("spawn")));
    return child as unknown as ChildProcess;
  });
  return { spawn, children, calls };
}

const strategy = linuxComputerUseStrategy({
  XDG_RUNTIME_DIR: "/run/user/1000",
  XDG_SESSION_TYPE: "wayland",
});
const executable = "/opt/Opensteer/resources/computer-use/opensteer-computer-use";

function sidecar(
  spawn: ReturnType<typeof fakeSpawn>["spawn"],
  options: Partial<PortableComputerUseSidecarOptions> = {},
) {
  const states: PortableComputerUseSidecarState["state"][] = [];
  const log = vi.fn();
  const instance = new PortableComputerUseSidecar({
    strategy,
    resolve: () => ({ kind: "found", executable }),
    spawn,
    env: { PATH: "/usr/bin" },
    log,
    prepareEndpoint: async () => undefined,
    ...options,
  });
  instance.onStateChanged((state) => states.push(state.state));
  cleanups.push(async () => await instance.stop());
  return { instance, states, log };
}

describe("the Windows or Linux driver as this desktop's child", () => {
  it("launches exactly the driver with its two endpoints, with no shell or console, once", async () => {
    const { spawn, calls, children } = fakeSpawn();
    const { instance } = sidecar(spawn);
    await Promise.all([instance.ensureStarted(), instance.ensureStarted()]);
    await instance.ensureStarted();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(calls[0]).toEqual({
      command: executable,
      args: ["--endpoint", strategy.endpoint, "--media-endpoint", strategy.mediaEndpoint],
      options: {
        env: { PATH: "/usr/bin" },
        shell: false,
        detached: false,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      },
    });
    expect(instance.state).toEqual({ state: "running", pid: children[0]!.pid });
    expect(instance.running).toBe(true);
  });

  it("names a Windows driver's pipes the same way", async () => {
    const windows = windowsComputerUseStrategy();
    const { spawn, calls } = fakeSpawn();
    const { instance } = sidecar(spawn, {
      strategy: windows,
      resolve: () => ({ kind: "found", executable: "C:\\Opensteer\\opensteer-computer-use.exe" }),
    });
    await instance.ensureStarted();
    expect(calls[0]!.args).toEqual([
      "--endpoint",
      windows.endpoint,
      "--media-endpoint",
      windows.mediaEndpoint,
    ]);
    expect(calls[0]!.options.windowsHide).toBe(true);
  });

  it("asks the driver to end on quit, ends it outright if it will not, and never starts again", async () => {
    const { spawn, children } = fakeSpawn();
    const { instance, states, log } = sidecar(spawn, { stopTimeoutMs: 10 });
    await instance.ensureStarted();
    children[0]!.obeys = false;
    await instance.stop();
    expect(children[0]!.signals).toEqual([undefined, "SIGKILL"]);
    expect(log).toHaveBeenCalledWith("desktop.computer-use.driver-killed", {});
    expect(states.at(-1)).toBe("stopped");
    await expect(instance.ensureStarted()).rejects.toBeInstanceOf(ComputerUseHelperFailure);
    expect(spawn).toHaveBeenCalledTimes(1);

    const polite = fakeSpawn();
    const second = sidecar(polite.spawn).instance;
    await second.ensureStarted();
    await second.stop();
    expect(polite.children[0]!.signals).toEqual([undefined]);
  });

  it("says why when there is no driver to launch, and starts nothing", async () => {
    const { spawn } = fakeSpawn();
    const { instance } = sidecar(spawn, {
      resolve: () => ({ kind: "unavailable", reason: portableComputerUseHelperNotBuilt }),
    });
    const refusal = await instance.ensureStarted().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ComputerUseHelperFailure);
    expect(refusal).toMatchObject({
      code: "unsupported",
      message: portableComputerUseHelperNotBuilt,
    });
    expect(instance.state).toEqual({
      state: "unavailable",
      reason: portableComputerUseHelperNotBuilt,
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("says the build has no driver when the file to launch is gone", async () => {
    const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const { spawn } = fakeSpawn({ fail: missing });
    const { instance } = sidecar(spawn);
    await expect(instance.ensureStarted()).rejects.toMatchObject({
      code: "unsupported",
      message: portableComputerUseHelperNotShipped,
    });
    expect(instance.running).toBe(false);
  });

  it("starts a driver that stopped again after a growing delay, then stays down until asked", async () => {
    const { spawn, children } = fakeSpawn();
    const { instance, states, log } = sidecar(spawn, { restartDelaysMs: [5, 10] });
    await instance.ensureStarted();
    children[0]!.stderr.write("panic: the portal went away\n");
    await new Promise((resolve) => setImmediate(resolve));
    children[0]!.exit(101);
    expect(instance.state).toEqual({ state: "restarting", attempt: 1, delayMs: 5 });
    expect(log).toHaveBeenCalledWith(
      "desktop.computer-use.driver-exit",
      expect.objectContaining({ code: "101", stderr: "panic: the portal went away\n" }),
    );
    await vi.waitFor(() => expect(instance.state.state).toBe("running"));
    children[1]!.exit(101);
    expect(instance.state).toEqual({ state: "restarting", attempt: 2, delayMs: 10 });
    await vi.waitFor(() => expect(instance.state.state).toBe("running"));
    children[2]!.exit(101);
    expect(instance.state).toEqual({
      state: "unavailable",
      reason: portableComputerUseDriverKeepsStopping,
    });
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(states).toEqual([
      "starting",
      "running",
      "restarting",
      "starting",
      "running",
      "restarting",
      "starting",
      "running",
      "unavailable",
    ]);

    // The next request that needs it starts it again, from the first delay.
    await instance.ensureStarted();
    expect(spawn).toHaveBeenCalledTimes(4);
    children[3]!.exit(1);
    expect(instance.state).toEqual({ state: "restarting", attempt: 1, delayMs: 5 });
  });

  it("starts its backoff over after a driver that ran long enough", async () => {
    let clock = 0;
    const { spawn, children } = fakeSpawn();
    const { instance } = sidecar(spawn, {
      restartDelaysMs: [5],
      stableAfterMs: 60_000,
      now: () => clock,
    });
    await instance.ensureStarted();
    children[0]!.exit(1);
    await vi.waitFor(() => expect(instance.state.state).toBe("running"));
    clock += 120_000;
    children[1]!.exit(1);
    expect(instance.state).toEqual({ state: "restarting", attempt: 1, delayMs: 5 });
  });

  it("gives way to a request that needs the driver during its backoff", async () => {
    const { spawn } = fakeSpawn();
    const { instance } = sidecar(spawn, { restartDelaysMs: [60_000] });
    await instance.ensureStarted();
    const first = spawn.mock.results[0]!.value as unknown as FakeChild;
    first.exit(1);
    expect(instance.state.state).toBe("restarting");
    await instance.ensureStarted();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(instance.state.state).toBe("running");
  });
});

describe.skipIf(process.platform === "win32")("a Linux driver's socket directory", () => {
  it("is made the user's own before the driver listens in it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "oscs-"));
    cleanups.push(async () => await rm(root, { recursive: true, force: true }));
    const { spawn } = fakeSpawn();
    const instance = new PortableComputerUseSidecar({
      strategy: linuxComputerUseStrategy({ XDG_RUNTIME_DIR: root }),
      resolve: () => ({ kind: "found", executable }),
      spawn,
    });
    cleanups.push(async () => await instance.stop());
    await instance.ensureStarted();
    const directory = await stat(path.join(root, "opensteer"));
    expect(directory.isDirectory()).toBe(true);
    expect(directory.mode & 0o777).toBe(0o700);
  });
});
