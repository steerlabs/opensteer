import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPortableComputerUse,
  portableComputerUseTarget,
  portableRustTarget,
  stagePortableComputerUse,
  type RunCommand,
} from "./portable-computer-use.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
async function desktopDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-computer-use-rs-"));
  roots.push(root);
  return root;
}
const quiet = () => undefined;
const posix = process.platform !== "win32";

describe("the computer use driver's build target", () => {
  it("is the Windows or Linux target the build names, or the computer it runs on", () => {
    expect(portableComputerUseTarget({}, "linux", "x64")).toEqual({
      operatingSystem: "linux",
      architecture: "amd64",
    });
    expect(
      portableComputerUseTarget(
        { OPENSTEER_DESKTOP_TARGET_OS: "windows", OPENSTEER_DESKTOP_TARGET_ARCH: "aarch64" },
        "linux",
        "x64",
      ),
    ).toEqual({ operatingSystem: "win32", architecture: "arm64" });
    expect(portableComputerUseTarget({}, "darwin", "arm64")).toBeNull();
    expect(() => portableComputerUseTarget({}, "freebsd", "x64")).toThrow(/operating system/u);
    expect(() => portableComputerUseTarget({}, "linux", "ia32")).toThrow(/architecture/u);
    expect(portableRustTarget({ operatingSystem: "win32", architecture: "arm64" })).toBe(
      "aarch64-pc-windows-msvc",
    );
    expect(portableRustTarget({ operatingSystem: "linux", architecture: "amd64" })).toBe(
      "x86_64-unknown-linux-gnu",
    );
  });
});

describe("building the Windows or Linux computer use driver", () => {
  const linux = { operatingSystem: "linux", architecture: "amd64" } as const;

  it("skips a contributor build without the Rust workspace, and refuses a release without it", async () => {
    const desktop = await desktopDirectory();
    const run = vi.fn<RunCommand>();
    const log = vi.fn();
    await expect(
      buildPortableComputerUse({
        desktopDirectory: desktop,
        target: linux,
        hostArchitecture: "amd64",
        release: false,
        run,
        log,
      }),
    ).resolves.toMatchObject({ kind: "skipped" });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/no computer use on Windows or Linux/u));
    await expect(
      buildPortableComputerUse({
        desktopDirectory: desktop,
        target: linux,
        hostArchitecture: "amd64",
        release: true,
        run,
        log: quiet,
      }),
    ).rejects.toThrow(/release must ship/u);
    expect(run).not.toHaveBeenCalled();
  });

  it("runs cargo for exactly the driver's package and stages it under generated-native", async () => {
    const desktop = await desktopDirectory();
    const workspace = path.join(desktop, "native", "computer-use-rs");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "Cargo.toml"), "[workspace]\n");
    await writeFile(path.join(workspace, "Cargo.lock"), "version = 4\n");
    const run = vi.fn<RunCommand>(async (_command, _arguments, options) => {
      const release = path.join(options.cwd, "target", "release");
      await mkdir(release, { recursive: true });
      await writeFile(path.join(release, "opensteer-computer-use"), "\x7fELF driver");
    });
    const built = await buildPortableComputerUse({
      desktopDirectory: desktop,
      target: linux,
      hostArchitecture: "amd64",
      release: true,
      env: {},
      run,
      log: quiet,
    });
    expect(run).toHaveBeenCalledWith(
      "cargo",
      ["build", "--release", "--locked", "-p", "opensteer-computer-use"],
      { cwd: workspace, env: {} },
    );
    const output = path.join(desktop, "generated-native", "linux-amd64", "opensteer-computer-use");
    expect(built).toEqual({ kind: "built", binary: output });
    await expect(readFile(output, "utf8")).resolves.toBe("\x7fELF driver");
    if (posix) expect((await stat(output)).mode & 0o777).toBe(0o555);
    // Built again, the read-only driver is replaced in one rename, with nothing left beside it.
    await buildPortableComputerUse({
      desktopDirectory: desktop,
      target: linux,
      hostArchitecture: "amd64",
      release: false,
      env: {},
      run,
      log: quiet,
    });
    expect(await readdir(path.dirname(output))).toEqual(["opensteer-computer-use"]);
  });

  it("cross-compiles another CPU with --target and reads Cargo's own target directory", async () => {
    const desktop = await desktopDirectory();
    const workspace = path.join(desktop, "native", "computer-use-rs");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "Cargo.toml"), "[workspace]\n");
    const cargoTarget = path.join(desktop, "cargo-target");
    const run = vi.fn<RunCommand>(async () => {
      const release = path.join(cargoTarget, "aarch64-pc-windows-msvc", "release");
      await mkdir(release, { recursive: true });
      await writeFile(path.join(release, "opensteer-computer-use.exe"), "MZ driver");
    });
    const built = await buildPortableComputerUse({
      desktopDirectory: desktop,
      target: { operatingSystem: "win32", architecture: "arm64" },
      hostArchitecture: "amd64",
      release: false,
      env: { CARGO_TARGET_DIR: cargoTarget },
      run,
      log: quiet,
    });
    expect(run.mock.calls[0]?.[1]).toEqual([
      "build",
      "--release",
      "-p",
      "opensteer-computer-use",
      "--target",
      "aarch64-pc-windows-msvc",
    ]);
    expect(built).toEqual({
      kind: "built",
      binary: path.join(desktop, "generated-native", "windows-arm64", "opensteer-computer-use.exe"),
    });
  });

  it("fails when cargo wrote no driver", async () => {
    const desktop = await desktopDirectory();
    const workspace = path.join(desktop, "native", "computer-use-rs");
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, "Cargo.toml"), "[workspace]\n");
    await expect(
      buildPortableComputerUse({
        desktopDirectory: desktop,
        target: linux,
        hostArchitecture: "amd64",
        release: false,
        env: {},
        run: async () => undefined,
        log: quiet,
      }),
    ).rejects.toThrow(/did not write/u);
  });
});

