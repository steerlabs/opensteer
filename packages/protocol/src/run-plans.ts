import { RequestIdSchema, RequestKindSchema, RequestStatusSchema } from "@opensteer/core";

import { z } from "zod";

export const RequestCreationResultSchema = z.strictObject({
  kind: RequestKindSchema,
  replayed: z.boolean(),
  requestId: RequestIdSchema,
  status: RequestStatusSchema,
});
export type RequestCreationResult = z.infer<typeof RequestCreationResultSchema>;

export const RunAgentToolsPlanSchema = z.strictObject({
  tools: z
    .array(z.string().min(1).max(128))
    .max(256)
    .refine((tools) => new Set(tools).size === tools.length, "Tool names must be unique"),
  toolsRevision: z.string().min(1).max(256),
  instructions: z.string().max(128 * 1_024),
  skills: z.array(z.string().min(1).max(256)).max(256),
});
export type RunAgentToolsPlan = z.infer<typeof RunAgentToolsPlanSchema>;

export const PinnedPluginSchema = z.strictObject({
  pluginId: z.string().min(1).max(256),
  name: z.string().min(1).max(64),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});
/** The one package of a company's skills. A Run waits for it, and never starts without. */
export const companySkillsPackageId = "company-skills";
/** What their names start with. No plugin's own name has an underscore. */
export const companySkillsNamespace = "company_skills";
export const runPluginsPlanMaxVersions = 4_096;

export const RunPluginsPlanSchema = z.strictObject({
  // Send only to settings-plugin-policy-v1 Runners; required once overrides exist.
  skillPolicy: z
    .strictObject({
      revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      disabledFullNames: z.array(z.string().min(1).max(120)).max(64),
    })
    .optional(),
  versions: z.array(PinnedPluginSchema).max(runPluginsPlanMaxVersions),
});
export type RunPluginsPlan = z.infer<typeof RunPluginsPlanSchema>;
