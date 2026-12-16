import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = import.meta.dirname;
const navigationSource = readFileSync(path.join(srcDir, "navigation.tsx"), "utf8");

function resolveSourceFile(specifier: string): string | null {
  const stem = path.resolve(srcDir, specifier.replace(/\.jsx?$/u, ""));
  for (const suffix of ["", ".native", ".ios", ".android"]) {
    for (const ext of [".tsx", ".ts"]) {
      const candidate = `${stem}${suffix}${ext}`;
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

describe("navigation lazy screen loaders", () => {
  it("resolves every lazy require target and its named export to a real source module", () => {
    const pattern =
      /require\(\s*"(\.[^"]+)"\s*\)\s+as\s+typeof\s+import\(\s*"(\.[^"]+)"\s*\)\s*\)\s*\.\s*([A-Za-z0-9_]+)/gu;
    const matches = [...navigationSource.matchAll(pattern)];
    expect(matches.length).toBeGreaterThanOrEqual(55);

    for (const [, requirePath, importPath, exportName] of matches) {
      expect(requirePath, `mismatched require/import for ${exportName}`).toBe(importPath);
      const resolved = resolveSourceFile(requirePath!);
      expect(resolved, `missing module ${requirePath} for ${exportName}`).not.toBeNull();
      const moduleSource = readFileSync(resolved!, "utf8");
      const exportPattern = new RegExp(
        `export\\s+(?:async\\s+)?(?:function|const|class)\\s+${exportName}\\b|export\\s*\\{[^}]*\\b${exportName}\\b`,
        "u",
      );
      expect(exportPattern.test(moduleSource), `missing export ${exportName} in ${resolved}`).toBe(
        true,
      );
    }
  });
});
