import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const linuxPackage = require("./linux-package.cjs") as {
  readonly parseGlibcNeeds: (output: string) => string | undefined;
  readonly removeSharedWriteAccess: (file: string) => void;
  readonly finishLinuxPackage: (
    context: unknown,
    readVersionInfo?: (file: string) => string,
  ) => void;
};
const signWindows = require("./sign-windows.cjs") as (options: { path: string }) => Promise<void>;
const signing = require("./windows-signing.cjs") as typeof import("./windows-signing.cjs");
const { windowsSignedPrograms, verifySignedWindowsDesktop } = require("./after-sign.cjs") as {
  readonly verifySignedWindowsDesktop: (
    context: unknown,
    identity: (file: string) => string,
  ) => void;
  readonly windowsSignedPrograms: (
    manifest: unknown,
    harnessModes: Record<string, "code" | "executable">,
  ) => readonly string[];
};
const { verifyChromeNativeHostBinary, verifyPinnedResources, verifyPortableComputerUse } =
  require("./after-pack.cjs") as {
    readonly verifyPinnedResources: (resources: string, context: unknown) => void;
    readonly verifyChromeNativeHostBinary: (
      resources: string,
      operatingSystem: string,
      architecture: string,
    ) => void;
    readonly verifyPortableComputerUse: (
      resources: string,
      operatingSystem: string,
      architecture: string,
      required?: boolean,
    ) => boolean;
  };

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});
async function temporary(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "opensteer-release-gates-"));
  roots.push(root);
  return root;
}

/** The smallest 64-bit little-endian ELF header readelf-free checks look at. */
function elf(machine: number): Buffer {
  const bytes = Buffer.alloc(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1], 0);
  bytes.writeUInt16LE(machine, 18);
  return bytes;
}

function pe(machine: number): Buffer {
  const bytes = Buffer.alloc(0x100);
  bytes.set([0x4d, 0x5a], 0);
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.set([0x50, 0x45, 0, 0], 0x80);
  bytes.writeUInt16LE(machine, 0x84);
  return bytes;
}

describe("the Linux package", () => {
  it("raises the glibc floor to the newest strong requirement", () => {
    const output = [
      "Version symbols section '.gnu.version' contains 3 entries:",
      "  000:   0 (*local*)       2 (GLIBC_2.2.5)",
      "Version needs section '.gnu.version_r' contains 1 entry:",
      " Addr: 0x0000000000000000  Offset: 0x000400  Link: 7 (.dynstr)",
      "  000000: Version: 1  File: libc.so.6  Cnt: 4",
      "  0x0010:   Name: GLIBC_2.17  Flags: none  Version: 5",
      "  0x0020:   Name: GLIBC_2.34  Flags: none  Version: 4",
      "  0x0030:   Name: GLIBC_2.38  Flags: WEAK  Version: 3",
      "  0x0040:   Name: GLIBC_2.2.5  Flags: none  Version: 2",
    ].join("\n");
    expect(linuxPackage.parseGlibcNeeds(output)).toBe("2.34");
    expect(
      linuxPackage.parseGlibcNeeds(
        "Version needs section '.gnu.version_r' contains 1 entry:\n  0x0010:   Name: GLIBC_ABI_DT_RELR  Flags: none  Version: 2",
      ),
    ).toBe("2.36");
    expect(linuxPackage.parseGlibcNeeds("No version information found in this file.")).toBe(
      undefined,
    );
  });

  it("takes away group and world write access without following links", async () => {
    const root = await temporary();
    const app = path.join(root, "linux-unpacked");
    await mkdir(path.join(app, "locales"), { recursive: true });
    await writeFile(path.join(app, "opensteer"), "");
    await chmod(path.join(app, "opensteer"), 0o777);
    await chmod(path.join(app, "locales"), 0o777);
    const outside = path.join(root, "outside");
    await writeFile(outside, "");
    await chmod(outside, 0o666);
    await symlink(outside, path.join(app, "link"));
    linuxPackage.removeSharedWriteAccess(app);
    expect((await stat(path.join(app, "opensteer"))).mode & 0o777).toBe(0o755);
    expect((await stat(path.join(app, "locales"))).mode & 0o777).toBe(0o755);
    expect((await stat(outside)).mode & 0o777).toBe(0o666);
  });

  it("makes the .deb depend on its glibc floor and install the marker that it is a .deb", async () => {
    const root = await temporary();
    const appOutDir = path.join(root, "linux-unpacked");
    await mkdir(path.join(appOutDir, "resources"), { recursive: true });
    await writeFile(path.join(appOutDir, "opensteer"), elf(62));
    await writeFile(path.join(appOutDir, "resources", "app.asar"), "not elf");
    const deb = { name: "deb", options: { depends: ["libnss3", "libc6 (>= 2.17)"] } };
    const appImage = { name: "appImage", options: {} };
    const context = {
      appOutDir,
      packager: { appInfo: { sanitizedProductName: "opensteer" } },
      targets: [deb, appImage],
    };
    const versionInfo = () =>
      "Version needs section '.gnu.version_r' contains 1 entry:\n  0x0010:   Name: GLIBC_2.35  Flags: none  Version: 2";
    linuxPackage.finishLinuxPackage(context, versionInfo);
    // Built twice (one architecture after another), it still says each thing once.
    linuxPackage.finishLinuxPackage(context, versionInfo);
    expect(deb.options).toEqual({
      depends: ["libnss3", "libc6 (>= 2.35)"],
      fpm: [
        `${path.resolve(import.meta.dirname, "../build/linux/package-type")}=/opt/opensteer/resources/package-type`,
      ],
    });
    expect(appImage.options).toEqual({});
    // A binary past the build machine's glibc would not run where the .deb says it does.
    expect(() =>
      linuxPackage.finishLinuxPackage(
        context,
        () =>
          "Version needs section '.gnu.version_r':\n  0x0010:   Name: GLIBC_2.41  Flags: none  Version: 2",
      ),
    ).toThrow(/past the build ceiling/u);
    // The shared unpacked app never says what it is: the AppImage is built from it too.
    await writeFile(path.join(appOutDir, "resources", "package-type"), "deb");
    expect(() => linuxPackage.finishLinuxPackage(context, versionInfo)).toThrow(
      /must not claim a package type/u,
    );
  });
});

