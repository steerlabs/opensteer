import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process") as typeof import("node:child_process");
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "iphone-release-")));
  roots.push(directory);
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  const binary = path.join(directory, "opensteer-iphone-bridge");
  writeFileSync(binary, bytes, { mode: 0o755 });
  const manifest = {
    schemaVersion: 1,
    operatingSystem: "darwin",
    architecture: "arm64",
    binarySha256: createHash("sha256").update(bytes).digest("hex"),
    protocolVersion: 1,
  };
  const writeManifest = (value: unknown) =>
    writeFileSync(path.join(directory, "release.json"), JSON.stringify(value));
  writeManifest(manifest);
  return { directory, binary, bytes, manifest, writeManifest };
}
type Verify = (
  directory: string,
  options: { architecture: string; release: boolean; teamId?: string },
) => unknown;
function verifier() {
  return require("./mac-program-release.cjs") as {
    verifyIphoneBridgeRelease: Verify;
    verifyPluginAppGuardRelease: Verify;
  };
}
it.skipIf(process.platform === "win32")(
  "pins a strict bridge manifest to an executable of the package architecture",
  () => {
    const f = fixture();
    const verify = () =>
      verifier().verifyIphoneBridgeRelease(f.directory, { architecture: "arm64", release: false });
    expect(verify()).toEqual(f.manifest);
    for (const change of [
      { protocolVersion: 2 },
      { extra: true },
      { architecture: "amd64" },
      { binarySha256: "a".repeat(64) },
    ]) {
      f.writeManifest({ ...f.manifest, ...change });
      expect(verify).toThrow();
    }
    f.writeManifest(f.manifest);
    expect(() =>
      verifier().verifyIphoneBridgeRelease(f.directory, { architecture: "amd64", release: false }),
    ).toThrow();
    writeFileSync(f.binary, Buffer.concat([f.bytes, Buffer.from("tampered")]));
    expect(verify).toThrow();
    writeFileSync(f.binary, f.bytes);
    chmodSync(f.binary, 0o644);
    expect(verify).toThrow();
    rmSync(f.binary);
    expect(verify).toThrow();
  },
);
it.skipIf(process.platform === "win32")(
  "requires the bridge Developer ID, hardened runtime, timestamp and no entitlements",
  () => {
    const f = fixture();
    let detail =
      "Identifier=com.opensteer.iphone-bridge\nTeamIdentifier=B47U2LLKHW\nAuthority=Developer ID Application: Fixture\nCodeDirectory v=20500 flags=0x10000(runtime)\nTimestamp=fixture\n";
    let entitlements = "";
    vi.spyOn(childProcess, "spawnSync").mockImplementation(() => ({
      status: 0,
      stdout: detail,
      stderr: "",
      pid: 0,
      output: [],
      signal: null,
    }));
    vi.spyOn(childProcess, "execFileSync").mockImplementation((_file, args) => {
      const argv = args as string[];
      if (argv.includes("--verbose=4")) return detail;
      if (argv.includes("--entitlements")) return entitlements;
      if (argv.includes("plutil") || argv.includes("json"))
        return '{"com.apple.security.cs.allow-jit":true}';
      return "";
    });
    const verify = () =>
      verifier().verifyIphoneBridgeRelease(f.directory, {
        architecture: "arm64",
        release: true,
        teamId: "B47U2LLKHW",
      });
    expect(verify()).toEqual(f.manifest);
    for (const line of [
      "Identifier=com.opensteer.iphone-bridge",
      "TeamIdentifier=B47U2LLKHW",
      "Authority=Developer ID Application: Fixture",
      "CodeDirectory v=20500 flags=0x10000(runtime)",
      "Timestamp=fixture",
    ]) {
      const valid = detail;
      detail = detail.replace(line, "");
      expect(verify).toThrow();
      detail = valid;
    }
    entitlements = "<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>";
    expect(verify).toThrow();
  },
);

it.skipIf(process.platform !== "darwin")(
  "packs a plugin app guard only as its build left it, and never a development one in a release",
  () => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "guard-release-")));
    roots.push(directory);
    const binary = path.join(directory, "opensteer-plugin-app-guard");
    // A real program, signed as a development build signs its guard.
    copyFileSync("/usr/bin/true", binary);
    const architecture = process.arch === "x64" ? "amd64" : "arm64";
    const slice = architecture === "amd64" ? "x86_64" : "arm64e";
    childProcess.execFileSync("/usr/bin/lipo", ["-thin", slice, binary, "-output", binary]);
    childProcess.execFileSync("/usr/bin/codesign", [
      "--force",
      "--sign",
      "-",
      "--timestamp=none",
      "--identifier",
      "com.opensteer.plugin-app-guard",
      binary,
    ]);
    const pin = () =>
      writeFileSync(
        path.join(directory, "release.json"),
        JSON.stringify({
          architecture,
          binarySha256: createHash("sha256").update(readFileSync(binary)).digest("hex"),
          operatingSystem: "darwin",
          schemaVersion: 1,
        }),
      );
    pin();
    const verify = (release: boolean) =>
      verifier().verifyPluginAppGuardRelease(directory, {
        architecture,
        release,
        teamId: "B47U2LLKHW",
      });
    expect(() => verify(false)).not.toThrow();
    expect(() => verify(true)).toThrow();
    chmodSync(binary, 0o755);
    writeFileSync(binary, "x", { flag: "a" });
    expect(() => verify(false)).toThrow("Plugin app guard release manifest, digest");
  },
);
