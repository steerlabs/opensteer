import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { it, expect, vi } from "vitest";
const require = createRequire(import.meta.url);
const { exitPlist, reviewedBytes, homeExitRelease } = require("./home-exit-release.cjs") as {
  homeExitRelease: (
    contents: string,
    stage: boolean,
    release: boolean,
    options?: {
      architecture?: string;
      run?: typeof execFileSync;
    },
  ) => void;
  exitPlist: (team: string) => string;
  reviewedBytes: (path: string, digest: string) => Buffer;
};

function walkFiles(root: string, dir = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(root, full));
    else out.push(relative(root, full));
  }
  return out.sort();
}

it("pins the signed Electron app in the opt-in daemon plist without a UID fallback", () => {
  const plist = exitPlist("AABBCC1234");
  const id = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8").match(
    /^appId: (.+)$/mu,
  )![1]!;
  expect(plist).toContain('identifier "' + id + '"');
  expect(plist).toContain("<string>" + id + "</string>");
  expect(plist).toContain("anchor apple generic");
  expect(plist).toContain('certificate leaf[subject.OU] = "AABBCC1234"');
  expect(plist).toContain(
    "<key>BundleProgram</key><string>Contents/Library/HelperTools/opensteer-home-exit</string>",
  );
  expect(plist).not.toContain("--allow-");
  expect(() => exitPlist("invalid")).toThrow();
  expect(() => reviewedBytes(fileURLToPath(import.meta.url), "0".repeat(64))).toThrow("digest");
});

it("keeps a default package empty without signing or loading a helper", () => {
  const contents = mkdtempSync(join(tmpdir(), "exit-package-"));
  try {
    vi.stubEnv("OPENSTEER_HOME_EXIT_BINARY_SOURCE", undefined);
    vi.stubEnv("OPENSTEER_HOME_EXIT_BINARY_SHA256", undefined);
    homeExitRelease(contents, true, false);
    homeExitRelease(contents, false, true);
    expect(readdirSync(contents)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(contents, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")(
  "bundles and signs only the arch-matched helper and tiny SMAppService glue, with no extra download bloat",
  () => {
    const work = mkdtempSync(join(tmpdir(), "exit-release-"));
    const contents = join(work, "Contents");
    const helperArm64 = join(work, "opensteer-home-exit-arm64");
    const helperUniversal = join(work, "opensteer-home-exit-universal");
    try {
      const sourceC = join(work, "stub.c");
      const { writeFileSync } = require("node:fs") as typeof import("node:fs");
      writeFileSync(sourceC, "int main(void) { return 0; }\n");
      execFileSync("/usr/bin/xcrun", [
        "clang",
        "-mmacosx-version-min=13.0",
        "-arch",
        "arm64",
        sourceC,
        "-o",
        helperArm64,
      ]);
      execFileSync("/usr/bin/xcrun", [
        "clang",
        "-mmacosx-version-min=13.0",
        "-arch",
        "arm64",
        "-arch",
        "x86_64",
        sourceC,
        "-o",
        helperUniversal,
      ]);
      const helperBytes = readFileSync(helperArm64);
      const helperDigest = createHash("sha256").update(helperBytes).digest("hex");

      vi.stubEnv("OPENSTEER_HOME_EXIT_BINARY_SOURCE", helperArm64);
      vi.stubEnv("OPENSTEER_HOME_EXIT_BINARY_SHA256", helperDigest);
      vi.stubEnv("OPENSTEER_DESKTOP_RELEASE", "1");
      vi.stubEnv(
        "OPENSTEER_RELEASE_SIGNING_IDENTITY",
        "Developer ID Application: Opensteer Test (AABBCC1234)",
      );
      vi.stubEnv("OPENSTEER_APPLE_TEAM_ID", "AABBCC1234");
      vi.stubEnv("OPENSTEER_DESKTOP_SIGNING_FILE", undefined);
      vi.stubEnv("CSC_KEYCHAIN", undefined);

      const codesignCalls: string[][] = [];
      const run = ((file: string, args: readonly string[], opts?: unknown) => {
        if (file === "/usr/bin/codesign") {
          codesignCalls.push([...args]);
          return Buffer.alloc(0);
        }
        return execFileSync(file, args, opts as never);
      }) as typeof execFileSync;

      homeExitRelease(contents, true, true, { architecture: "arm64", run });
      homeExitRelease(contents, false, true, { architecture: "arm64", run });

      // Only the helper binary, its LaunchDaemon plist, and the tiny ObjC SMAppService bridge.
      expect(walkFiles(contents)).toEqual([
        "Library/HelperTools/opensteer-home-exit",
        "Library/LaunchDaemons/com.opensteer.home-exit.plist",
        "Resources/home-exit/service.node",
      ]);

      const stagedHelper = readFileSync(join(contents, "Library/HelperTools/opensteer-home-exit"));
      expect(stagedHelper.equals(helperBytes)).toBe(true);

      const plistBytes = readFileSync(
        join(contents, "Library/LaunchDaemons/com.opensteer.home-exit.plist"),
      );
      const bridgeBytes = readFileSync(join(contents, "Resources/home-exit/service.node"));
      expect(plistBytes.length).toBeLessThan(2048);
      // Single-arch SMAppService bridge adds tiny fixed glue, never a second runtime or framework.
      expect(bridgeBytes.length).toBeLessThan(64 * 1024);
      expect(gzipSync(plistBytes).length + gzipSync(bridgeBytes).length).toBeLessThan(6 * 1024);

      const totalStagedBytes =
        statSync(join(contents, "Library/HelperTools/opensteer-home-exit")).size +
        plistBytes.length +
        bridgeBytes.length;
      expect(totalStagedBytes - helperBytes.length).toBeLessThan(64 * 1024);

      // Signed with hardened runtime + timestamp, and strictly verified with Team ID requirement.
      const signed = codesignCalls.filter((args) => args.includes("--sign"));
      const verified = codesignCalls.filter((args) => args.includes("--verify"));
      expect(signed).toHaveLength(2);
      expect(signed.map((args) => args[args.indexOf("--identifier") + 1])).toEqual([
        "com.opensteer.home-exit",
        "com.opensteer.home-exit.service",
      ]);
      for (const call of signed) {
        expect(call).toContain("--options");
        expect(call).toContain("runtime");
        expect(call).toContain("--timestamp");
      }
      // Verified both at stage (after-pack) and post-sign (after-sign).
      expect(verified).toHaveLength(4);
      for (const call of verified) {
        expect(call).toContain("--strict");
        expect(
          call.some((arg) => arg.includes('certificate leaf[subject.OU] = "AABBCC1234"')),
        ).toBe(true);
      }

      // Rejecting a universal fat helper in an arm64 build prevents silent 2x download growth.
      const fatBytes = readFileSync(helperUniversal);
      vi.stubEnv("OPENSTEER_HOME_EXIT_BINARY_SOURCE", helperUniversal);
      vi.stubEnv(
        "OPENSTEER_HOME_EXIT_BINARY_SHA256",
        createHash("sha256").update(fatBytes).digest("hex"),
      );
      const badContents = join(work, "Contents-bad");
      expect(() =>
        homeExitRelease(badContents, true, true, { architecture: "arm64", run }),
      ).toThrow(/architecture/i);
    } finally {
      vi.unstubAllEnvs();
      rmSync(work, { recursive: true, force: true });
    }
  },
);
