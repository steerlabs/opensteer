import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveSkillPlan } from "./skill-plan.js";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
it("loads bundled, plugin and Agent home skills, each canonical source once", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "skill-plan-")));
  roots.push(root);
  const paths = ["bundled", "plugin", "home", "alias"].map((p) => join(root, p));
  await Promise.all(paths.slice(0, 3).map((p) => mkdir(p)));
  await symlink(paths[0]!, paths[3]!);
  const skill = (path: string, fullName: string, plugin: string | null = null) => ({
    path,
    fullName,
    plugin,
    localName: fullName.split(":").at(-1)!,
  });
  const plan = await resolveSkillPlan({
    bundled: [skill(paths[0]!, "opensteer:memory", "opensteer")],
    integration: [skill(paths[1]!, "plugin:research", "plugin")],
    home: [skill(paths[2]!, "research"), skill(paths[3]!, "memory-copy")],
  });
  expect(plan?.skills.map((s) => s.path)).toEqual([paths[0], paths[1], paths[2]]);
  expect(plan?.skills.map((s) => s.fullName)).toEqual([
    "opensteer:memory",
    "plugin:research",
    "research",
  ]);
});

it("never lets integration or Agent home skills override a bundled opensteer:* skill", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "skill-plan-bundled-")));
  roots.push(root);
  const paths = ["bundled", "plugin-shadow", "home-override"].map((p) => join(root, p));
  await Promise.all(paths.map((p) => mkdir(p)));
  const skill = (path: string, fullName: string, plugin: string | null = null) => ({
    path,
    fullName,
    plugin,
    localName: fullName.split(":").at(-1)!,
  });
  const plan = await resolveSkillPlan({
    bundled: [skill(paths[0]!, "opensteer:memory", "opensteer")],
    integration: [
      skill(paths[1]!, "opensteer:memory", "opensteer"),
      skill(paths[1]!, "acme:triage", "acme"),
    ],
    home: [skill(paths[2]!, "acme:triage", "acme")],
  });
  expect(plan?.skills).toEqual([
    expect.objectContaining({ fullName: "opensteer:memory", path: paths[0] }),
    expect.objectContaining({ fullName: "acme:triage", path: paths[2] }),
  ]);
});
