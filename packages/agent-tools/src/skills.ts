import type { AgentToolName } from "./tools/index.js";
import type { RunToolCapabilities } from "./registry.js";
import { z } from "zod";

export const OpensteerAgentSkillNameSchema = z.enum([
  "opensteer:plugins",
  "opensteer:computer-use",
  "opensteer:interface",
  "opensteer:automations",
  "opensteer:browser",
  "opensteer:code",
  "opensteer:computers",
  "opensteer:devices",
  "opensteer:skills",
  "opensteer:memory",
  "opensteer:home-setup",
  "opensteer:manager",
]);
export type OpensteerAgentSkillName = z.infer<typeof OpensteerAgentSkillNameSchema>;

/** The skills bundled with every Runner. */
export const opensteerAgentSkillNames: readonly OpensteerAgentSkillName[] = Object.freeze([
  ...OpensteerAgentSkillNameSchema.options,
]);

type SkillNeeds = {
  readonly anyOf?: readonly AgentToolName[];
  readonly capability?: "pages" | "ui" | "personalContext";
};

const skillNeeds: Record<OpensteerAgentSkillName, SkillNeeds> = {
  "opensteer:plugins": { anyOf: ["plugin_search", "plugin_call", "opensteer_plugin_publish"] },
  "opensteer:computer-use": { anyOf: ["computer_use"] },
  "opensteer:interface": { anyOf: ["opensteer_command"], capability: "ui" },
  "opensteer:automations": { anyOf: ["opensteer_automation_create"] },
  "opensteer:browser": { capability: "pages" },
  "opensteer:code": { anyOf: ["opensteer_task_list"] },
  "opensteer:computers": { anyOf: ["computer_list", "computer_use"] },
  // Network devices are controlled through plugins the agent publishes as local servers.
  "opensteer:devices": { anyOf: ["opensteer_plugin_publish"] },
  "opensteer:skills": {},
  "opensteer:memory": { capability: "personalContext" },
  "opensteer:home-setup": { capability: "personalContext" },
  "opensteer:manager": { capability: "personalContext" },
};

export function isOpensteerPersonalContextSkill(name: string): boolean {
  const skill = OpensteerAgentSkillNameSchema.safeParse(name);
  return skill.success && skillNeeds[skill.data].capability === "personalContext";
}

/** Skills consume the Run's actual offer. They never interpret a grant. */
export function opensteerAgentSkillsFor(options: {
  readonly personalContext?: boolean;
  readonly capabilities: RunToolCapabilities;
  readonly tools: readonly string[];
  readonly ui: boolean;
}): readonly OpensteerAgentSkillName[] {
  const available = {
    personalContext: options.personalContext !== false,
    pages: options.capabilities.pages,
    ui: options.ui && options.tools.includes("opensteer_state"),
  };
  return opensteerAgentSkillNames.filter((name) => {
    const { anyOf, capability } = skillNeeds[name];
    return (
      (!capability || available[capability]) &&
      (!anyOf || anyOf.some((tool) => options.tools.includes(tool)))
    );
  });
}
