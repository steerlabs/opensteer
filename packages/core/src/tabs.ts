import type { AgentConnectionId, RunnerId, ThreadId } from "./ids.js";
import { PluginIdSchema } from "./plugin-id.js";
import { DeviceIdSchema } from "./devices.js";
import { z } from "zod";
import {
  AgentConnectionIdSchema,
  BrowserProfileIdSchema,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TabIdSchema,
  TabGroupIdSchema,
  ThreadIdSchema,
  WindowIdSchema,
} from "./ids.js";
import { IsoDateTimeSchema } from "./models.js";
import {
  BrowserNavigationErrorSchema,
  BrowserNavigationErrorViewSchema,
  BrowserSecurityStateSchema,
  BrowserTabHistorySchema,
  BrowserTabHistoryViewSchema,
  BrowserTabResidencySchema,
} from "./browser-navigation.js";
import { workOwnerKey, type WorkOwner } from "./work-owner.js";
export {
  TabIdSchema,
  TabGroupIdSchema,
  WindowIdSchema,
  type TabId,
  type TabGroupId,
  type WindowId,
} from "./ids.js";

export const tabsMaxPerOwner = 1000;
export const tabGroupsMaxPerOwner = 200;
export const tabsMaxPerMutation = 500;
export const tabLayoutMaxBytes = 128 * 1024;
/**
 * The most tabs a person pins: two rows of six on the narrowest phone and in the sidebar, so every
 * pin is on screen and in one slide's reach on every device. They are one set, so it is one number.
 */
export const pinnedTabsMax = 12;
export const TabGroupColorSchema = z.enum([
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]);
export type TabGroupColor = z.infer<typeof TabGroupColorSchema>;
export const TabKindSchema = z.enum(["page", "window", "phone", "plugin"]);
export type TabKind = z.infer<typeof TabKindSchema>;
export const TabStateSchema = z.enum(["open", "asleep", "unavailable"]);
export type TabState = z.infer<typeof TabStateSchema>;
const tabTask = { taskId: ThreadIdSchema };
const tabAgent = { connectionId: AgentConnectionIdSchema };
/** Who opened a tab: the person, a task, or a connected agent working directly. */
export const TabOpenedBySchema = z.union([
  z.literal("person"),
  z.strictObject(tabTask),
  z.strictObject(tabAgent),
]);
export type TabOpenedBy = z.infer<typeof TabOpenedBySchema>;
const holdingSince = { since: IsoDateTimeSchema.optional() };
/**
 * Work that holds a tab, a task or a connected agent, with when it last took the tab up
 * (`since`): a script's bind of it, a Run's or an agent's last action in it.
 */
export const TabHolderSchema = z.union([
  z.strictObject({ ...tabTask, ...holdingSince }),
  z.strictObject({ ...tabAgent, ...holdingSince }),
]);
export type TabHolder = z.infer<typeof TabHolderSchema>;
type TabWorkRef = { readonly taskId: ThreadId } | { readonly connectionId: AgentConnectionId };
/** The work a tab's opener or holder names. */
export function tabWorkOwner(ref: TabWorkRef): WorkOwner {
  return "taskId" in ref
    ? { kind: "task", threadId: ref.taskId }
    : { kind: "agent", connectionId: ref.connectionId };
}
/** How a tab names the work that opened or holds it. */
export function tabWorkRef(
  owner: WorkOwner,
): { taskId: ThreadId } | { connectionId: AgentConnectionId } {
  return owner.kind === "task" ? { taskId: owner.threadId } : { connectionId: owner.connectionId };
}
/** How a tab names who opened it: the person (no work), or the work that did. */
export function tabOpenedBy(owner: WorkOwner | null): TabOpenedBy {
  return owner ? tabWorkRef(owner) : "person";
}
/** How a tab names work that holds it, with when that work last took it up. */
export function tabHolder(owner: WorkOwner, since?: string): TabHolder {
  return { ...tabWorkRef(owner), ...(since === undefined ? {} : { since }) };
}
/** The one test for an extension's address (see `@opensteer/shared/extensionUrl`). */
export { isExtensionUrl } from "@opensteer/shared/extensionUrl";

/**
 * Whether a page-open URL is allowed for a connected agent (`about:blank` or credential-free
 * HTTP(S)), judged strictly by the parsed WHATWG URL protocol.
 */
export function isAllowedConnectionPageUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (value === "about:blank") return true;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}

/** Canonical WHATWG serialization of a page-open URL, preserving `about:blank`. */
export function normalizePageOpenUrl(value: string): string {
  return value === "about:blank" ? value : new URL(value).href;
}

