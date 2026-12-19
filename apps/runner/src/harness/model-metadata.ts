import { z } from "zod";

// Presentation and version-advisory metadata only. Never carries launch
// options, executable overrides, or runtime capability declarations.
const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/u);

export const modelMetadataRowSchema = z.strictObject({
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
export type ModelMetadataRow = z.infer<typeof modelMetadataRowSchema>;

const rows = z
  .array(modelMetadataRowSchema)
  .min(1)
  .max(256)
  .refine(
    (models) => new Set(models.map((model) => model.id)).size === models.length,
    "Duplicate model ID",
  );

export const modelMetadataSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.iso.datetime(),
  providers: z.strictObject({
    codex: rows,
    claude: rows,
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
