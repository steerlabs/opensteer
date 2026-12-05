import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const exec = promisify(execFile);
const exclusions = {
  ".github/scripts/ci-access-trace.mjs": "Node preload for recording native CI file accesses",
  ".github/scripts/run-as-standard-user.ps1": "Windows CI task scheduler adapter",
  "scripts/bench-mobile-network-settings.ts": "Requires migration from createSettingsRead",
  "scripts/verify-home-deployment.mjs": "Requires migration off the retired browser frame protocol",
};

const javascript = /\.[cm]?[jt]sx?$/u;
function isEntry(file: string) {
  if (/(?:\/fixtures\/|\.(?:test|config|d)\.)/u.test(file)) return false;
  if (/\.(?:sh|py|ps1)$/u.test(file)) return true;
  if (!javascript.test(file)) return false;

  const source = readFileSync(join(root, file), "utf8");
  // Modules with exports are usually libraries. Also recognize executable modules and main guards.
  return (
    /^#!|^ *(?:await |void )?main\(/mu.test(source) ||
    !/^(?:export\b|module\.exports\b)/mu.test(source) ||
    /^if \([^\n]*(?:import\.meta\.(?:main|url)|process\.argv|require\.main)|^(?:const|let) [^\n]*process\.argv/mu.test(
      source,
    )
  );
}

const candidates = ["scripts", ".github/scripts", "deploy"].flatMap((directory) =>
  readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .filter((file) =>
      directory === "deploy"
        ? /^(?:install(?:-.+)?|package-installer)\.sh$/u.test(basename(file))
        : isEntry(file),
    ),
);
const entries = candidates.filter((file) => !Object.hasOwn(exclusions, file)).sort();

it("lists only current entry points as exclusions", () => {
  expect(entries.length).toBeGreaterThan(0);
  for (const [file, reason] of Object.entries(exclusions))
    expect(candidates, reason).toContain(file);
});

it.concurrent.each(entries)(
  "%s prints usage with --help",
  async (file) => {
    const extension = extname(file);
    let command = process.execPath;
    let flags: string[] = [];
    if (extension === ".sh") {
      command = readFileSync(join(root, file), "utf8").startsWith("#!/bin/sh\n")
        ? "/bin/sh"
        : "/bin/bash";
    } else if (extension === ".py") {
      command = "python3";
    } else if (/^\.[cm]?tsx?$/u.test(extension)) {
      flags = ["--import", "tsx"];
    }
    const { stdout } = await exec(command, [...flags, file, "--help"], {
      cwd: root,
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    expect(stdout).toMatch(/^usage\b/imu);
    // Scripts that import Vite or Playwright take seconds to load on a busy CI runner.
  },
  20_000,
);
