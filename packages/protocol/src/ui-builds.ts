import { ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";
import { PhoneLayoutEnvelopeSchema } from "./phone-layout.js";

export const uiSafeModeCookie = "opensteer-ui-safe-mode";
export function uiSafeModeCookieName(secure: boolean): string {
  return secure ? `__Host-${uiSafeModeCookie}` : uiSafeModeCookie;
}
export const uiBuildMaximumFiles = 8_192;
export const uiBuildMaximumBytes = 256 * 1_024 * 1_024;
/** The longest author label a build records: the task title or connection name, shortened. */
export const uiBuildAuthorLabelMax = 240;

/** `web` is a build of `apps/web`; `mobile` is a phone layout (`phone-layout.ts`). */
export const UiPlatformSchema = z.enum(["web", "mobile"]);
export type UiPlatform = z.infer<typeof UiPlatformSchema>;

export const UiBuildIdSchema = z
  .string()
  .regex(/^uib_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
export type UiBuildId = z.infer<typeof UiBuildIdSchema>;

const SourceRevisionSchema = z.string().regex(/^[0-9a-f]{40}$/u);

/**
 * What a web build was made from, which the repository's own build writes at the root of its output
 * (`scripts/interface-stamp.mjs`): the interface epoch and Host API version of its source tree,
 * and the upstream Opensteer revision that source is based on (null when the build could not
 * tell). The Home records it as it publishes the build.
 */
export const uiBuildStampPath = "opensteer-interface.json";
export const uiPreviewFile = "opensteer-preview.png";
export const uiPreviewMaxBytes = 2 * 1024 * 1024;
export const uiUpdateRequestMax = 1600;
/** The owner’s request is the first part of a platform update message, before the build details. */
export const uiUpdateCause = "interface-update";
export const uiUpdateDetails = "Opensteer build details";
export const defaultUiUpdateRequest =
  "Update my custom interface for this version of Opensteer. Keep my layout and show me a preview before switching.";
export const UiBuildStampSchema = z.object({
  customRevision: SourceRevisionSchema.optional(),
  interfaceEpoch: z.number().int().positive(),
  hostApiVersion: z.number().int().positive(),
  sourceRevision: SourceRevisionSchema.nullable(),
});
export type UiBuildStamp = z.infer<typeof UiBuildStampSchema>;

export const UiBuildReviewSchema = z.object({
  replaces: UiBuildIdSchema.nullable(),
  taskId: ThreadIdSchema.optional(),
  customRevision: SourceRevisionSchema.optional(),
  hasPreview: z.literal(true).optional(),
  sidebar: z.object({ plugin: z.string(), tool: z.string() }).optional(),
});
export type UiBuildReview = z.infer<typeof UiBuildReviewSchema>;

export const UiBuildSchema = z.object({
  review: UiBuildReviewSchema.optional(),
  draft: z.boolean().optional(),
  buildId: UiBuildIdSchema,
  platform: UiPlatformSchema,
  createdAt: z.iso.datetime(),
  /** The Host API version of the source it was made from; a layout's is the Home's that took it. */
  hostApiVersion: z.number().int().positive(),
  /**
   * The Home serves it. A web build: made from source of the Home's interface epoch, and its
   * `hostApiVersion` meets the Home's minimum. A layout: a version the Home reads.
   */
  compatible: z.boolean(),
  /**
   * A web build made from another upstream revision than this Home's, or one it could not tell:
   * `ui.update` rebuilds it. A layout depends on no revision and leaves it out.
   */
  behind: z.boolean().optional(),
  /** A layout's are its layout.json and its screens' files. */
  fileCount: z.number().int().min(0).max(uiBuildMaximumFiles),
  sizeBytes: z.number().int().nonnegative().max(uiBuildMaximumBytes),
  author: z.object({
    kind: z.enum(["person", "run", "connection", "automation"]),
    label: z.string().max(uiBuildAuthorLabelMax).optional(),
  }),
});
export type UiBuild = z.infer<typeof UiBuildSchema>;

export const UiPlatformStateSchema = z.object({
  /** Older Homes switch immediately and reject the new conditional command fields. */
  supportsReview: z.literal(true).optional(),
  active: UiBuildSchema.nullable(),
  builds: z.array(UiBuildSchema).max(11),
  /** The exact version the owner left when choosing Standard on desktop and web. */
  restoreBuildId: UiBuildIdSchema.optional(),
  /** Mobile only: the active layout, while the Home serves it. */
  layout: PhoneLayoutEnvelopeSchema.optional(),
  /**
   * Mobile only: the active layout brings its own web screens, opened as the plugin page
   * `phoneScreensAppId(active.buildId)` at a path (`plugins.page.view`).
   */
  screens: z.literal(true).optional(),
  /** Web only: the latest task started to update the active build, while it is still listed. */
  updateTaskId: ThreadIdSchema.optional(),
  updateRunning: z.boolean().optional(),
});
export type UiPlatformState = z.infer<typeof UiPlatformStateSchema>;

export const UiStateSchema = z.object({
  /** Only included on an explicit, owner-authenticated review of this immutable build. */
  preview: z.object({ buildId: UiBuildIdSchema, png: z.string().max(3 * 1024 * 1024) }).optional(),
  sourceRevision: SourceRevisionSchema.nullable(),
  hostApiVersion: z.number().int().positive(),
  platforms: z.object({ web: UiPlatformStateSchema, mobile: UiPlatformStateSchema }),
});
export type UiState = z.infer<typeof UiStateSchema>;

/** A draft belongs to a specific selection. A previously used build can be restored. */
export function reviewableBuild(build: UiBuild, state: UiPlatformState): boolean {
  return (
    build.compatible &&
    state.active?.buildId !== build.buildId &&
    (!build.draft || build.review?.replaces === (state.active?.buildId ?? null))
  );
}

/** Use the same check when requesting and opening review. The switch itself
 * still compares the selection under lock. A stale request never retargets. */
export function interfaceReviewChoice(
  state: Pick<UiState, "platforms">,
  goal: { platform: UiPlatform; buildId: string | null; expectedActiveBuildId: string | null },
) {
  const current = state.platforms[goal.platform];
  if (
    !current.supportsReview ||
    (current.active?.buildId ?? null) !== goal.expectedActiveBuildId ||
    goal.buildId === goal.expectedActiveBuildId
  )
    return null;
  const build =
    goal.buildId === null ? null : current.builds.find((item) => item.buildId === goal.buildId);
  if (build === undefined || (build && !reviewableBuild(build, current))) return null;
  return { platform: goal.platform, build, expected: goal.expectedActiveBuildId };
}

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