export const PageOpenUrlSchema = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => {
    if (value === "about:blank") return true;
    try {
      const url = new URL(value);
      // Extension pages (an options page, a popup) open as tabs, as in Chrome.
      return (
        ["http:", "https:", "chrome-extension:"].includes(url.protocol) &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }, "Use about:blank, an HTTP(S) URL without credentials, or an extension page.");
export const DeviceTabTargetSchema = z.union([
  z.strictObject({
    kind: z.literal("page"),
    url: PageOpenUrlSchema,
    viewport: z
      .strictObject({
        width: z.number().int().min(1).max(8192),
        height: z.number().int().min(1).max(8192),
      })
      .optional(),
    profileId: BrowserProfileIdSchema.describe(
      "Profile ID from browser_profile_list; the profile's home selects its computer.",
    ),
  }),
  z.strictObject({
    kind: z.literal("page"),
    url: PageOpenUrlSchema,
    viewport: z
      .strictObject({
        width: z.number().int().min(1).max(8192),
        height: z.number().int().min(1).max(8192),
      })
      .optional(),
    guest: z.literal(true),
    computerId: DeviceIdSchema.optional().describe(
      "Computer ID from computer_list; for Guest, omitted means the Home computer.",
    ),
  }),
  z.strictObject({
    kind: z.literal("window"),
    computerId: DeviceIdSchema.describe("Computer ID from computer_list."),
    windowId: WindowIdSchema.describe(
      "Opaque exact-window handle from computer_use app.windows() or the Host window picker; valid on this computer only.",
    ),
  }),
  z.strictObject({
    kind: z.literal("window"),
    computerId: DeviceIdSchema.describe("Computer ID from computer_list."),
    bundleId: z
      .string()
      .min(1)
      .max(255)
      .describe(
        "Installed approved app bundle ID from computer_use apps(); binds one window after opening the app.",
      ),
  }),
  z.strictObject({
    kind: z.literal("phone"),
    computerId: DeviceIdSchema.describe("Computer ID from computer_list."),
  }),
  z.strictObject({
    kind: z.literal("plugin"),
    pluginId: PluginIdSchema.describe(
      "Plugin ID from opensteer_plugin_list or opensteer_plugin_publish; the plugin must have a page.",
    ),
  }),
]);
export type DeviceTabTarget = z.infer<typeof DeviceTabTargetSchema>;
export type TabTarget =
  | DeviceTabTarget
  | { readonly kind: "phone"; readonly computerId: RunnerId }
  | { readonly kind: "window"; readonly computerId: RunnerId; readonly bundleId: string };
export const TabTargetSchema: z.ZodType<TabTarget> = DeviceTabTargetSchema;
export const TabUnavailableCodeSchema = z.enum([
  "computer-offline",
  "computer-removed",
  "access-denied",
  "unsupported",
  "profile-unavailable",
  "window-closed",
  "window-identity-lost",
  "locked",
  "minimized",
  "paused",
  "protected",
  "runtime-failed",
  "plugin-off",
  "plugin-stopped",
  "plugin-failed",
  "plugin-no-page",
]);
export type TabUnavailableCode = z.infer<typeof TabUnavailableCodeSchema>;
export const TabPreviewSchema = z.object({
  ref: z.string().min(1).max(128),
  width: z.number().int().min(1).max(1024),
  height: z.number().int().min(1).max(1280),
});
export type TabPreview = z.infer<typeof TabPreviewSchema>;
/** What holds between a tab's fields, for the Host's own rows and a client's view of them alike. */
function checkTab(
  tab: {
    readonly kind: TabKind;
    readonly state: z.infer<typeof TabStateSchema>;
    readonly usedBy: readonly z.infer<typeof TabHolderSchema>[];
  } & Partial<
    Record<
      | "url"
      | "profile"
      | "appName"
      | "bundleId"
      | "pluginId"
      | "unavailableCode"
      | "unavailableReason",
      unknown
    >
  >,
  ctx: z.RefinementCtx,
): void {
  const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
  const fields = {
    page: ["url", "profile"],
    window: ["appName", "bundleId"],
    phone: [],
    plugin: ["pluginId"],
  } as const;
  for (const field of ["url", "profile", "appName", "bundleId", "pluginId"] as const) {
    const required: readonly string[] = fields[tab.kind];
    if (required.includes(field) !== (tab[field] !== undefined))
      invalid(`${tab.kind} tab has invalid ${field}.`);
  }
  if (
    (tab.state === "unavailable") !== (tab.unavailableCode !== undefined) ||
    (tab.state === "unavailable") !== (tab.unavailableReason !== undefined)
  )
    invalid("Only unavailable tabs require an unavailable code and reason.");
  const holders = tab.usedBy.map((holder) => workOwnerKey(tabWorkOwner(holder)));
  if (holders.some((key, index) => index > 0 && key <= holders[index - 1]!))
    invalid("usedBy must be unique and sorted by owner.");
}
export const TabSchema = z
  .strictObject({
    tabId: TabIdSchema,
    kind: TabKindSchema,
    title: z.string().max(1024),
    computer: z.strictObject({ computerId: DeviceIdSchema, name: z.string().max(200) }),
    groupId: TabGroupIdSchema.nullable(),
    state: TabStateSchema,
    unavailableCode: TabUnavailableCodeSchema.optional(),
    unavailableReason: z.string().min(1).max(1000).optional(),
    openedBy: TabOpenedBySchema,
    /**
     * The work that holds the tab, sorted by `workOwnerKey`. Where several hold it, or one holds
     * several tabs, the latest `since` is where that work is now.
     */
    usedBy: z.array(TabHolderSchema).max(128),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    url: z.string().max(16384).optional(),
    profile: z
      .strictObject({ profileId: BrowserProfileIdSchema, name: z.string().max(200) })
      .nullable()
      .optional(),
    appName: z.string().max(512).optional(),
    bundleId: z.string().max(255).optional(),
    pluginId: PluginIdSchema.optional(),
    iconRef: z.string().max(128).nullable().optional(),
    preview: TabPreviewSchema.nullable().optional(),
    generation: z.number().int().min(1).optional(),
    loading: z.boolean().optional(),
    pendingUrl: z.string().max(16_384).nullable().optional(),
    progress: z.number().min(0).max(1).nullable().optional(),
    navigationError: BrowserNavigationErrorSchema.nullable().optional(),
    residency: BrowserTabResidencySchema.optional(),
    security: BrowserSecurityStateSchema.optional(),
    history: BrowserTabHistorySchema.optional(),
  })
  .superRefine(checkTab);
export type Tab = z.infer<typeof TabSchema>;
export const TabViewSchema = z
  .object({
    ...TabSchema.shape,
    computer: z.object(TabSchema.shape.computer.shape),
    profile: z
      .object({ profileId: BrowserProfileIdSchema, name: z.string().max(200) })
      .nullable()
      .optional(),
    usedBy: z
      .array(
        z.union([
          z.object({ ...tabTask, ...holdingSince }),
          z.object({ ...tabAgent, ...holdingSince }),
        ]),
      )
      .max(128),
    openedBy: z.union([z.literal("person"), z.object(tabTask), z.object(tabAgent)]),
    navigationError: BrowserNavigationErrorViewSchema.nullable().optional(),
    history: BrowserTabHistoryViewSchema.optional(),
  })
  .superRefine(checkTab);
export const TabGroupSchema = z.strictObject({
  groupId: TabGroupIdSchema,
  name: z.string().trim().min(1).max(80),
  color: TabGroupColorSchema,
  collapsed: z.boolean(),
  tabIds: z.array(TabIdSchema).max(tabsMaxPerMutation),
});
export type TabGroup = z.infer<typeof TabGroupSchema>;
export const TabLayoutSchema = z
  .strictObject({
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    items: z
      .array(
        z.union([
          z.strictObject({
            kind: z.literal("tab"),
            tabId: TabIdSchema,
            /**
             * Pinned tabs head the layout (see `tab-layout.ts`). A flag, not a kind of its own: an
             * app from before pins drops it and still lists the tab.
             */
            pinned: z.boolean().optional(),
          }),
          z.strictObject({ kind: z.literal("group"), group: TabGroupSchema }),
        ]),
      )
      .max(1200),
  })
  .refine(
    (layout) => new TextEncoder().encode(JSON.stringify(layout)).byteLength <= tabLayoutMaxBytes,
    "Tab layout exceeds 128 KiB.",
  );
export type TabLayout = z.infer<typeof TabLayoutSchema>;
export const PageBindingSchema = z.strictObject({
  lineageId: BrowserSessionIdSchema,
  sessionId: BrowserSessionIdSchema,
  surfaceId: BrowserSurfaceIdSchema,
});
export type PageBinding = z.infer<typeof PageBindingSchema>;
export const ClosedPositionSchema = z.strictObject({
  groupId: TabGroupIdSchema.nullable(),
  beforeTabId: TabIdSchema.nullable(),
  /** It closed while pinned, so Reopen pins it again. */
  pinned: z.literal(true).optional(),
});
export type ClosedPosition = z.infer<typeof ClosedPositionSchema>;

export const TabGroupViewSchema = z.object(TabGroupSchema.shape);
export const TabLayoutViewSchema = z
  .object({
    ...TabLayoutSchema.shape,
    items: z
      .array(
        z.union([
          z.object({
            kind: z.literal("tab"),
            tabId: TabIdSchema,
            pinned: z.boolean().optional(),
          }),
          z.object({ kind: z.literal("group"), group: TabGroupViewSchema }),
        ]),
      )
      .max(1200),
  })
  .refine(
    (layout) => new TextEncoder().encode(JSON.stringify(layout)).byteLength <= tabLayoutMaxBytes,
    "Tab layout exceeds 128 KiB.",
  );

/**
 * Whether a tab open at generation `now` was closed and opened again since it was at `since`, so
 * what was said of it then is of another page. That takes two steps, one each. A single step is a
 * pinned tab that let go of a page that ended: it was open all along.
 */
export const tabReopenedSince = (now: number, since: number): boolean => now > since + 1;
