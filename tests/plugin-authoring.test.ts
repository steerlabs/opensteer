import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import manifest from "../packages/plugin-framework/package.json" with { type: "json" };
import { stageAgentSkills } from "../apps/desktop/scripts/build-personal-runtime.js";
import { loadAgentSkillBundle } from "../apps/runner/src/skills/agent-skills.js";

// Each offline example runs in a fresh Node process.
vi.setConfig({ testTimeout: 30_000 });

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const bundle = await loadAgentSkillBundle(join(root, "apps/runner/agent-skills"));
const skill = bundle.paths["opensteer:plugins"];
const samples = join(skill, "samples");
const references = join(skill, "references");
const examples = (await readdir(samples, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const archive = `apps-${manifest.version}.tgz`;

test("every sandbox authoring code block quotes its tested sample exactly", async () => {
  const guides = (await readdir(references)).filter(
    (file) => file.startsWith("plugin-") || file === "writing-a-plugin.md",
  );
  const quoted = new Set<string>();
  for (const file of guides) {
    const guide = await readFile(join(references, file), "utf8");
    const blocks = [
      ...guide.matchAll(/^<!-- sample: ([\w./-]+) -->\n+^```\w+\n([\s\S]+?)^```$/gmu),
    ];
    expect(guide.match(/^(?:```|~~~)/gmu)?.length ?? 0, file).toBe(blocks.length * 2);
    for (const [, source, block] of blocks) {
      const example = source!.split("/")[0]!;
      expect(examples, file).toContain(example);
      const sample = await readFile(join(samples, source!), "utf8");
      expect("\n" + sample, file + " quotes " + source).toContain("\n" + block);
      quoted.add(example);
    }
  }
  expect([...quoted].sort()).toEqual(examples.toSorted());
  const instructions = await readFile(join(references, "plugin-testing.md"), "utf8");
  for (const command of [
    'cp -R "$SKILL/samples/." .',
    `tar -xzf "$SKILL/framework/${archive}"`,
    "node node_modules/typescript/lib/tsc.js --noEmit",
    "node --test contacts/check.ts",
  ])
    expect(instructions).toContain(command);
});

describe("the Runner's offline kit typechecks and runs the samples in a clean folder", () => {
  let temp: string;
  let cwd: string;
  beforeAll(async () => {
    // Build the actual release tree. The scratch project sees only the shipped files.
    temp = await mkdtemp(join(tmpdir(), "opensteer-author-"));
    await stageAgentSkills(temp);
    const release = await loadAgentSkillBundle(join(temp, "agent-skills"));
    const shipped = release.paths["opensteer:plugins"];
    cwd = join(temp, "project");
    await cp(join(shipped, "samples"), cwd, { recursive: true });
    await run("tar", ["-xzf", join(shipped, "framework", archive)], { cwd });
    // Compile the complete project once before running any example.
    await node("node_modules/typescript/lib/tsc.js", "--noEmit");
  }, 120_000);
  afterAll(async () => {
    if (temp) await rm(temp, { recursive: true, force: true });
  });
  const node = async (...args: string[]) => {
    const { stdout } = await run(process.execPath, args, {
      cwd,
      env: { ...process.env, NODE_PATH: "", npm_config_offline: "true" },
    });
    return stdout;
  };

  test("the sample manifests match the bundled dependencies", async () => {
    const pkg = async (file: string) =>
      JSON.parse(await readFile(join(cwd, file, "package.json"), "utf8"));
    for (const example of examples)
      expect((await pkg(example)).dependencies).toEqual({
        apps: manifest.version,
        effect: manifest.dependencies.effect,
      });
    expect(await pkg("node_modules/apps")).toMatchObject({
      name: "apps",
      version: manifest.version,
    });
    expect(await pkg("node_modules/effect")).toMatchObject({
      version: manifest.dependencies.effect,
    });
  });

  test.each(examples)("%s runs its apps/testing test", async (name) => {
    expect(await node("--test", name + "/check.ts")).toMatch(/pass 1\b/u);
  });
});
