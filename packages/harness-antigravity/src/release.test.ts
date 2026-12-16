import { describe, expect, it } from "vitest";
import {
  antigravityManifestUrl,
  antigravityTarget,
  antigravityUnavailableReason,
  compareAntigravityVersions,
  parseAntigravityRelease,
  type AntigravityTarget,
} from "./release.js";

const base =
  "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.31-6688508300099584";
const sha512 = "Ab".repeat(64);

describe("Antigravity release channel", () => {
  it.each([
    ["darwin", "arm64", false, "darwin_arm64", "darwin-arm/cli_mac_arm64.tar.gz"],
    ["darwin", "x64", false, "darwin_amd64", "darwin-x64/cli_mac_x64.tar.gz"],
    ["linux", "x64", false, "linux_amd64", "linux-x64/cli_linux_x64.tar.gz"],
    ["linux", "arm64", false, "linux_arm64", "linux-arm/cli_linux_arm64.tar.gz"],
    ["linux", "x64", true, "linux_amd64_musl", "linux-x64-musl/cli_linux_x64_musl.tar.gz"],
    ["linux", "arm64", true, "linux_arm64_musl", "linux-arm-musl/cli_linux_arm64_musl.tar.gz"],
    ["win32", "x64", false, "windows_amd64", "windows-x64/cli_windows_x64.exe"],
    ["win32", "arm64", false, "windows_arm64", "windows-arm/cli_windows_arm64.exe"],
  ] as const)(
    "reads Google's %s-%s (musl %s) manifest and accepts only its own file",
    (platform, architecture, musl, target, file) => {
      expect(antigravityTarget(platform, architecture, musl)).toBe(target);
      expect(antigravityUnavailableReason(platform, architecture)).toBeUndefined();
      expect(antigravityManifestUrl(target)).toBe(
        `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${target}.json`,
      );
      const windows = platform === "win32";
      expect(
        parseAntigravityRelease({ sha512, url: `${base}/${file}`, version: "1.5.31" }, target),
      ).toEqual({
        executableName: windows ? "agy.exe" : "antigravity",
        format: windows ? "executable" : "tar.gz",
        sha512: sha512.toLowerCase(),
        target,
        url: `${base}/${file}`,
        version: "1.5.31",
      });
      for (const other of [
        "darwin_arm64",
        "linux_amd64",
        "linux_amd64_musl",
        "windows_amd64",
        "windows_arm64",
      ] satisfies AntigravityTarget[]) {
        if (other === target) continue;
        expect(
          parseAntigravityRelease({ sha512, url: `${base}/${file}`, version: "1.5.31" }, other),
        ).toBeUndefined();
      }
    },
  );

  it("names the platforms Google publishes nothing for", () => {
    expect(antigravityTarget("freebsd", "x64")).toBeUndefined();
    expect(antigravityTarget("win32", "ia32")).toBeUndefined();
    expect(antigravityUnavailableReason("freebsd", "x64")).toBe(
      "Google publishes no Antigravity release for freebsd-x64, so Antigravity is not available on this computer",
    );
  });

  const valid = {
    sha512,
    url: `${base}/darwin-arm/cli_mac_arm64.tar.gz`,
    version: "1.5.31",
  };
  it.each([
    ["a short digest", { sha512: "a".repeat(127) }],
    ["a non-numeric version", { version: "1.5.31-beta" }],
    [
      "a release older than Opensteer's minimum",
      {
        url: valid.url.replace("1.5.31-", "1.5.15-"),
        version: "1.5.15",
      },
    ],
    ["a URL for another version", { version: "1.5.32" }],
    [
      "another host",
      { url: valid.url.replace("storage.googleapis.com", "storage.googleapis.com.evil.test") },
    ],
    ["plain HTTP", { url: valid.url.replace("https:", "http:") }],
    ["credentials", { url: valid.url.replace("https://", "https://user:pass@") }],
    ["a query string", { url: `${valid.url}?alt=media` }],
    ["a fragment", { url: `${valid.url}#x` }],
    ["another bucket", { url: valid.url.replace("antigravity-public", "antigravity-private") }],
    ["path traversal", { url: valid.url.replace("darwin-arm/", "darwin-arm/../darwin-arm/") }],
    ["an encoded path", { url: valid.url.replace("darwin-arm", "darwin%2Darm") }],
    ["a non-numeric build", { url: valid.url.replace("6688508300099584", "latest") }],
    ["a malformed URL", { url: "not a url" }],
  ])("refuses a manifest with %s", (_label, change) => {
    expect(parseAntigravityRelease({ ...valid, ...change }, "darwin_arm64")).toBeUndefined();
  });

  it("compares dotted release versions numerically", () => {
    expect(compareAntigravityVersions("1.5.31", "1.5.16")).toBe(1);
    expect(compareAntigravityVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareAntigravityVersions("1.5.16", "1.5.16")).toBe(0);
    expect(compareAntigravityVersions("1.4.99", "1.5.0")).toBe(-1);
  });
});
