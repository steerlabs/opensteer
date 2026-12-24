import { z } from "zod";

const skillName = z.string().min(1).max(120);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** A skill in the agent home folder. Every other skill comes with a plugin and follows its rule. */
export const SkillViewSchema = z.object({
  name: skillName,
  description: z.string().max(320).nullable(),
  /** Whether the person's agents get it. */
  enabled: z.boolean(),
  /** What `skill.enabled.set` checks its change against. */
  revision,
});
export type SkillView = z.infer<typeof SkillViewSchema>;
export const SkillsViewSchema = z.object({ skills: z.array(SkillViewSchema).max(2_000) });

export const SkillEnabledSetCommandSchema = z.strictObject({
  type: z.literal("skill.enabled.set"),
  idempotencyKey: z.string().trim().min(1).max(255),
  name: skillName,
  expectedRevision: revision,
  enabled: z.boolean(),
});
export type SkillEnabledSetCommand = z.infer<typeof SkillEnabledSetCommandSchema>;
export const SkillEnabledSetResultSchema = z.object({
  type: z.literal("skill.enabled.set"),
  enabled: z.boolean(),
  revision,
});
