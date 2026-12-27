import { z } from "zod";

import {
  AgentConnectionIdSchema,
  BrowserHistoryItemSchema,
  BrowserHistoryItemViewSchema,
  BrowserNavigationErrorKindSchema,
  BrowserNavigationErrorSchema,
  BrowserNavigationErrorViewSchema,
  BrowserSecurityStateSchema,
  BrowserSurfaceIdSchema,
  BrowserTabHistorySchema,
  BrowserTabHistoryViewSchema,
  BrowserTabResidencySchema,
  RunnerIdSchema,
  ThreadIdSchema,
  browserHistoryMenuMaxEntries,
  classifyNavigationError,
  createLocalTabId,
  deriveBrowserSecurityState,
  type BrowserHistoryItem,
  type BrowserNavigationError,
  type BrowserNavigationErrorKind,
  type BrowserSecurityState,
  type BrowserTabHistory,
  type BrowserTabResidency,
  type ClassifyNavigationErrorInput,
} from "@opensteer/core";

import { keyedStreamSchema } from "./keyed-stream.js";
export {
  BrowserHistoryItemSchema,
  BrowserHistoryItemViewSchema,
  BrowserNavigationErrorKindSchema,
  BrowserNavigationErrorSchema,
  BrowserNavigationErrorViewSchema,
  BrowserSecurityStateSchema,
  BrowserTabHistorySchema,
  BrowserTabHistoryViewSchema,
  BrowserTabResidencySchema,
  browserHistoryMenuMaxEntries,
  classifyNavigationError,
  createLocalTabId,
  deriveBrowserSecurityState,
  type BrowserHistoryItem,
  type BrowserNavigationError,
  type BrowserNavigationErrorKind,
  type BrowserSecurityState,
  type BrowserTabHistory,
  type BrowserTabResidency,
  type ClassifyNavigationErrorInput,
};
export const browserPersonalTabUrlMaxLength = 16_384;

export const browserFaviconMaxBytes = 16 * 1_024;

export const BrowserFaviconSchema = z
  .string()
  .max(64 + Math.ceil(browserFaviconMaxBytes / 3) * 4)
  .regex(/^data:image\/(?:png|x-icon|gif|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/);

/** Cloud frames carry a string, including the empty string for no picture.
 * Accept only the same bounded raster formats as the local browser. */
export function hostedFavicon(value: string | undefined): string | null {
  if (!value || !BrowserFaviconSchema.safeParse(value).success) return null;
  const [header, body] = value.split(",");
  if (
    !body ||
    body.length % 4 ||
    (body.length * 3) / 4 - (body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0) >
      browserFaviconMaxBytes
  )
    return null;
  // Signatures, not the declared media type, decide what may be drawn.
  const bytes = atob(body.slice(0, 16));
  if (bytes.length < 8) return null;
  switch (header) {
    case "data:image/png;base64":
      return bytes.startsWith("\x89PNG\r\n\x1a\n") ? value : null;
    case "data:image/gif;base64":
      return /^GIF8[79]a/.test(bytes) ? value : null;
    case "data:image/jpeg;base64":
      return bytes.startsWith("\xff\xd8\xff") ? value : null;
    case "data:image/webp;base64":
      return bytes.startsWith("RIFF") && bytes.endsWith("WEBP") ? value : null;
    case "data:image/x-icon;base64":
      return bytes.startsWith("\0\0\x01\0") && bytes.slice(4, 6) !== "\0\0" ? value : null;
    default:
      return null;
  }
}

export const BrowserPlacementSelectorSchema = z.strictObject({
  kind: z.literal("runner"),
  runnerId: RunnerIdSchema,
});

export const BrowserPlacementSelectorViewSchema = z.object(BrowserPlacementSelectorSchema.shape);

export const HostedBrowserSessionStateSchema = z.enum([
  "starting",
  "ready",
  "closing",
  "closed",
  "failed",
]);

export const browserSessionMaxAttachedRuns = 128;

export const browserSessionMaxThreads = 16;

export const BrowserPagePresenceSchema = z.object({
  title: z.string().max(256),
  url: z.string().max(2048),
});

export const BrowserTabIconRefSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
/**
 * The icon a tab last showed, whatever its ref: how a tab that has closed, and has no row to name
 * one, is still drawn. The answer names the site it is of, since a tab moves from site to site.
 */
export const lastTabIcon = "last";

export const BrowserSessionOpenerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("you") }),
  z.object({ kind: z.literal("task"), threadId: ThreadIdSchema }),
  z.object({ kind: z.literal("agent"), connectionId: AgentConnectionIdSchema }),
  z.object({ kind: z.literal("opensteer") }),
  z.object({ kind: z.literal("automation") }),
  z.object({ kind: z.literal("unknown") }),
]);

