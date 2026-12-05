import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A Go module compiled into a shipped binary is redistributed with it, and its
// licence asks to be named, so a new `require` in a shipped Go program has to
// arrive with its notice.
const goModules = [
  "apps/runner/native-fs-helper/go.mod",
  "apps/desktop/process-supervisor/go.mod",
  "apps/desktop/iphone-bridge/go.mod",
] as const;

const goIosRoot = fileURLToPath(
  new URL("../apps/desktop/iphone-bridge/third_party/go-ios", import.meta.url),
);

const forbiddenGoIosLicensePattern =
  /\b(?:GNU\s+(?:General|Lesser|Affero)\s+Public\s+License|SPDX-License-Identifier:\s*[^\n]*GPL|A?L?GPL(?:v[23]|\s*-\s*[23])|doronz88\/pymobiledevice3)\b/iu;

function walkFiles(directory: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else if (entry.isFile()) results.push(full);
  }
  return results;
}

function directRequires(modulePath: string): readonly string[] {
  const source = readFileSync(new URL(`../${modulePath}`, import.meta.url), "utf8");
  return [...source.matchAll(/^(?:require\s+|\t)([^\s()]+)\s+v[^\s]+(?!.*\/\/ indirect)$/gm)].map(
    ([, module]) => module ?? "",
  );
}

describe("third-party notices", () => {
  const notices = readFileSync(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");

  it.each(goModules)("names every direct requirement of %s", (modulePath) => {
    const requires = directRequires(modulePath);
    expect(requires.length).toBeGreaterThan(0);
    for (const module of requires) expect(notices, module).toContain(module);
  });

  it("retains upstream licenses and PROVENANCE.md beside the patched go-ios copy", () => {
    for (const required of ["LICENSE", "LICENSE.idevice", "PROVENANCE.md"]) {
      expect(
        existsSync(path.join(goIosRoot, required)),
        `apps/desktop/iphone-bridge/third_party/go-ios/${required} must remain beside the patched go-ios subset`,
      ).toBe(true);
    }
  });

  it("carries no GPL or pymobiledevice3 source or tests inside third_party/go-ios", () => {
    const offenders: string[] = [];
    for (const file of walkFiles(goIosRoot)) {
      const rel = path.relative(goIosRoot, file);
      if (rel === "PROVENANCE.md") continue;
      const lines = readFileSync(file, "utf8").split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        if (forbiddenGoIosLicensePattern.test(lines[index]!)) {
          offenders.push(`${rel}:${index + 1}: ${lines[index]!.trim().slice(0, 120)}`);
        }
      }
    }
    expect(
      offenders,
      "Never copy pymobiledevice3 or any GPL/LGPL/AGPL source or tests into third_party/go-ios",
    ).toStrictEqual([]);
  });
});
