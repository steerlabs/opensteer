import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const runnerRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const distDirectory = join(runnerRoot, "dist");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("built Runner bundle", () => {
  it("carries the opensteer CLI and loads where no checkout is beside it", () => {
    if (!existsSync(join(distDirectory, "main.js"))) {
      execFileSync("pnpm", ["build"], { cwd: runnerRoot, stdio: "inherit" });
    }
    expect(readFileSync(join(distDirectory, "main.js"), "utf8")).not.toContain(
      "__OPENSTEER_CLI_SOURCE__",
    );

    // A copy outside the repository: a bundle that fell back to reading the
    // checkout's CLI would fail as it loads.
    const root = mkdtempSync(join(tmpdir(), "opensteer-built-runner-"));
    roots.push(root);
    const app = join(root, "runner");
    cpSync(distDirectory, join(app, "dist"), { recursive: true });
    symlinkSync(join(runnerRoot, "node_modules"), join(app, "node_modules"), "junction");
    expect(existsSync(join(root, "cli", "opensteer-cli.mjs"))).toBe(false);

    // Native Node ESM, as production loads it, not Vite's transform of a multi-megabyte bundle.
    const output = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(join(app, "dist", "main.js")).href)}); console.log("loaded");`,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(output.trim()).toBe("loaded");
  });
});
