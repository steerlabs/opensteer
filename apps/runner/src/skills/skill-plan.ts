import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { HarnessSkill, HarnessSkillPlan } from "@opensteer/harness";
interface SkillPlanLayers {
  readonly bundled: readonly HarnessSkill[];
  readonly integration: readonly HarnessSkill[];
  readonly home: readonly HarnessSkill[];
}
/** Bundled Opensteer skills stay authoritative; home skills override integration skills. */
export async function resolveSkillPlan(
  layers: SkillPlanLayers,
): Promise<HarnessSkillPlan | undefined> {
  const bundledNames = new Set(layers.bundled.map((skill) => skill.fullName));
  const selected = new Map<string, HarnessSkill>();
  const ordered = [...layers.bundled, ...layers.integration, ...layers.home];
  for (const skill of ordered) {
    const expected = skill.plugin === null ? skill.localName : `${skill.plugin}:${skill.localName}`;
    if (skill.localName.includes(":") || skill.fullName !== expected)
      throw new Error(`Invalid Agent Skill identity ${skill.fullName}`);
    if (selected.has(skill.fullName) && bundledNames.has(skill.fullName)) continue;
    selected.set(
      skill.fullName,
      Object.freeze({
        ...skill,
        path: await realpath(skill.path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return resolve(skill.path);
          throw error;
        }),
      }),
    );
  }
  const sources = new Set<string>();
  const skills = [...selected.values()].filter((skill) => {
    if (sources.has(skill.path)) return false;
    sources.add(skill.path);
    return true;
  });
  return skills.length ? Object.freeze({ skills: Object.freeze(skills) }) : undefined;
}
