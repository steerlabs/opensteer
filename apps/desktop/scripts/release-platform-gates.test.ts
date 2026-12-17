import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { windowsPackagingEnvironment } from "./package-desktop-installer.js";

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
    identity?: (file: string) => string,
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
  signing.resetAzureOidcRefreshCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
      "release/Opensteer-win-x64-setup.exe",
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
    ).rejects.toThrow(/Azure Artifact Signing/u);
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
    // The app itself: Electron's program and DLLs, its elevation helper and unpacked code.
    const appPrograms = [
      "Opensteer.exe",
      "ffmpeg.dll",
      "locales/en-US.pak",
      "resources/elevate.exe",
      "resources/app.asar.unpacked/dist/passkeys/opensteer-passkeys.exe",
      "resources/app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node",
      "resources/app.asar.unpacked/node_modules/@img/sharp-win32-x64/lib/libvips-42.dll",
    ];
    for (const file of appPrograms) {
      await mkdir(path.dirname(path.join(appOutDir, file)), { recursive: true });
      await writeFile(path.join(appOutDir, file), binary);
    }
    const identity = vi.fn((file: string) =>
      file.endsWith("cloudflared.exe") ? "upstream" : "release",
    );
    verifyPinnedResources(resources, context);
    verifySignedWindowsDesktop(context, identity);
    // The app's own identity is the one every other program must share.
    expect(identity.mock.calls[0]).toEqual([path.join(appOutDir, "Opensteer.exe")]);
    expect(identity).toHaveBeenCalledWith(path.join(resources, "cloudflared/cloudflared.exe"));
    expect(identity).toHaveBeenCalledWith(
      path.join(resources, "computer-use", "opensteer-computer-use.exe"),
    );
    for (const file of appPrograms.filter((name) => !name.endsWith(".pak")))
      expect(identity).toHaveBeenCalledWith(path.join(appOutDir, file));
    expect(identity).toHaveBeenCalledWith(path.join(resources, "personal-runtime/bin/node.exe"));
    expect(identity).not.toHaveBeenCalledWith(path.join(appOutDir, "locales/en-US.pak"));
    expect(() =>
      verifySignedWindowsDesktop(context, (file) =>
        file.endsWith("elevate.exe") ? "other" : "release",
      ),
    ).toThrow(/elevate\.exe was not signed by the Desktop release identity/u);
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

  it("checks a release's programs in one Authenticode run against its publisher and pinned upstream publishers", async () => {
    const appOutDir = await temporary();
    const context = {
      appOutDir,
      electronPlatformName: "win32",
      packager: { appInfo: { productFilename: "Opensteer" } },
    };
    const pinned = vi.fn();
    const afterPack = require("./after-pack.cjs") as { verifyPinnedResources: unknown };
    vi.spyOn(
      afterPack as { verifyPinnedResources: () => unknown },
      "verifyPinnedResources",
    ).mockImplementation(() => {
      pinned();
      return {
        entrypoints: { node: "node/bin/node.exe" },
        files: [
          { path: "node/bin/node.exe", mode: "executable" },
          { path: "postgres/bin/postgres.exe", mode: "executable" },
          { path: "postgres/bin/vcruntime140.dll", mode: "code" },
          { path: "codex/bin/codex.exe", mode: "executable" },
          { path: "codex/codex-path/rg.exe", mode: "executable" },
          { path: "bin/opencode.exe", mode: "executable" },
        ],
        harnesses: {},
      };
    });
    for (const file of [
      "Opensteer.exe",
      "ffmpeg.dll",
      "resources/elevate.exe",
      "resources/app.asar.unpacked/dist/passkeys/opensteer-passkeys.exe",
      "resources/cloudflared/cloudflared.exe",
      "resources/process-supervisor/opensteer-process-supervisor.exe",
      "resources/runner/opensteer-native-fs.exe",
      "resources/chrome-native-host/opensteer-chrome-native-host.exe",
      "resources/personal-runtime/node/bin/node.exe",
      "resources/personal-runtime/postgres/bin/postgres.exe",
      "resources/personal-runtime/postgres/bin/vcruntime140.dll",
      "resources/personal-runtime/codex/bin/codex.exe",
      "resources/personal-runtime/codex/codex-path/rg.exe",
      "resources/personal-runtime/bin/opencode.exe",
    ]) {
      await mkdir(path.dirname(path.join(appOutDir, file)), { recursive: true });
      await writeFile(path.join(appOutDir, file), pe(0x8664));
    }
    const verifyPackage = vi
      .spyOn(signing, "verifyWindowsPackageSignatures")
      .mockReturnValue({ identities: [], releaseCount: 9, upstreamCount: 5 });
    vi.stubEnv("OPENSTEER_WINDOWS_PUBLISHER_NAME", "");
    expect(() => verifySignedWindowsDesktop(context)).toThrow(/OPENSTEER_WINDOWS_PUBLISHER_NAME/u);
    vi.stubEnv("OPENSTEER_WINDOWS_PUBLISHER_NAME", " SteerLabs ");
    verifySignedWindowsDesktop(context);
    expect(pinned).toHaveBeenCalled();
    expect(verifyPackage).toHaveBeenCalledTimes(1);
    const [rootDirectory, programs, options] = verifyPackage.mock.calls[0]!;
    expect(rootDirectory).toBe(appOutDir);
    expect(options).toEqual({ expectedPublisher: "SteerLabs" });
    expect(programs[0]).toBe(path.join(appOutDir, "Opensteer.exe"));
    expect([...programs].sort()).toEqual(
      [
        "Opensteer.exe",
        "ffmpeg.dll",
        "resources/elevate.exe",
        "resources/app.asar.unpacked/dist/passkeys/opensteer-passkeys.exe",
        "resources/cloudflared/cloudflared.exe",
        "resources/process-supervisor/opensteer-process-supervisor.exe",
        "resources/runner/opensteer-native-fs.exe",
        "resources/chrome-native-host/opensteer-chrome-native-host.exe",
        "resources/personal-runtime/node/bin/node.exe",
        "resources/personal-runtime/postgres/bin/postgres.exe",
        "resources/personal-runtime/postgres/bin/vcruntime140.dll",
        "resources/personal-runtime/codex/bin/codex.exe",
        "resources/personal-runtime/codex/codex-path/rg.exe",
        "resources/personal-runtime/bin/opencode.exe",
      ]
        .map((file) => path.join(appOutDir, file))
        .sort(),
    );
    // Every program the package must ship has to be there to be checked.
    await rm(
      path.join(appOutDir, "resources/app.asar.unpacked/dist/passkeys/opensteer-passkeys.exe"),
    );
    expect(() => verifySignedWindowsDesktop(context)).toThrow(/opensteer-passkeys\.exe/u);
  });

  it("refuses a program Authenticode cannot sign", () => {
    expect(() =>
      windowsSignedPrograms(manifest, { codex: "executable", pi: "executable" }),
    ).toThrow(/harnesses\/pi\/pi\.js is not a signable PE file/u);
  });
});

