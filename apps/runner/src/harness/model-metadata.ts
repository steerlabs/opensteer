import { HarnessModelOptionSchema } from "@opensteer/protocol";
import { z } from "zod";

/**
 * The models each engine's maker offers, imported from T3 Code. For an account signed in to
 * Anthropic it is the model list; for every other engine it only describes what the engine lists.
 */
const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/u);
const label = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\p{C}]+$/u);
const version = z.string().regex(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/u);

/**
 * The options the Claude driver sends. A new one needs a new `version` of this file: a computer
 * that has not updated would show it and not send it.
 */
export const modelOptionIds = ["effort", "ultracode", "fast", "context", "thinking"] as const;

export const modelMetadataRowSchema = z.strictObject({
  id: slug,
  name: label(120),
  shortName: label(80).optional(),
  aliases: z.array(slug).max(24).optional(),
  releasedAt: z.iso.date().or(z.iso.datetime()).optional(),
  legacy: z.literal(true).optional(),
  /** The first engine version that runs it, and the first that no longer does. */
  minVersion: version.optional(),
  maxVersionExclusive: version.optional(),
  contextWindow: z.number().int().positive().max(10_000_000).optional(),
  options: z
    .array(
      HarnessModelOptionSchema.refine(
        ({ id }) => modelOptionIds.some((known) => known === id),
        "Unknown model option",
      ).refine(
        (option) =>
          option.type === "toggle"
            ? option.id === "thinking" || option.defaultValue !== true
            : option.defaultValue !== "max",
        "A list must not turn a costlier mode on by itself",
      ),
    )
    .max(modelOptionIds.length)
    .optional(),
});
export type ModelMetadataRow = z.infer<typeof modelMetadataRowSchema>;

const catalog = z
  .strictObject({
    /** The model a new task starts on. */
    defaultModel: slug.optional(),
    models: z.array(modelMetadataRowSchema).min(1).max(256),
  })
  .superRefine(({ defaultModel, models }, context) => {
    const ids = new Set(models.map(({ id }) => id));
    const names = models.flatMap(({ aliases = [] }) => aliases);
    if (ids.size !== models.length)
      context.addIssue({ code: "custom", message: "Duplicate model ID" });
    if (new Set(names).size !== names.length || names.some((name) => ids.has(name)))
      context.addIssue({ code: "custom", message: "An alias names more than one model" });
    if (defaultModel !== undefined && !ids.has(defaultModel))
      context.addIssue({ code: "custom", message: "The default model is not listed" });
  });

export const modelMetadataSchema = z.strictObject({
  version: z.literal(2),
  updatedAt: z.iso.datetime(),
  providers: z.strictObject({
    codex: catalog,
    claude: catalog,
    antigravity: catalog,
    grok: catalog.optional(),
    muse: catalog.optional(),
    kiro: catalog.optional(),
    cursor: catalog.optional(),
  }),
});
export type ModelMetadata = z.infer<typeof modelMetadataSchema>;
export type MetadataProvider = keyof ModelMetadata["providers"];
export const modelMetadataPath = "apps/runner/src/harness/provider-models.json";
/** The branch the refresh workflow pushes the file to, on its own, under this name. */
export const modelDataBranch = "model-data";
export const modelDataFile = "provider-models.json";
