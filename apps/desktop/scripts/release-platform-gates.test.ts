import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const linuxPackage = require("./linux-package.cjs") as {
  readonly parseGlibcNeeds: (output: string) => string | undefined;
  readonly removeSharedWriteAccess: (file: string) => void;
  readonly finishLinuxPackage: (
    context: unknown,
    readVersionInfo?: (file: string) => string,
  ) => void;
};
const { windowsSignedPrograms } = require("./after-sign.cjs") as {
  readonly windowsSignedPrograms: (
    manifest: unknown,
    harnessModes: Record<string, "code" | "executable">,
  ) => readonly string[];
};
const { verifyChromeNativeHostBinary } = require("./after-pack.cjs") as {
  readonly verifyChromeNativeHostBinary: (
    resources: string,
    operatingSystem: string,
    architecture: string,
  ) => void;
};

const roots: string[] = [];
afterEach(async () => {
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