export const BrowserIconKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const browserTabNavigationFields = {
  pendingUrl: z.string().max(browserPersonalTabUrlMaxLength).nullable().optional(),
  progress: z.number().min(0).max(1).nullable().optional(),
  navigationError: BrowserNavigationErrorSchema.nullable().optional(),
  residency: BrowserTabResidencySchema.optional(),
  security: BrowserSecurityStateSchema.optional(),
  history: BrowserTabHistorySchema.optional(),
} as const;

function checkNavigationErrorConsistency(
  value: {
    readonly navigationFailed: boolean;
    readonly navigationError?: BrowserNavigationError | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (value.navigationError != null && !value.navigationFailed) {
    ctx.addIssue({
      code: "custom",
      path: ["navigationFailed"],
      message: "navigationFailed must be true when navigationError is present.",
    });
  }
}

const BrowserTabRecordBaseSchema = z.strictObject({
  id: BrowserSurfaceIdSchema,
  state: z.enum(["live", "suspended"]),
  title: z.string().max(256),
  url: z.string().max(browserPersonalTabUrlMaxLength),
  icon: BrowserIconKeySchema.nullable(),
  order: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  openerId: BrowserSurfaceIdSchema.nullable(),
  creatorAttachmentId: z.uuid().optional(),
  documentId: z.string().min(1).max(255),
  geometryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  loading: z.boolean(),
  navigationFailed: z.boolean(),
  ...browserTabNavigationFields,
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  sizedByAgent: z.boolean(),
  /** The effective page layout. Absent when the runtime cannot take a mobile viewport. */
  mobileViewport: z.boolean().optional(),
  /** Runtime → Host only. */
  sizeHolder: z.string().nullable().optional(),
  /**
   * The last wake opened this tab again at its address (ms since the epoch): its history, scroll
   * and page state are gone, and the person is told so once. Absent for a tab that came back as
   * it was.
   */
  reopenedAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const BrowserTabRecordSchema = BrowserTabRecordBaseSchema.superRefine(
  checkNavigationErrorConsistency,
);
export type BrowserTabRecord = z.infer<typeof BrowserTabRecordSchema>;
export const BrowserTabStreamMetaSchema = z.strictObject({
  activeId: BrowserSurfaceIdSchema.nullable(),
  inventoryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type BrowserTabStreamMeta = z.infer<typeof BrowserTabStreamMetaSchema>;
export const BrowserTabStreamSchema = keyedStreamSchema(
  BrowserTabRecordSchema,
  BrowserTabStreamMetaSchema,
);
export const BrowserSavedTabStreamSchema = keyedStreamSchema(
  z.strictObject({ id: BrowserSurfaceIdSchema }),
  z.strictObject({}),
);
export const BrowserViewerSurfaceSchema = BrowserTabRecordBaseSchema.omit({
  icon: true,
  order: true,
  openerId: true,
  creatorAttachmentId: true,
  sizeHolder: true,
})
  .extend({
    favicon: BrowserFaviconSchema.nullable(),
    sizeOwner: z.enum(["none", "self", "other"]).optional(),
  })
  .superRefine(checkNavigationErrorConsistency);
export type BrowserViewerSurface = z.infer<typeof BrowserViewerSurfaceSchema>;