describe("Windows release signing", () => {
  const release = { OPENSTEER_DESKTOP_RELEASE: "1" };
  const azure = {
    ...release,
    OPENSTEER_AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
    OPENSTEER_AZURE_SIGNING_ACCOUNT: "opensteer",
    OPENSTEER_AZURE_SIGNING_PROFILE: "public-trust",
    OPENSTEER_WINDOWS_PUBLISHER_NAME: "SteerLabs, Inc.",
  };

  it("selects exactly one configured provider and fails closed otherwise", () => {
    expect(signing.windowsSigningProvider(azure)).toBe("azure");
    expect(signing.windowsSigningProvider({ OPENSTEER_WINDOWS_SIGN_COMMAND: " signer " })).toBe(
      "command",
    );
    expect(signing.windowsSigningProvider({ WIN_CSC_LINK: "cert.pfx" })).toBe("pfx");
    // A workflow's unset secrets arrive empty, and the Mac's certificate is never a fallback.
    expect(() =>
      signing.windowsSigningProvider({
        CSC_LINK: "mac.p12",
        OPENSTEER_AZURE_SIGNING_ENDPOINT: " ",
        OPENSTEER_WINDOWS_SIGN_COMMAND: "",
        WIN_CSC_LINK: "",
      }),
    ).toThrow(/needs a certificate \(WIN_CSC_LINK\), Azure Artifact Signing or a signing command/u);
    for (const ambiguous of [
      { ...azure, OPENSTEER_WINDOWS_SIGN_COMMAND: "signer" },
      { ...azure, WIN_CSC_LINK: "cert.pfx" },
      { OPENSTEER_WINDOWS_SIGN_COMMAND: "signer", WIN_CSC_KEY_PASSWORD: "secret" },
    ])
      expect(() => signing.windowsSigningProvider(ambiguous)).toThrow(/ambiguous/u);
    for (const missing of [
      "OPENSTEER_AZURE_SIGNING_ENDPOINT",
      "OPENSTEER_AZURE_SIGNING_ACCOUNT",
      "OPENSTEER_AZURE_SIGNING_PROFILE",
      "OPENSTEER_WINDOWS_PUBLISHER_NAME",
    ])
      expect(() => signing.windowsSigningProvider({ ...azure, [missing]: "" })).toThrow(
        /Azure Artifact Signing requires/u,
      );
    expect(() => signing.windowsSigningProvider({ WIN_CSC_KEY_PASSWORD: "secret" })).toThrow(
      /password was given without WIN_CSC_LINK/u,
    );
  });

  it("surfaces WinVerifyTrust HRESULT and rejects countersigner timestamp errors", () => {
    const file = "C:\\release\\Opensteer.exe";
    const baseSignature = {
      path: file,
      status: "Valid",
      hresult: "0x00000000",
      signatureType: "Authenticode",
      subject: 'CN="TrendUp AI, Inc.", O="TrendUp AI, Inc.", C=US',
      issuer: "CN=Microsoft Identity Verification Root Certificate Authority 2020",
      timestamped: true,
      timestampError: "0x00000000",
      ekus: ["1.3.6.1.5.5.7.3.3"],
    };
    expect(() =>
      signing.verifyWindowsSignatures([file], {
        expectedPublisher: 'CN="TrendUp AI, Inc.", O="TrendUp AI, Inc.", C=US',
        read: () => [
          {
            ...baseSignature,
            timestamped: false,
            timestampError: "0x80096005",
          },
        ],
      }),
    ).toThrow(/\[timestamp error 0x80096005\]/u);
    expect(() =>
      signing.verifyWindowsSignatures([file], {
        expectedPublisher: 'CN="TrendUp AI, Inc.", O="TrendUp AI, Inc.", C=US',
        read: () => [
          {
            ...baseSignature,
            status: "UnknownError",
            hresult: "0x800B0109",
          },
        ],
      }),
    ).toThrow(/\[WinVerifyTrust 0x800B0109\]/u);
  });

  it("keeps the Mac's certificate and empty signing settings from a Windows package", () => {
    expect(
      windowsPackagingEnvironment({
        CSC_LINK: "mac.p12",
        csc_key_password: "mac-password",
        CSC_KEYCHAIN: "kept.keychain-db",
        WIN_CSC_LINK: "",
        WIN_CSC_KEY_PASSWORD: " ",
        OPENSTEER_WINDOWS_SIGN_COMMAND: "",
        OPENSTEER_AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
        OPENSTEER_AZURE_SIGNING_ACCOUNT: "",
        OPENSTEER_WINDOWS_PUBLISHER_NAME: "SteerLabs, Inc.",
        PATH: "C:\\Windows",
      }),
    ).toEqual({
      CSC_KEYCHAIN: "kept.keychain-db",
      OPENSTEER_AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
      OPENSTEER_WINDOWS_PUBLISHER_NAME: "SteerLabs, Inc.",
      PATH: "C:\\Windows",
    });
  });

  it("validates every program before any provider runs", async () => {
    await signing.signWindowsPrograms([], azure);
    // A package that is not a release is never signed.
    await signing.signWindowsPrograms(["app.exe", "notes.txt"], {
      ...azure,
      OPENSTEER_DESKTOP_RELEASE: "0",
    });
    await expect(signing.signWindowsPrograms(["app.exe", "notes.txt"], azure)).rejects.toThrow(
      /Not a signable Windows program: notes\.txt/u,
    );
    // Legacy `Invoke-TrustedSigning -Files` splits its one argument at commas.
    await expect(
      signing.signWindowsPrograms(["C:/build/app.exe", "C:/build/a,b.dll"], {
        ...azure,
        OPENSTEER_WINDOWS_SIGNER: "trusted-signing",
      }),
    ).rejects.toThrow(/must not have a comma in its path: C:\/build\/a,b\.dll/u);
    expect(signing.azureSignerMode(azure)).toBe("pinned-jar");
    expect(signing.azureSignerMode({ ...azure, OPENSTEER_WINDOWS_SIGNER: "trusted-signing" })).toBe(
      "trusted-signing",
    );
    expect(() =>
      signing.azureSignerMode({ ...azure, OPENSTEER_WINDOWS_SIGNER: "unknown" }),
    ).toThrow(/Unsupported OPENSTEER_WINDOWS_SIGNER/u);
    await expect(signing.signWindowsPrograms(["C:/build/bad\n.exe"], azure)).rejects.toThrow(
      /quotes or newlines/u,
    );
    await expect(
      signing.signWindowsPrograms(["app.exe"], { ...azure, WIN_CSC_LINK: "cert.pfx" }),
    ).rejects.toThrow(/ambiguous/u);
  });

  it("verifies pinned jsign digest, strips child env, keeps tokens out of argv/errors, and does not retry auth failures", async () => {
    const scratch = await temporary();
    const fakeJar = path.join(scratch, "jsign-7.6.jar");
    const jarBytes = Buffer.from("fake-jar-contents");
    const jarDigest = createHash("sha256").update(jarBytes).digest("hex");
    await writeFile(fakeJar, jarBytes);

    // Digest mismatch fails closed both on disk and on download.
    await expect(
      signing.ensurePinnedJsignJar({ jarPath: fakeJar, expectedSha256: "0".repeat(64) }),
    ).rejects.toThrow(/SHA-256 mismatch/u);
    await expect(
      signing.ensurePinnedJsignJar({
        url: "https://example.test/jsign-7.6.jar",
        expectedSha256: "0".repeat(64),
        fetch: vi.fn(async () => new Response(jarBytes)) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/u);

    const oidcJwt = `eyJhbGciOiJSUzI1NiJ9.${"x".repeat(32)}.${"y".repeat(32)}`;
    const accessToken = `eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.${"m".repeat(32)}.${"n".repeat(32)}`;
    const envWithSecrets = {
      ...azure,
      OPENSTEER_WINDOWS_SIGNER: "pinned-jar",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/oidc?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "github-oidc-bearer-secret",
      GITHUB_TOKEN: "ghs_top_secret_token",
      AZURE_CLIENT_ID: "client-guid",
      AZURE_TENANT_ID: "tenant-guid",
      PATH: "/usr/bin",
    };

    // Direct Entra OIDC token exchange succeeds and sends the exact expected scope & assertion.
    const goodFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const href = input instanceof URL ? input.href : String(input);
      if (href.startsWith("https://token.actions.test/oidc")) {
        expect(new URL(href).searchParams.get("audience")).toBe("api://AzureADTokenExchange");
        return new Response(JSON.stringify({ value: oidcJwt }));
      }
      expect(href).toBe("https://login.microsoftonline.com/tenant-guid/oauth2/v2.0/token");
      const form = new URLSearchParams(String(init?.body ?? ""));
      expect(form.get("client_id")).toBe("client-guid");
      expect(form.get("client_assertion")).toBe(oidcJwt);
      expect(form.get("client_assertion_type")).toBe(
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      );
      expect(form.get("grant_type")).toBe("client_credentials");
      expect(form.get("scope")).toBe("https://codesigning.azure.net/.default");
      return new Response(JSON.stringify({ access_token: accessToken }));
    }) as unknown as typeof fetch;

    const observedRuns: Array<{
      args: readonly string[];
      env: Record<string, string>;
      list: string;
    }> = [];
    await signing.signAzurePinnedJarBatch(
      ["C:\\build\\Opensteer.exe", "C:\\build\\dir,with,comma\\addon.node"],
      envWithSecrets,
      {
        jarPath: fakeJar,
        expectedSha256: jarDigest,
        javaPath: "java",
        fetch: goodFetch,
        retryDelays: [1],
        run: async (_exe, args, childEnv) => {
          const filelistArg = args.find((arg) => arg.startsWith("@"));
          const list = filelistArg ? await readFile(filelistArg.slice(1), "utf8") : "";
          observedRuns.push({ args, env: childEnv, list });
          return { ok: true, reason: "exit 0", stdout: "", stderr: "", timedOut: false };
        },
      },
    );

    expect(observedRuns).toHaveLength(1);
    const runCall = observedRuns[0]!;
    expect(runCall.args).toContain("--storetype");
    expect(runCall.args).toContain("TRUSTEDSIGNING");
    expect(runCall.args).toContain("--storepass");
    expect(runCall.args).toContain("env:OPENSTEER_AZURE_SIGNING_ACCESS_TOKEN");
    expect(runCall.args.join(" ")).not.toContain(accessToken);
    expect(runCall.args.join(" ")).not.toContain(oidcJwt);
    expect(runCall.list).toContain('"C:\\build\\dir,with,comma\\addon.node"');
    // Stripped child env carries the signing token and excludes OIDC/GitHub tokens.
    expect(runCall.env.OPENSTEER_AZURE_SIGNING_ACCESS_TOKEN).toBe(accessToken);
    expect(runCall.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
    expect(runCall.env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(runCall.env.GITHUB_TOKEN).toBeUndefined();

    // Error diagnostics redact the access token if the child ever echoes it.
    const failedErr = await signing
      .signAzurePinnedJarBatch(["C:\\build\\Opensteer.exe"], envWithSecrets, {
        jarPath: fakeJar,
        expectedSha256: jarDigest,
        javaPath: "java",
        fetchToken: async () => accessToken,
        retryDelays: [1],
        run: async () => ({
          ok: false,
          reason: "exit 1",
          stdout: "",
          stderr: `Failed with token ${accessToken}`,
          timedOut: false,
        }),
      })
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(failedErr?.message).toMatch(/Azure Artifact Signing \(pinned jar\) failed/u);
    expect(failedErr?.message).not.toContain(accessToken);

    // Non-transient Entra auth failure (401 + AADSTS) is never retried and never leaks body text.
    const authFailFetch = vi.fn(async (input: URL | RequestInfo) => {
      const href = input instanceof URL ? input.href : String(input);
      if (href.startsWith("https://token.actions.test/oidc")) {
        return new Response(JSON.stringify({ value: oidcJwt }));
      }
      return new Response(
        JSON.stringify({
          error: "invalid_client",
          error_description:
            "AADSTS70021: No matching federated identity record. sensitive-tenant-detail",
        }),
        { status: 401 },
      );
    }) as unknown as typeof fetch;
    const runSpy = vi.fn();
    const authErr = await signing
      .signAzurePinnedJarBatch(["C:\\build\\Opensteer.exe"], envWithSecrets, {
        jarPath: fakeJar,
        expectedSha256: jarDigest,
        javaPath: "java",
        fetch: authFailFetch,
        retryDelays: [1, 1],
        run: runSpy,
      })
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      );
    expect(authErr?.message).toBe("Azure Entra token exchange failed (HTTP 401, AADSTS70021).");
    expect(authErr?.message).not.toContain("sensitive-tenant-detail");
    expect(authErr?.message).not.toContain(oidcJwt);
    expect(authFailFetch).toHaveBeenCalledTimes(2);
    expect(runSpy).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "runs a signing command once per program with its absolute path",
    async () => {
      const root = await temporary();
      const log = path.join(root, "signed.log");
      const command = path.join(root, "signer");
      await writeFile(command, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${log}"\n`, { mode: 0o755 });
      const programs = ["bin/node.exe", path.join(root, "lib", "libpq.dll"), "addon.node"];
      await signing.signWindowsPrograms(programs, {
        ...release,
        OPENSTEER_WINDOWS_SIGN_COMMAND: ` ${command} `,
      });
      expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(
        programs.map((program) => path.resolve(program)),
      );
    },
  );

  it("signs Azure batches of at most 80 programs", () => {
    const files = Array.from({ length: 161 }, (_, index) => `C:/runtime/program-${index}.dll`);
    const batches = signing.azureSigningBatches(files);
    expect(batches.map((batch) => batch.length)).toEqual([80, 80, 1]);
    expect(batches.flat()).toEqual(files);
    // Every batch's comma-joined paths stay well inside the module's 10,000-character batches.
    const longest = Array.from(
      { length: 80 },
      (_, index) =>
        `D:\\a\\opensteer\\opensteer\\apps\\desktop\\release\\win-unpacked\\resources\\personal-runtime\\services\\node_modules\\program-${index}.dll`,
    ).join(",");
    expect(longest.length).toBeLessThan(10_000);
  });

  it("retries only throttling, server and network failures", () => {
    for (const message of [
      "Status: 429 (Too Many Requests)",
      "Response status code does not indicate success: 503 (Service Unavailable).",
      "InternalError: the signing service failed",
      "The operation has timed out.",
      "read ECONNRESET",
      "connect ETIMEDOUT 20.1.2.3:443",
      "socket hang up",
      "GitHub's federated token request failed (TimeoutError).",
      "GitHub refused the federated token request (HTTP 502).",
    ])
      expect(signing.transientAzureFailure(message), message).toBe(true);
    for (const message of [
      "AADSTS700024: Client assertion is not within its valid time range. 503",
      "Status: 403 (Forbidden)",
      "Unauthorized",
      "Import-Module : The specified module 'TrustedSigning' with version '0.5.8' was not loaded",
      "SignTool Error: File not found: C:\\build\\libvips-500.dll",
      "Invalid certificate profile name",
    ])
      expect(signing.transientAzureFailure(message), message).toBe(false);
  });

  it("does not refresh an Azure sign-in outside GitHub Actions' OIDC", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    expect(await signing.refreshAzureOidcLogin(azure)).toBe(false);
    expect(
      await signing.refreshAzureOidcLogin({
        ...azure,
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/?api-version=2.0",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
        AZURE_CLIENT_ID: "client",
      }),
    ).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("asks GitHub for an Azure-audience token and never reports it", async () => {
    const token = `eyJhbGciOiJSUzI1NiJ9.${"a".repeat(40)}.${"b".repeat(40)}`;
    const request = vi.fn(async () => new Response(JSON.stringify({ value: token })));
    vi.stubGlobal("fetch", request);
    const oidc = {
      ...azure,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-bearer-secret",
      AZURE_CLIENT_ID: " client-id ",
      AZURE_TENANT_ID: "tenant-id",
      // No Windows PowerShell here, so the Azure CLI sign-in fails after the request.
      SystemRoot: "C:\\NoWindows",
    };
    const failure = await signing.refreshAzureOidcLogin(oidc).then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(failure?.message).toMatch(/Azure sign-in with a fresh GitHub federated token failed/u);
    expect(failure?.message).not.toContain(token);
    expect(failure?.message).not.toContain("request-bearer-secret");
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.searchParams.get("api-version")).toBe("2.0");
    expect(url.searchParams.get("audience")).toBe("api://AzureADTokenExchange");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer request-bearer-secret");

    request.mockImplementation(async () => new Response("unavailable", { status: 503 }));
    await expect(signing.refreshAzureOidcLogin(oidc)).rejects.toThrow(/HTTP 503/u);
    request.mockImplementation(async () => new Response(JSON.stringify({ value: "not a jwt" })));
    await expect(signing.refreshAzureOidcLogin(oidc)).rejects.toThrow(/invalid federated token/u);
  });

  it("throttles OIDC refreshes within the cooldown unless forced or expired", async () => {
    const token = `eyJhbGciOiJSUzI1NiJ9.${"c".repeat(40)}.${"d".repeat(40)}`;
    const request = vi.fn(async () => new Response(JSON.stringify({ value: token })));
    vi.stubGlobal("fetch", request);
    const run = vi.fn(async () => ({
      ok: true,
      reason: "exit 0",
      stdout: "",
      stderr: "",
      timedOut: false,
    }));
    const oidc = {
      ...azure,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/token?api-version=2.0",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-bearer-secret",
      AZURE_CLIENT_ID: "client-id",
      AZURE_TENANT_ID: "tenant-id",
    };
    let clock = 1_000_000;
    expect(await signing.refreshAzureOidcLogin(oidc, { now: () => clock, run })).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    // Within 10 minutes: skipped without hitting GitHub or PowerShell.
    clock += 9 * 60_000;
    expect(await signing.refreshAzureOidcLogin(oidc, { now: () => clock, run })).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    // Forced (retry path): refreshes immediately.
    expect(await signing.refreshAzureOidcLogin(oidc, { force: true, now: () => clock, run })).toBe(
      true,
    );
    expect(request).toHaveBeenCalledTimes(2);
    // Past 10 minutes: refreshes again automatically.
    clock += 10 * 60_000;
    expect(await signing.refreshAzureOidcLogin(oidc, { now: () => clock, run })).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("strips PSModulePath so Windows PowerShell 5.1 uses its own module path under pwsh", () => {
    expect(
      signing.windowsPowerShellEnvironment({
        PSModulePath: "C:\\Users\\runner\\Documents\\PowerShell\\Modules",
        psmodulepath: "C:\\Other",
        SystemRoot: "C:\\Windows",
        PATH: "C:\\Windows\\System32",
      }),
    ).toEqual({
      SystemRoot: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
    });
  });

  it("finds Windows PowerShell under the system root without regard to case", () => {
    expect(signing.windowsPowerShellPath({ systemroot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(signing.windowsPowerShellPath({ SystemRoot: "relative", WINDIR: "E:\\Win" })).toBe(
      "E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(signing.windowsPowerShellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  describe("Authenticode verification", () => {
    const subject =
      'CN="SteerLabs, Inc.", O="SteerLabs, Inc.", L=San Francisco, S=California, C=US';
    const issuer = "CN=Microsoft ID Verified CS EOC CA 01, O=Microsoft Corporation, C=US";
    const signed = (file: string, overrides: Record<string, unknown> = {}) => ({
      path: file,
      status: "Valid",
      signatureType: "Authenticode",
      subject,
      issuer,
      timestamped: true,
      ekus: ["1.3.6.1.5.5.7.3.3", "1.3.6.1.4.1.311.97.1.0"],
      ...overrides,
    });
    const verify = (
      overrides: Record<string, unknown>,
      options: Parameters<typeof signing.verifyWindowsSignatures>[1] = {},
    ) =>
      signing.verifyWindowsSignatures(["C:/release/app.exe"], {
        env: {},
        read: (files) => files.map((file) => signed(file, overrides)) as never,
        ...options,
      });

    const canonicalSteerLabs =
      'subject=C="US",CN="SteerLabs, Inc.",L="San Francisco",O="SteerLabs, Inc.",S="California"';

    it("names the signer by canonical subject DN across daily renewals and intermediate CA rotations", () => {
      const escapedSubject =
        "CN=SteerLabs\\, Inc., O=SteerLabs\\, Inc., L=San Francisco, S=California, C=US";
      const secondIssuer = "CN=Microsoft ID Verified CS EOC CA 02, O=Microsoft Corporation, C=US";
      const read = vi.fn((files: readonly string[]) => [
        signed(files[0]!, { subject, issuer }),
        signed(files[1]!, { subject: escapedSubject, issuer: secondIssuer }),
      ]);
      expect(
        signing.verifyWindowsSignatures(["C:/a.exe", "C:/b.dll"], {
          env: { OPENSTEER_WINDOWS_PUBLISHER_NAME: "SteerLabs, Inc." },
          read,
        }),
      ).toEqual([canonicalSteerLabs, canonicalSteerLabs]);
      // Every file is read in the one run.
      expect(read).toHaveBeenCalledTimes(1);
      expect(read.mock.calls[0]![0]).toEqual(["C:/a.exe", "C:/b.dll"]);
    });

    it("requires a valid, timestamped code signing signature", () => {
      expect(() => verify({ status: "NotSigned", subject: null, issuer: null })).toThrow(
        /does not carry a valid Authenticode signature \(NotSigned\)/u,
      );
      expect(() => verify({ status: "HashMismatch" })).toThrow(/HashMismatch/u);
      expect(() => verify({ signatureType: "Catalog" })).toThrow(
        /embedded Authenticode signature \(got Catalog\)/u,
      );
      expect(() => verify({ signatureType: undefined })).toThrow(
        /embedded Authenticode signature \(got none\)/u,
      );
      expect(() => verify({ timestamped: false })).toThrow(/no RFC 3161 timestamp/u);
      expect(verify({ timestamped: false }, { requireTimestamp: false })).toHaveLength(1);
      expect(() => verify({ ekus: ["1.3.6.1.5.5.7.3.1"] })).toThrow(/code signing certificate/u);
      expect(() => verify({ ekus: [] })).toThrow(/code signing certificate/u);
      expect(verify({ ekus: [] }, { requireCodeSigningEku: false })).toHaveLength(1);
      expect(() =>
        signing.verifyWindowsSignatures(["C:/release/app.exe"], {
          env: {},
          read: () => [signed("C:/release/other.exe")] as never,
        }),
      ).toThrow(/No Authenticode signature was reported for C:\/release\/app\.exe/u);
      expect(() =>
        signing.verifyWindowsSignatures(["C:/a.exe", "C:/b.exe"], {
          env: {},
          read: () => [signed("C:/a.exe")] as never,
        }),
      ).toThrow(/one signature per file/u);
    });

    it("matches the publisher as electron-updater matches an update's publisherName", () => {
      // A bare name is the certificate's common name.
      expect(verify({}, { expectedPublisher: "SteerLabs, Inc." })).toHaveLength(1);
      expect(() => verify({}, { expectedPublisher: "SteerLabs" })).toThrow(
        /not the Windows publisher SteerLabs/u,
      );
      // A distinguished name must match in every part it names.
      expect(verify({}, { expectedPublisher: 'CN="SteerLabs, Inc.", C=US' })).toHaveLength(1);
      expect(() => verify({}, { expectedPublisher: 'CN="SteerLabs, Inc.", C=GB' })).toThrow(
        /not the Windows publisher/u,
      );
      // The release's publisher is the default, and any valid signer passes only without one.
      expect(() =>
        verify(
          { subject: "CN=Someone Else, O=Someone Else, C=US" },
          { env: { OPENSTEER_WINDOWS_PUBLISHER_NAME: " SteerLabs, Inc. " } },
        ),
      ).toThrow(/not the Windows publisher SteerLabs, Inc\./u);
      expect(verify({ subject: "CN=Someone Else, C=US" })).toEqual([
        'subject=C="US",CN="Someone Else"',
      ]);
    });

    it("keeps cloudflared's own publisher", () => {
      const cloudflare =
        'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", L=San Francisco, S=California, C=US';
      const canonicalCloudflare =
        'subject=C="US",CN="Cloudflare, Inc.",L="San Francisco",O="Cloudflare, Inc.",S="California"';
      const read = (overrides: Record<string, unknown>) => () =>
        [signed("C:/cloudflared.exe", { subject: cloudflare, ...overrides })] as never;
      const env = { OPENSTEER_WINDOWS_PUBLISHER_NAME: "SteerLabs, Inc." };
      expect(
        signing.verifyCloudflaredSignature("C:/cloudflared.exe", env, { read: read({}) }),
      ).toBe(canonicalCloudflare);
      expect(() =>
        signing.verifyCloudflaredSignature("C:/cloudflared.exe", env, {
          read: read({ subject }),
        }),
      ).toThrow(/not the Windows publisher CN="Cloudflare, Inc\."/u);
      expect(() =>
        signing.verifyCloudflaredSignature("C:/cloudflared.exe", env, {
          read: read({ timestamped: false }),
        }),
      ).toThrow(/timestamp/u);
      expect(() =>
        signing.verifyCloudflaredSignature("C:/cloudflared.exe", env, {
          read: read({ signatureType: "Catalog" }),
        }),
      ).toThrow(/embedded Authenticode signature \(got Catalog\)/u);
    });

    it("partitions pinned upstream-signed PEs from release-signed PEs and verifies packages in one run", async () => {
      expect(signing.windowsVcRuntimeLibraries).toEqual([
        "msvcp140.dll",
        "vcruntime140.dll",
        "vcruntime140_1.dll",
      ]);

      // Exact upstream-signed allowlist matching (append-only publisher lists).
      expect(signing.windowsUpstreamPublishers("resources/cloudflared/cloudflared.exe")).toEqual([
        'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", C=US',
      ]);
      expect(signing.personalRuntimeUpstreamPublishers("node/bin/node.exe")).toEqual([
        'CN="OpenJS Foundation", O="OpenJS Foundation", C=US',
      ]);
      expect(signing.personalRuntimeUpstreamPublishers("bin/opencode.exe")).toEqual([
        'CN="Anomaly Innovations, Inc https://anoma.ly/", O="Anomaly Innovations, Inc https://anoma.ly/", C=US',
      ]);
      expect(signing.personalRuntimeUpstreamPublishers("postgres/bin/postgres.exe")).toEqual([
        'CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US',
      ]);
      expect(signing.personalRuntimeUpstreamPublishers("postgres/lib/plpgsql.dll")).toEqual([
        'CN="EnterpriseDB Corporation", O="EnterpriseDB Corporation", C=US',
      ]);
      expect(signing.personalRuntimeUpstreamPublishers("codex/bin/codex.exe")).toEqual([
        'CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", C=US',
      ]);
      expect(
        signing.personalRuntimeUpstreamPublishers("codex/codex-resources/voice/bin/glib-2.0-0.dll"),
      ).toEqual(['CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", C=US']);

      // Everything else (including any VC++ runtime DLL and non-existent legacy paths) must be
      // signed by the Opensteer release identity.
      for (const releasePath of [
        "bin/opensteer-host.exe",
        "bin/opensteer-native-fs.exe",
        "postgres/bin/msvcp140.dll",
        "postgres/bin/msvcp140_1.dll",
        "postgres/bin/vcruntime140.dll",
        "postgres/bin/vcruntime140_1.dll",
        "postgres-legacy-17/bin/postgres.exe",
        "codex/codex-path/rg.exe",
        "codex/codex-resources/voice/bin/vcruntime140.dll",
        "services/node_modules/@cloudflare/workerd-windows-64/bin/workerd.exe",
        "services/node_modules/@cloudflare/workerd-windows-64/bin/msvcp140.dll",
        "services/node_modules/@img/sharp-win32-x64/lib/sharp-win32-x64.node",
      ]) {
        expect(signing.personalRuntimeUpstreamPublishers(releasePath), releasePath).toBeUndefined();
      }
      // Traversal and alternate-data-stream / colon paths fail closed.
      expect(() =>
        signing.personalRuntimeUpstreamPublishers("../cloudflared/cloudflared.exe"),
      ).toThrow(/must not contain/u);
      expect(() => signing.personalRuntimeUpstreamPublishers("postgres/bin/x.dll:y.dll")).toThrow(
        /must not contain/u,
      );

      // Multi-publisher lists accept any matching member and reject empty lists.
      expect(
        verify({}, { expectedPublisher: ['CN="Legacy Org", C=US', 'CN="SteerLabs, Inc.", C=US'] }),
      ).toHaveLength(1);
      expect(() => verify({}, { expectedPublisher: [] })).toThrow(
        /No valid expected Windows publisher/u,
      );

      const partitioned = signing.partitionWindowsRuntimePrograms([
        "bin/opensteer-host.exe",
        "node/bin/node.exe",
        "postgres/bin/postgres.exe",
        "postgres/bin/vcruntime140.dll",
        "codex/bin/codex.exe",
        "codex/codex-path/rg.exe",
        "bin/opencode.exe",
      ]);
      expect(partitioned.releaseSigned).toEqual([
        "bin/opensteer-host.exe",
        "postgres/bin/vcruntime140.dll",
        "codex/codex-path/rg.exe",
      ]);
      expect(partitioned.upstream.map((item) => item.path)).toEqual([
        "node/bin/node.exe",
        "postgres/bin/postgres.exe",
        "codex/bin/codex.exe",
        "bin/opencode.exe",
      ]);

      // Unified package verification checks both release and upstream publishers in one run.
      const appRoot = await temporary();
      const files = [
        path.join(appRoot, "Opensteer.exe"),
        path.join(appRoot, "ffmpeg.dll"),
        path.join(appRoot, "resources", "cloudflared", "cloudflared.exe"),
        path.join(appRoot, "resources", "personal-runtime", "node", "bin", "node.exe"),
        path.join(appRoot, "resources", "personal-runtime", "postgres", "bin", "postgres.exe"),
        path.join(appRoot, "resources", "personal-runtime", "postgres", "bin", "vcruntime140.dll"),
        path.join(appRoot, "resources", "personal-runtime", "codex", "bin", "codex.exe"),
        path.join(appRoot, "resources", "personal-runtime", "codex", "codex-path", "rg.exe"),
        path.join(appRoot, "resources", "personal-runtime", "bin", "opencode.exe"),
      ];
      const subjectsByBasename: Record<string, string> = {
        "Opensteer.exe": subject,
        "ffmpeg.dll": subject,
        "vcruntime140.dll": subject,
        "rg.exe": subject,
        "cloudflared.exe": 'CN="Cloudflare, Inc.", O="Cloudflare, Inc.", C=US',
        "node.exe": "CN=OpenJS Foundation, O=OpenJS Foundation, C=US",
        "postgres.exe": "CN=EnterpriseDB Corporation, O=EnterpriseDB Corporation, C=US",
        "codex.exe": 'CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", C=US',
        "opencode.exe":
          'CN="Anomaly Innovations, Inc https://anoma.ly/", O="Anomaly Innovations, Inc https://anoma.ly/", C=US',
      };
      const read = vi.fn((targets: readonly string[]) =>
        targets.map((file) =>
          signed(file, {
            signatureType: "Authenticode",
            subject: subjectsByBasename[path.basename(file)],
          }),
        ),
      );
      const summary = signing.verifyWindowsPackageSignatures(appRoot, files, {
        env: {},
        expectedPublisher: "SteerLabs, Inc.",
        read,
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(summary.releaseCount).toBe(4);
      expect(summary.upstreamCount).toBe(5);

      // Upstream-only check skips release files and checks only the 5 pinned upstream PEs.
      read.mockClear();
      const upstreamSummary = signing.verifyWindowsUpstreamSignatures(appRoot, files, {
        env: {},
        read,
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(upstreamSummary.upstreamCount).toBe(5);
      expect(upstreamSummary.releaseCount).toBe(4);

      // By default (after-sign), even the release publisher on an allowlisted upstream path fails
      // closed so a build regression cannot silently spend Azure signing quota.
      const legacyNodeReleaseSigned = (targets: readonly string[]) =>
        targets.map((file) =>
          signed(file, {
            signatureType: "Authenticode",
            subject: file.endsWith("node.exe") ? subject : subjectsByBasename[path.basename(file)],
          }),
        );
      expect(() =>
        signing.verifyWindowsPackageSignatures(appRoot, files, {
          env: {},
          expectedPublisher: "SteerLabs, Inc.",
          read: legacyNodeReleaseSigned,
        }),
      ).toThrow(/node\.exe is signed by .* not the Windows publisher CN="OpenJS Foundation"/u);

      // With `allowReleaseIdentityForUpstream` (launch-tooling verifying an older Stable
      // promotion), the Desktop release identity is accepted at an allowlisted path — and still
      // must match the exact same canonical release identity as `Opensteer.exe`.
      const promotedSummary = signing.verifyWindowsPackageSignatures(appRoot, files, {
        env: {},
        expectedPublisher: "SteerLabs, Inc.",
        allowReleaseIdentityForUpstream: true,
        read: legacyNodeReleaseSigned,
      });
      expect(promotedSummary.releaseCount).toBe(5);
      expect(promotedSummary.upstreamCount).toBe(4);

      expect(() =>
        signing.verifyWindowsPackageSignatures(appRoot, files, {
          env: {},
          expectedPublisher: "SteerLabs, Inc.",
          allowReleaseIdentityForUpstream: true,
          read: (targets) =>
            targets.map((file) =>
              signed(file, {
                signatureType: "Authenticode",
                subject: file.endsWith("node.exe")
                  ? 'CN="SteerLabs, Inc.", O="Different Org", C=US'
                  : subjectsByBasename[path.basename(file)],
              }),
            ),
        }),
      ).toThrow(/node\.exe was not signed by the Desktop release identity/u);

      // Catalog-only signature on any binary fails closed.
      expect(() =>
        signing.verifyWindowsPackageSignatures(appRoot, files, {
          env: {},
          expectedPublisher: "SteerLabs, Inc.",
          read: (targets) =>
            targets.map((file) =>
              signed(file, {
                signatureType: file.endsWith("vcruntime140.dll") ? "Catalog" : "Authenticode",
                subject: subjectsByBasename[path.basename(file)],
              }),
            ),
        }),
      ).toThrow(/vcruntime140\.dll must carry an embedded Authenticode signature \(got Catalog\)/u);

      // Mismatched release identity across two release-signed files fails closed.
      expect(() =>
        signing.verifyWindowsPackageSignatures(appRoot, files, {
          env: {},
          expectedPublisher: "SteerLabs, Inc.",
          read: (targets) =>
            targets.map((file) =>
              signed(file, {
                signatureType: "Authenticode",
                subject: file.endsWith("ffmpeg.dll")
                  ? 'CN="SteerLabs, Inc.", O="Different Org", C=US'
                  : subjectsByBasename[path.basename(file)],
              }),
            ),
        }),
      ).toThrow(/ffmpeg\.dll was not signed by the Desktop release identity/u);

      // A path outside appRoot fails closed.
      expect(() =>
        signing.verifyWindowsPackageSignatures(appRoot, [path.join(appRoot, "..", "escape.exe")], {
          env: {},
          expectedPublisher: "SteerLabs, Inc.",
          read,
        }),
      ).toThrow(/outside the Windows package root/u);
    });

    it("parses quoted, escaped and bare distinguished names", () => {
      expect(Object.fromEntries(signing.parseDistinguishedName(subject))).toEqual({
        CN: "SteerLabs, Inc.",
        O: "SteerLabs, Inc.",
        L: "San Francisco",
        S: "California",
        C: "US",
      });
      expect(signing.parseDistinguishedName("SteerLabs, Inc.").size).toBe(0);
    });

    it("refuses to read a file that is missing or not a regular file", async () => {
      const root = await temporary();
      await expect(async () =>
        signing.readAuthenticodeSignatures([path.join(root, "missing.exe")], {}),
      ).rejects.toThrow(/does not exist/u);
      await expect(async () => signing.readAuthenticodeSignatures([root], {})).rejects.toThrow(
        /must be a regular file/u,
      );
      expect(signing.readAuthenticodeSignatures([], {})).toEqual([]);
    });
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
