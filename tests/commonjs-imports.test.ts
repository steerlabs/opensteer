import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
/** `import { a, type b } from "./c.cjs"`, and nothing that is only types. */
const named = /^import\s*\{([^}]*)\}\s*from\s*"(\.[^"]*\.cjs)";/gmu;

/**
 * Node tells an ES module what a CommonJS one exports by reading its source, so an export it cannot
 * read is there in Vitest, and for `require`, and missing only as a script starts: the release's
 * own scripts first ran on the day of a release. Each is imported here as `tsx` runs those.
 */
it("exports every name a script imports from a CommonJS file, as Node reads it", () => {
  const files = execFileSync("git", ["-C", root, "ls-files", "*.ts", "*.mts", "*.mjs"], {
    encoding: "utf8",
    maxBuffer: 64 * 1_024 * 1_024,
  }).split("\n");
  const importing = files
    .filter((file) => file && !/\.(?:test|d)\.m?ts$/u.test(file))
    .flatMap((file) =>
      [...readFileSync(path.join(root, file), "utf8").matchAll(named)].map((match) => ({
        file,
        from: pathToFileURL(path.resolve(root, path.dirname(file), match[2]!)).href,
        names: match[1]!
          .split(",")
          .map((name) => name.trim().split(/\s+as\s+/u)[0]!)
          .filter((name) => name && !name.startsWith("type ")),
      })),
    );
  expect(importing.map(({ file }) => file)).toContain(
    "apps/desktop/scripts/prepare-release-resources.ts",
  );
  const script = importing
    .map(
      ({ from, names }, index) =>
        `import { ${names.map((name, at) => `${name} as _${index}_${at}`).join(", ")} } from ${JSON.stringify(from)};`,
    )
    .join("\n");
  // One that is not there is named: `does not provide an export named '…'`.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: root,
    stdio: "pipe",
  });
});
