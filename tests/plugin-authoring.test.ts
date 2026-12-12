import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import manifest from "../packages/plugin-framework/package.json" with { type: "json" };
import { loadAgentSkillBundle } from "../apps/runner/src/skills/agent-skills.js";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const bundle = await loadAgentSkillBundle(join(root, "apps/runner/agent-skills"));
const skill = bundle.paths["opensteer:plugins"];
const samples = join(skill, "samples");
const archive = `apps-${manifest.version}.tgz`;

test("the Runner's kit typechecks and runs the authoring examples in a clean folder offline", async (context) => {
  const cwd = await mkdtemp(join(tmpdir(), "opensteer-author-"));
  context.onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  // Unit lanes can run without a preceding Runner build.
  await run(process.execPath, ["packages/plugin-framework/scripts/authoring.mjs"], { cwd: root });
  await cp(samples, cwd, { recursive: true });
  await run("tar", ["-xzf", join(skill, "framework", archive)], { cwd });
  const pkg = async (file: string) =>
    JSON.parse(await readFile(join(cwd, file, "package.json"), "utf8"));
  expect((await pkg("contacts")).dependencies).toEqual({
    apps: manifest.version,
    effect: manifest.dependencies.effect,
  });
  expect(await pkg("node_modules/apps")).toMatchObject({ name: "apps", version: manifest.version });
  expect(await pkg("node_modules/effect")).toMatchObject({ version: manifest.dependencies.effect });
  const node = async (...args: string[]) => {
    const { stdout } = await run(process.execPath, args, {
      cwd,
      env: { ...process.env, NODE_PATH: "", npm_config_offline: "true" },
    });
    return stdout;
  };
  await node("node_modules/typescript/lib/tsc.js", "--noEmit");
  expect(await node("--test", "contacts/check.ts")).toContain("a caller lists contacts");
}, 120_000);
