import { z } from "zod";

/**
 * The Home's own UI builds (`docs/plugins-and-custom-ui.md`, "Your own UI"):
 * what the owner read `ui.get` reports and what `/v1/ui/builds/:buildId/…`
 * serves. Fields a client does not read stay open so a Home that adds one is
 * still read.
 */
export const UiBuildIdSchema = z
  .string()
  .regex(/^uib_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
export type UiBuildId = z.infer<typeof UiBuildIdSchema>;

export const UiBuildSchema = z.object({
  buildId: UiBuildIdSchema,
  platform: z.enum(["web", "mobile"]),
  createdAt: z.string(),
  hostApiVersion: z.number().int(),
  /** The Home still accepts this build's `hostApiVersion`; only then is it served. */
  compatible: z.boolean(),
  fileCount: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative(),
  author: z.object({
    kind: z.enum(["person", "run", "connection", "automation"]),
    label: z.string().optional(),
  }),
  runtimeVersions: z
    .object({ ios: z.string().optional(), android: z.string().optional() })
    .optional(),
});
export type UiBuild = z.infer<typeof UiBuildSchema>;

export const UiPlatformStateSchema = z.object({
  active: UiBuildSchema.nullable(),
  builds: z.array(UiBuildSchema),
});
export type UiPlatformState = z.infer<typeof UiPlatformStateSchema>;

export const UiGetResultSchema = z.object({
  sourceRevision: z.string().nullable(),
  hostApiVersion: z.number().int(),
  platforms: z.object({ web: UiPlatformStateSchema, mobile: UiPlatformStateSchema }),
});
export type UiGetResult = z.infer<typeof UiGetResultSchema>;

/**
 * A file's path in a build: relative, `/`-separated, no `.` or `..` segment,
 * and only characters a URL path carries unencoded.
 */
export const UiBuildFilePathSchema = z
  .string()
  .min(1)
  .max(1_024)
  .regex(/^[A-Za-z0-9._~@+-]+(?:\/[A-Za-z0-9._~@+-]+)*$/u)
  .refine((value) => value.split("/").every((segment) => segment !== "." && segment !== ".."));

export const UiBuildFileSchema = z.object({
  path: UiBuildFilePathSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  sizeBytes: z.number().int().nonnegative(),
  contentType: z.string().min(1).max(255),
});
export type UiBuildFile = z.infer<typeof UiBuildFileSchema>;

export const UiBuildManifestSchema = z.object({
  buildId: UiBuildIdSchema,
  platform: z.enum(["web", "mobile"]),
  files: z
    .array(UiBuildFileSchema)
    .min(1)
    .max(20_000)
    .refine((files) => new Set(files.map(({ path }) => path)).size === files.length)
    .refine((files) => files.some(({ path }) => path === "index.html")),
});
export type UiBuildManifest = z.infer<typeof UiBuildManifestSchema>;
