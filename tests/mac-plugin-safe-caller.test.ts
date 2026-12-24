import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { requireSafeCaller } from "../scripts/mac-plugins/safe-caller.js";

const roots: string[] = [];
const identity = [
  "user.name=t",
  "user.email=t@t",
  "commit.gpgsign=false",
  "tag.gpgsign=false",
].flatMap((setting) => ["-c", setting]);
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

it("builds plugin apps only for an Opensteer that shipped and takes no source-build setting", () => {
  const repository = mkdtempSync(path.join(tmpdir(), "safe-caller-"));
  roots.push(repository);
  const git = (...arguments_: string[]) =>
    execFileSync("git", ["-C", repository, ...identity, ...arguments_]);
  const release = (config: string, ...tags: string[]) => {
    mkdirSync(path.join(repository, "apps/desktop/src"), { recursive: true });
    writeFileSync(path.join(repository, "apps/desktop/src/config.ts"), config);
    git("add", ".");
    git("commit", "-qm", config);
    for (const tag of tags) git("tag", tag);
  };
  git("init", "-q");
  release("OPENSTEER_DESKTOP_RUNNER_WORKER", "v0.2.55-insider");
  release("const sourceBuildOverrides = [];", "v0.2.60-insider");
  // Merged, and in no release yet.
  release("const sourceBuildOverrides = []; //", "desktop-v0.2.61", "v0.2.62-draft");

  expect(() => requireSafeCaller(repository, "0.2.60")).not.toThrow();
  expect(() => requireSafeCaller(repository, "0.2.55")).toThrow("takes source-build settings");
  for (const version of ["0.2.52", "0.2.61", "0.2.62", "0.3.0", "missing", "", "0.2.60^{}"])
    expect(() => requireSafeCaller(repository, version), version).toThrow("not a released");
});
