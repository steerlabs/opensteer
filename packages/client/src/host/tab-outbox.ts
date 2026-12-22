import { PageOpenUrlSchema, TabIdSchema, TabSchema, type Tab, type TabId } from "@opensteer/core";
import { z } from "zod";

/** A page can go where no tab opens: it is then listed as a blank one. */
export function openableUrl(url: string | undefined): string {
  return PageOpenUrlSchema.safeParse(url).data ?? "about:blank";
}

// One allowlist for both directions. Strip live fields on write, refuse them on read.
const fields = z
  .object(TabSchema.shape)
  .pick({
    tabId: true,
    kind: true,
    computer: true,
    groupId: true,
    openedBy: true,
    appName: true,
    bundleId: true,
    pluginId: true,
    title: true,
    generation: true,
    createdAt: true,
    updatedAt: true,
  })
  .extend({
    state: z.literal("open"),
    usedBy: z.array(z.never()).max(0),
    profile: TabSchema.shape.profile.unwrap().unwrap().optional(),
    url: PageOpenUrlSchema.optional(),
  })
  .refine((tab) => TabSchema.safeParse(tab).success);
export const SavedTabSchema: z.ZodType<Tab> = fields.strict();
export function savedTab(tab: Tab) {
  return fields.safeParse({
    ...tab,
    state: "open",
    usedBy: [],
    title: tab.title.slice(0, 1024),
    ...(tab.kind === "page" ? { url: openableUrl(tab.url) } : {}),
  }).data;
}

export const OutboxEntrySchema = z.strictObject({
  kind: z.enum(["opened", "moved", "closed"]),
  tab: fields.strict().safeExtend({
    kind: z.literal("page"),
    profile: fields.shape.profile.unwrap(),
    url: PageOpenUrlSchema,
    generation: z.number().int().positive(),
  }),
  afterTabId: TabIdSchema.optional(),
});

/** Every pending action carries the identity of its page. A Guest has no saved representation. */
export interface OutboxEntry {
  readonly kind: "opened" | "moved" | "closed";
  readonly tab: Tab & { generation: number; profile: NonNullable<Tab["profile"]> | null };
  readonly afterTabId?: TabId | undefined;
  /** Only in memory. Until the whole list covers this reply, a restart must replay the entry. */
  readonly acceptedAt?: number | undefined;
}