describe("the Windows signature gate", () => {
  const manifest = {
    entrypoints: { node: "node/bin/node.exe", postgres: "postgres/bin/postgres.exe" },
    harnesses: { codex: "harnesses/codex/codex.exe", pi: "harnesses/pi/pi.js" },
    files: [
      { path: "services/node_modules/@cloudflare/workerd-windows-64/bin/workerd.exe" },
      { path: "services/node_modules/@cloudflare/workerd-windows-64/bin/msvcp140.dll" },
      { path: "services/node_modules/@cloudflare/workerd-windows-64/package.json" },
      { path: "services/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node" },
      { path: "services/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll" },
      { path: "services/node_modules/@img/sharp-win32-x64/package.json" },
    ],
  };

  it("checks every PE program the runtime ships and never a script harness", () => {
    expect(windowsSignedPrograms(manifest, { codex: "executable", pi: "code" })).toEqual([
      "node/bin/node.exe",
      "postgres/bin/postgres.exe",
      "harnesses/codex/codex.exe",
      "services/node_modules/@cloudflare/workerd-windows-64/bin/workerd.exe",
      "services/node_modules/@cloudflare/workerd-windows-64/bin/msvcp140.dll",
      "services/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node",
      "services/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll",
    ]);
  });

  it("signs PE sidecars wherever staged and leaves scripts alone", () => {
    expect(
      signing.windowsSignedPrograms({
        files: [
          { path: "postgres/bin/libpq.DLL", mode: "code" },
          { path: "codex/vendor/rg.exe", mode: "data" },
          { path: "app/addon.node", mode: "code" },
          { path: "pi/cli.js", mode: "code" },
        ],
      }),
    ).toEqual(["postgres/bin/libpq.DLL", "codex/vendor/rg.exe", "app/addon.node"]);
  });

  it("leaves every pinned directory untouched and signs the app, unpacked code and NSIS", async () => {
    const sign = vi.spyOn(signing, "signWindowsProgram").mockResolvedValue();
    for (const directory of [
      "personal-runtime",
      "runner",
      "process-supervisor",
      "cloudflared",
      "chrome-native-host",
      "computer-use",
    ]) {
      await signWindows({
        path: path.win32.join("C:/build dir/Resources", directory, "bin/tool.exe"),
      });
      await signWindows({ path: `win-unpacked/resources/${directory}/lib/lib.dll` });
    }
    expect(sign).not.toHaveBeenCalled();
    const unpinned = [
      "win-unpacked/Opensteer.exe",
      "release/opensteer-1.0.0-x64-setup.exe",
      "win-unpacked/resources/app.asar.unpacked/dist/passkeys/opensteer-passkeys.exe",
      "win-unpacked/resources/app.asar.unpacked/runner/addon.node",
      "win-unpacked/resources/app.asar.unpacked/vendor/resources/runner/addon.node",
      "win-unpacked/resources/app.asar.unpacked/lib/libvips.dll",
      "win-unpacked/resources/runner-other/program.exe",
      "win-unpacked/resources/runner/../other/program.exe",
    ];
    for (const file of unpinned) await signWindows({ path: file });
    expect(sign.mock.calls).toEqual(unpinned.map((file) => [file]));
  });

  it("skips unsigned builds and fails closed for an incomplete release configuration", async () => {
    await signing.signWindowsProgram("app.exe", {
      OPENSTEER_DESKTOP_RELEASE: "0",
      OPENSTEER_WINDOWS_SIGN_COMMAND: "missing",
    });
    await expect(
      signing.signWindowsProgram("app.exe", { OPENSTEER_DESKTOP_RELEASE: "1" }),
    ).rejects.toThrow(/certificate/u);
    await expect(
      signing.signWindowsProgram("app.exe", {
        OPENSTEER_DESKTOP_RELEASE: "1",
        OPENSTEER_AZURE_SIGNING_ACCOUNT: "test",
      }),
    ).rejects.toThrow(/Azure Trusted Signing/u);
  });

  it("checks the same digests before and after signing and verifies each publisher", async () => {
    const appOutDir = await temporary();
    const context = {
      appOutDir,
      electronPlatformName: "win32",
      packager: { appInfo: { productFilename: "Opensteer" } },
    };
    const resources = path.join(appOutDir, "resources");
    const binary = pe(0x8664);
    const sha256 = createHash("sha256").update(binary).digest("hex");
    const platform = { operatingSystem: "win32", architecture: "amd64" };
    const write = async (name: string, contents: Buffer | string) => {
      const file = path.join(resources, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    };
    const binaries = {
      runner: "opensteer-native-fs.exe",
      "process-supervisor": "opensteer-process-supervisor.exe",
      cloudflared: "cloudflared.exe",
      "chrome-native-host": "opensteer-chrome-native-host.exe",
      "computer-use": "opensteer-computer-use.exe",
    };
    for (const [folder, file] of Object.entries(binaries)) {
      await write(`${folder}/${file}`, binary);
      await write(
        `${folder}/release.json`,
        JSON.stringify({
          ...platform,
          schemaVersion: 1,
          binarySha256: sha256,
          ...(folder === "cloudflared" ? { version: "2026.10.0" } : {}),
        }),
      );
    }
    const entrypoints = Object.fromEntries(
      [
        "browserHarness",
        "channelRuntime",
        "host",
        "initdb",
        "nativeFsHelper",
        "node",
        "pgDump",
        "pgIsReady",
        "pgRestore",
        "postgres",
        "psql",
        "runner",
      ].map((name) => [name, `bin/${name}.exe`]),
    );
    const files = [
      ...[...Object.values(entrypoints), "codex.exe", "opencode.exe"].map((file) => ({
        path: file,
        mode: "executable",
        sha256,
      })),
      ...["services/node_modules/@img/sharp-win32-x64/lib/sharp.node", "pi.js"].map((file) => ({
        path: file,
        mode: "code",
        sha256,
      })),
      ...[
        "services/node_modules/sharp/package.json",
        "agent/plugin.json",
        "agent/skills/example/SKILL.md",
        "web/index.html",
        "web/manifest.json",
      ].map((file) => ({ path: file, mode: "data", sha256 })),
    ];
    for (const file of files) await write(`personal-runtime/${file.path}`, binary);
    await write(
      "personal-runtime/release.json",
      JSON.stringify({
        ...platform,
        files,
        entrypoints,
        schemaVersion: 8,
        postgresMajor: 18,
        postgresVersion: "18.7.0",
        runnerVersion: "1.0.0",
        hostVersion: "1.0.0",
        assets: {
          agentSkills: "agent",
          webDistribution: {
            directory: "web",
            manifest: "web/manifest.json",
            hostVersion: "1.0.0",
          },
        },
        harnesses: { codex: "codex.exe", opencode: "opencode.exe", pi: "pi.js" },
      }),
    );
    const identity = vi.fn((file: string) =>
      file.endsWith("cloudflared.exe") ? "upstream" : "release",
    );
    verifyPinnedResources(resources, context);
    verifySignedWindowsDesktop(context, identity);
    expect(identity).toHaveBeenCalledWith(path.join(resources, "cloudflared/cloudflared.exe"));
    expect(identity).toHaveBeenCalledWith(
      path.join(resources, "computer-use", "opensteer-computer-use.exe"),
    );
    expect(() =>
      verifySignedWindowsDesktop(context, (file) =>
        file.endsWith("sharp.node") ? "other" : "release",
      ),
    ).toThrow(/release identity/u);
    for (const file of [
      ...Object.entries(binaries).map(([dir, name]) => `${dir}/${name}`),
      "personal-runtime/bin/node.exe",
    ]) {
      await write(file, Buffer.concat([binary, Buffer.from("second signature")]));
      expect(() => verifyPinnedResources(resources, context)).toThrow(/invalid|verification/u);
      expect(() => verifySignedWindowsDesktop(context, identity)).toThrow(/invalid|verification/u);
      await write(file, binary);
    }
  });

  it("refuses a program Authenticode cannot sign", () => {
    expect(() =>
      windowsSignedPrograms(manifest, { codex: "executable", pi: "executable" }),
    ).toThrow(/harnesses\/pi\/pi\.js is not a signable PE file/u);
  });
});

describe("the Chrome native messaging host", () => {
  it("must be a program for the platform and the runtime's CPU", async () => {
    const resources = await temporary();
    await mkdir(path.join(resources, "chrome-native-host"));
    const linuxHost = path.join(resources, "chrome-native-host", "opensteer-chrome-native-host");
    await writeFile(linuxHost, elf(62));
    await chmod(linuxHost, 0o755);
    expect(() => verifyChromeNativeHostBinary(resources, "linux", "amd64")).not.toThrow();
    expect(() => verifyChromeNativeHostBinary(resources, "linux", "arm64")).toThrow(
      /does not match the runtime/u,
    );
    await chmod(linuxHost, 0o644);
    expect(() => verifyChromeNativeHostBinary(resources, "linux", "amd64")).toThrow(
      /must be executable/u,
    );
    await writeFile(
      path.join(resources, "chrome-native-host", "opensteer-chrome-native-host.exe"),
      pe(0x8664),
    );
    expect(() => verifyChromeNativeHostBinary(resources, "win32", "amd64")).not.toThrow();
    expect(() => verifyChromeNativeHostBinary(resources, "win32", "arm64")).toThrow(
      /does not match the runtime/u,
    );
  });
});

describe("the Windows and Linux computer use driver", () => {
  async function shipped(
    resources: string,
    operatingSystem: "linux" | "win32",
    bytes: Buffer,
    manifest: Record<string, unknown> = {},
  ): Promise<string> {
    const directory = path.join(resources, "computer-use");
    await mkdir(directory, { recursive: true });
    const binary = path.join(
      directory,
      operatingSystem === "win32" ? "opensteer-computer-use.exe" : "opensteer-computer-use",
    );
    await writeFile(binary, bytes);
    if (operatingSystem === "linux") await chmod(binary, 0o555);
    await writeFile(
      path.join(directory, "release.json"),
      JSON.stringify({
        architecture: "amd64",
        binarySha256: createHash("sha256").update(bytes).digest("hex"),
        operatingSystem,
        schemaVersion: 1,
        ...manifest,
      }),
    );
    return binary;
  }

  it("may be absent from a contributor build, never from a release", async () => {
    const resources = await temporary();
    expect(verifyPortableComputerUse(resources, "linux", "amd64", false)).toBe(false);
    await mkdir(path.join(resources, "computer-use"));
    expect(verifyPortableComputerUse(resources, "win32", "amd64", false)).toBe(false);
    expect(() => verifyPortableComputerUse(resources, "win32", "amd64", true)).toThrow(
      /release must ship/u,
    );
    // A Mac's helper app is checked as a signed bundle instead.
    expect(verifyPortableComputerUse(resources, "darwin", "arm64", true)).toBe(false);
  });

  it("must be exactly its pinned program, for this OS and the runtime's CPU", async () => {
    const linux = await temporary();
    const binary = await shipped(linux, "linux", elf(62));
    expect(verifyPortableComputerUse(linux, "linux", "amd64", true)).toBe(true);
    expect(() => verifyPortableComputerUse(linux, "linux", "arm64", true)).toThrow(
      /does not match the runtime/u,
    );
    await chmod(binary, 0o644);
    expect(() => verifyPortableComputerUse(linux, "linux", "amd64", true)).toThrow(
      /must be executable/u,
    );
    await writeFile(binary, Buffer.concat([elf(62), Buffer.from("swapped")]));
    await chmod(binary, 0o755);
    expect(() => verifyPortableComputerUse(linux, "linux", "amd64", true)).toThrow(/invalid/u);

    const mismatched = await temporary();
    await shipped(mismatched, "linux", elf(183));
    expect(() => verifyPortableComputerUse(mismatched, "linux", "amd64", false)).toThrow(
      /architecture does not match its manifest/u,
    );

    const windows = await temporary();
    await shipped(windows, "win32", pe(0x8664));
    expect(verifyPortableComputerUse(windows, "win32", "amd64", true)).toBe(true);
    await writeFile(path.join(windows, "computer-use", "helper.dll"), pe(0x8664));
    expect(() => verifyPortableComputerUse(windows, "win32", "amd64", true)).toThrow(
      /exactly the driver/u,
    );

    const otherOs = await temporary();
    await shipped(otherOs, "win32", pe(0x8664), { operatingSystem: "linux" });
    expect(() => verifyPortableComputerUse(otherOs, "win32", "amd64", false)).toThrow(/invalid/u);
  });
});
