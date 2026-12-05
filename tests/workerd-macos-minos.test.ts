import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

/**
 * The desktop app currently declares macOS 13.0 in electron-builder.base.yml while the
 * pinned arm64 workerd binary declares LC_BUILD_VERSION minos 13.5. Upgrading workerd must
 * not silently raise its minimum macOS version or incidentally bump the app's minimum
 * without an explicit support policy decision.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const pinnedAppMinimumMacOS = "13.0";
const pinnedWorkerdArm64Minos = "13.5";

export function parseMachOBuildVersionMinos(otoolOutput: string): string | undefined {
  const match = /\bcmd\s+LC_BUILD_VERSION\b[\s\S]*?\bminos\s+(\d+(?:\.\d+)*)/u.exec(otoolOutput);
  return match?.[1];
}

function resolveWorkerdDarwinArm64Binary(): string | undefined {
  try {
    const hostRequire = createRequire(path.join(root, "apps/host/package.json"));
    const workerdRequire = createRequire(hostRequire.resolve("workerd/package.json"));
    return workerdRequire.resolve("@cloudflare/workerd-darwin-arm64/bin/workerd");
  } catch {
    return undefined;
  }
}

describe("desktop and workerd macOS minimum version", () => {
  it("keeps electron-builder mac.minimumSystemVersion pinned at 13.0", () => {
    const config = parseYaml(
      readFileSync(path.join(root, "apps/desktop/electron-builder.base.yml"), "utf8"),
    ) as { mac?: { minimumSystemVersion?: string } };
    expect(
      config.mac?.minimumSystemVersion,
      "Never incidentally raise apps/desktop/electron-builder.base.yml mac.minimumSystemVersion; support policy changes must be explicit",
    ).toBe(pinnedAppMinimumMacOS);
  });

  // Only an Apple-silicon Mac installs this binary and has otool: CI's native-mac lane
  // (darwinOnlyTests). There a missing binary fails; it never skips.
  it.runIf(process.platform === "darwin" && process.arch === "arm64")(
    "checks the pinned darwin-arm64 workerd Mach-O LC_BUILD_VERSION minos",
    () => {
      const binary = resolveWorkerdDarwinArm64Binary();
      expect(binary, "@cloudflare/workerd-darwin-arm64 is not installed").toBeDefined();
      const output = execFileSync("/usr/bin/otool", ["-l", binary!], { encoding: "utf8" });
      const minos = parseMachOBuildVersionMinos(output);
      expect(
        minos,
        `Inspect workerd load commands with \`otool -l ${binary}\` (LC_BUILD_VERSION/minos). ` +
          `Expected ${pinnedWorkerdArm64Minos}; if a workerd upgrade raised minos, decide the macOS support policy explicitly before updating this pin`,
      ).toBe(pinnedWorkerdArm64Minos);
    },
  );
});
