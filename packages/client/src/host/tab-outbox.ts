import { PageOpenUrlSchema, TabIdSchema, TabSchema, type Tab } from "@opensteer/core";
import { z } from "zod";

/** A tab as this device may write it down: never a Guest page, nor an address no tab opens. */
export const SavedTabSchema = TabSchema.refine(
  (tab) => tab.kind !== "page" || (tab.profile && PageOpenUrlSchema.safeParse(tab.url).success),
  "Only a saved profile's page is kept.",
);

const known = {
  /** How often the Home had closed and reopened the tab when this was done. None: not known to it. */
  generation: z.number().int().min(1).optional(),
};
const address = {
  /** What the Home may still list from before: where it was, then each address sent unanswered. */
  from: z.array(PageOpenUrlSchema),
};

/** What was done here to one of this device's own tabs, until the Home has answered it. */
export const OutboxEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("opened"),
    tab: SavedTabSchema,
    afterTabId: TabIdSchema.optional(),
    ...address,
  }),
  z.strictObject({
    kind: z.literal("moved"),
    tabId: TabIdSchema,
    url: PageOpenUrlSchema,
    title: z.string().max(1024),
    ...known,
    ...address,
  }),
  z.strictObject({ kind: z.literal("closed"), tabId: TabIdSchema, ...known }),
]);
/** A Guest's is held only while the app runs: `OutboxEntrySchema` refuses it. */
export type OutboxEntry = z.infer<typeof OutboxEntrySchema> & { readonly guest?: true };

/** A page can go where no tab opens: it is then listed as a blank one. */
export function openableUrl(url: string | undefined): string {
  return PageOpenUrlSchema.safeParse(url).data ?? "about:blank";
}

export function outboxUrl(entry: Exclude<OutboxEntry, { kind: "closed" }>): string {
  return entry.kind === "opened" ? openableUrl(entry.tab.url) : entry.url;
}

/**
 * What is left of an entry beside the Home's own row, or its lack of one in a `complete` list. The
 * Home wins every doubt. `placed`: its layout has the tab too, so an opened one is now its own.
 */
export function settledEntry(
  entry: OutboxEntry,
  row: Tab | undefined,
  { complete, placed }: { readonly complete: boolean; readonly placed: boolean },
): OutboxEntry | undefined {
  const generation = entry.kind === "opened" ? undefined : entry.generation;
  // One it was never known to have may still be on its way there.
  if (!row) return complete && generation !== undefined ? undefined : entry;
  // Closed and opened again elsewhere since: not the tab this was done to.
  if ((row.generation ?? 1) !== (generation ?? 1)) return undefined;
  if (entry.kind === "closed" || (entry.kind === "opened" && !placed)) return entry;
  const url = outboxUrl(entry);
  // It has ours and nothing older of ours is on its way, or it has gone somewhere newer.
  const at = openableUrl(row.url);
  const over =
    at === url ? entry.from.slice(1).every((each) => each === url) : !entry.from.includes(at);
  if (over) return undefined;
  if (entry.kind === "moved") return entry;
  const { from, guest, tab } = entry;
  return {
    kind: "moved",
    tabId: tab.tabId,
    url,
    title: tab.title.slice(0, 1024),
    generation: row.generation ?? 1,
    from,
    ...(guest ? { guest } : {}),
  };
}
