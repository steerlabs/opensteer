import type { RunToolCapabilities } from "./registry.js";
import { z } from "zod";

export const OpensteerAgentSkillNameSchema = z.enum([
  "opensteer:plugins",
  "opensteer:computer-use",
  "opensteer:tasks",
  "opensteer:interface",
  "opensteer:automations",
  "opensteer:browser",
  "opensteer:computers",
  "opensteer:devices",
  "opensteer:skills",
  "opensteer:memory",
  "opensteer:home-setup",
]);
export type OpensteerAgentSkillName = z.infer<typeof OpensteerAgentSkillNameSchema>;

/** The skills bundled with every Runner. */
export const opensteerAgentSkillNames: readonly OpensteerAgentSkillName[] = Object.freeze([
  ...OpensteerAgentSkillNameSchema.options,
]);

export function isOpensteerPersonalContextSkill(name: string): boolean {
  return name === "opensteer:memory" || name === "opensteer:home-setup";
}

/** Offer skills with the context and driver capabilities they need. */
export function opensteerAgentSkillsFor(options: {
  readonly personalContext?: boolean;
  readonly capabilities: RunToolCapabilities;
}): readonly OpensteerAgentSkillName[] {
  return opensteerAgentSkillNames.filter((name) => {
    if (isOpensteerPersonalContextSkill(name)) return options.personalContext !== false;
    if (name === "opensteer:browser") return options.capabilities.pages;
    if (name === "opensteer:computer-use") return options.capabilities.computerUse;
    return true;
  });
}
