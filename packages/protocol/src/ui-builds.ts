import { ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";

export const uiSafeModeCookie = "opensteer-ui-safe-mode";
export const uiBuildMaximumFiles = 8_192;
export const uiBuildMaximumBytes = 256 * 1_024 * 1_024;
/** The longest author label a build records: the task title or connection name, shortened. */
export const uiBuildAuthorLabelMax = 240;

export const UiPlatformSchema = z.enum(["web", "mobile"]);
export type UiPlatform = z.infer<typeof UiPlatformSchema>;

export const UiBuildIdSchema = z
  .string()
  .regex(/^uib_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
export type UiBuildId = z.infer<typeof UiBuildIdSchema>;

export const UiRuntimeVersionsSchema = z
  .strictObject({
    ios: z.string().min(1).max(128).optional(),
    android: z.string().min(1).max(128).optional(),
  })
  .refine(({ ios, android }) => ios !== undefined || android !== undefined, {
    message: "Name at least one mobile runtime version",
  });

const SourceRevisionSchema = z.string().regex(/^[0-9a-f]{40}$/u);

/**
 * What a build was made from, which the repository's own build writes at the root of its output
 * (`scripts/interface-stamp.mjs`): the interface epoch and Host API version of its source tree,
 * and the upstream Opensteer revision that source is based on (null when the build could not
 * tell). The Home records it as it publishes the build.
 */
export const uiBuildStampPath = "opensteer-interface.json";
export const UiBuildStampSchema = z.object({
  interfaceEpoch: z.number().int().positive(),
  hostApiVersion: z.number().int().positive(),
  sourceRevision: SourceRevisionSchema.nullable(),
});
export type UiBuildStamp = z.infer<typeof UiBuildStampSchema>;

export const UiBuildSchema = z.object({
  buildId: UiBuildIdSchema,
  platform: UiPlatformSchema,
  createdAt: z.iso.datetime(),
  /** The Host API version of the source it was made from. */
  hostApiVersion: z.number().int().positive(),
  /**
   * The Home serves it: made from source of the Home's interface epoch, and its `hostApiVersion`
   * meets the Home's minimum.
   */
  compatible: z.boolean(),
  /**
   * Made from another upstream revision than this Home's, or one it could not tell: `ui.update`
   * rebuilds it. A Home from before interface updates leaves it out.
   */
  behind: z.boolean().optional(),
  fileCount: z.number().int().min(1).max(uiBuildMaximumFiles),
  sizeBytes: z.number().int().nonnegative().max(uiBuildMaximumBytes),
  author: z.object({
    kind: z.enum(["person", "run", "connection", "automation"]),
    label: z.string().max(uiBuildAuthorLabelMax).optional(),
  }),
  runtimeVersions: UiRuntimeVersionsSchema.strip().optional(),
});
export type UiBuild = z.infer<typeof UiBuildSchema>;

const UiPhoneRuntimeSchema = z.object({
  runtimeVersion: z.string().min(1).max(128),
  seenAt: z.iso.datetime(),
});

/** The most distinct runtimes the Home remembers per platform. */
export const uiPhoneRuntimesPerPlatform = 8;

const UiPhoneRuntimesSchema = z.array(UiPhoneRuntimeSchema).min(1).max(uiPhoneRuntimesPerPlatform);

/**
 * The distinct runtime versions the owner's phones reported running, per platform, most recently
 * seen first: what a mobile build must be made for to reach them. A build names one runtime per
 * platform, so a phone on any other runtime keeps the standard interface.
 */
export const UiPhoneRuntimeVersionsSchema = z.object({
  ios: UiPhoneRuntimesSchema.optional(),
  android: UiPhoneRuntimesSchema.optional(),
});
export type UiPhoneRuntimeVersions = z.infer<typeof UiPhoneRuntimeVersionsSchema>;

export const UiPlatformStateSchema = z.object({
  active: UiBuildSchema.nullable(),
  builds: z.array(UiBuildSchema).max(11),
  /** Mobile only, once a phone has checked in. */
  phoneRuntimeVersions: UiPhoneRuntimeVersionsSchema.optional(),
  /** The latest task started to update the active build, while that task is still listed. */
  updateTaskId: ThreadIdSchema.optional(),
});
export type UiPlatformState = z.infer<typeof UiPlatformStateSchema>;

export const UiStateSchema = z.object({
  sourceRevision: SourceRevisionSchema.nullable(),
  hostApiVersion: z.number().int().positive(),
  platforms: z.object({ web: UiPlatformStateSchema, mobile: UiPlatformStateSchema }),
});
export type UiState = z.infer<typeof UiStateSchema>;

export const UiBuildFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (value) =>
        !value.includes("\\") &&
        !value.includes("\0") &&
        value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    ),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sizeBytes: z.number().int().nonnegative().max(uiBuildMaximumBytes),
  contentType: z.string().min(1),
});
export type UiBuildFile = z.infer<typeof UiBuildFileSchema>;

export const UiBuildManifestSchema = z.object({
  buildId: UiBuildIdSchema,
  platform: UiPlatformSchema,
  files: z.array(UiBuildFileSchema).max(uiBuildMaximumFiles),
});
export type UiBuildManifest = z.infer<typeof UiBuildManifestSchema>;
