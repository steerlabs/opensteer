import { z } from "zod";

// Names, version requirements and, for Claude, what each model lets a person
// choose. Never carries executable overrides or access policy. A key this
// version does not know is dropped, so a later file still reads here.
const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/u);

export const modelTraitsSchema = z.object({
  efforts: z
    .array(z.enum(["low", "medium", "high", "xhigh", "max"]))
    .max(8)
    .optional(),
  fast: z.literal(true).optional(),
  thinking: z.literal(true).optional(),
  context: z.enum(["200k", "1m"]).optional(),
});

export const modelMetadataRowSchema = z.object({
  id: slug,
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{C}]+$/u),
  shortName: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{C}]+$/u)
    .optional(),
  aliases: z.array(slug).max(24).optional(),
  releasedAt: z.iso.date().or(z.iso.datetime()).optional(),
  legacy: z.literal(true).optional(),
  minVersion: z
    .string()
    .regex(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/u)
    .optional(),
});
/**
 * Claude Code reports one model per family and runs the others by their ID, so
 * what each of those lets a person choose is stated here.
 */
const claudeRowSchema = modelMetadataRowSchema.extend({ traits: modelTraitsSchema });
export type ModelMetadataRow = z.infer<typeof modelMetadataRowSchema> &
  Partial<Pick<z.infer<typeof claudeRowSchema>, "traits">>;

const rowsOf = <Row extends typeof modelMetadataRowSchema>(row: Row) =>
  z
    .array(row)
    .min(1)
    .max(256)
    .refine(
      (models) => new Set(models.map((model) => model.id)).size === models.length,
      "Duplicate model ID",
    );
const rows = rowsOf(modelMetadataRowSchema);

export const modelMetadataSchema = z.object({
  version: z.literal(1),
  updatedAt: z.iso.datetime(),
  providers: z.object({
    codex: rows,
    claude: rowsOf(claudeRowSchema),
    antigravity: rows,
    grok: rows.optional(),
    muse: rows.optional(),
    kiro: rows.optional(),
    cursor: rows.optional(),
  }),
});
export type ModelMetadata = z.infer<typeof modelMetadataSchema>;
export type MetadataProvider = keyof ModelMetadata["providers"];
export const modelMetadataPath = "apps/runner/src/harness/provider-models.json";