describe("staging the Windows or Linux computer use driver for a release", () => {
  async function built(
    desktop: string,
    target: "linux-amd64" | "windows-amd64",
    bytes: string,
  ): Promise<void> {
    const directory = path.join(desktop, "generated-native", target);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(
        directory,
        target.startsWith("windows") ? "opensteer-computer-use.exe" : "opensteer-computer-use",
      ),
      bytes,
    );
  }

  it("ships nothing from a contributor build without a driver, and refuses a release", async () => {
    const desktop = await desktopDirectory();
    const directory = path.join(desktop, "staged");
    await mkdir(directory);
    const target = { operatingSystem: "linux", architecture: "amd64" } as const;
    await expect(
      stagePortableComputerUse({
        desktopDirectory: desktop,
        directory,
        target,
        release: false,
        log: quiet,
      }),
    ).resolves.toEqual({ kind: "skipped" });
    expect(await readdir(directory)).toEqual([]);
    await expect(
      stagePortableComputerUse({
        desktopDirectory: desktop,
        directory,
        target,
        release: true,
        log: quiet,
      }),
    ).rejects.toThrow(/build:computer-use-helper/u);
  });

  it("pins a Linux driver's exact bytes, read-only and executable", async () => {
    const desktop = await desktopDirectory();
    await built(desktop, "linux-amd64", "\x7fELF driver");
    const directory = path.join(desktop, "staged");
    await mkdir(directory);
    const staged = await stagePortableComputerUse({
      desktopDirectory: desktop,
      directory,
      target: { operatingSystem: "linux", architecture: "amd64" },
      release: true,
      log: quiet,
    });
    const binarySha256 = createHash("sha256").update("\x7fELF driver").digest("hex");
    expect(staged).toEqual({
      kind: "staged",
      binary: path.join(directory, "opensteer-computer-use"),
      binarySha256,
    });
    expect((await readdir(directory)).sort()).toEqual(["opensteer-computer-use", "release.json"]);
    expect(JSON.parse(await readFile(path.join(directory, "release.json"), "utf8"))).toEqual({
      architecture: "amd64",
      binarySha256,
      operatingSystem: "linux",
      schemaVersion: 1,
    });
    if (posix)
      expect((await stat(staged.kind === "staged" ? staged.binary : "")).mode & 0o777).toBe(0o555);
  });

  it("signs a Windows driver before pinning it, and checks its signature in a release", async () => {
    for (const release of [false, true]) {
      const desktop = await desktopDirectory();
      await built(desktop, "windows-amd64", "MZ driver");
      const directory = path.join(desktop, "staged");
      await mkdir(directory);
      const sign = vi.fn(async (file: string) => {
        await writeFile(file, "MZ driver, signed");
      });
      const authenticodeIdentity = vi.fn(() => "THUMBPRINT");
      const staged = await stagePortableComputerUse({
        desktopDirectory: desktop,
        directory,
        target: { operatingSystem: "win32", architecture: "amd64" },
        release,
        signWindowsProgram: sign,
        authenticodeIdentity,
        log: quiet,
      });
      const binary = path.join(directory, "opensteer-computer-use.exe");
      expect(sign).toHaveBeenCalledWith(binary);
      expect(authenticodeIdentity).toHaveBeenCalledTimes(release ? 1 : 0);
      // The pin covers the signed bytes the app will launch.
      expect(staged).toMatchObject({
        binarySha256: createHash("sha256").update("MZ driver, signed").digest("hex"),
      });
      expect(
        JSON.parse(await readFile(path.join(directory, "release.json"), "utf8")),
      ).toMatchObject({ operatingSystem: "win32", architecture: "amd64" });
    }
  });
});
