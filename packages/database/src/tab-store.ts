import { outsideName } from "@opensteer/shared/outsideName";
import {
  ClosedPositionSchema,
  ComputerAppIdentitySchema,
  OpensteerError,
  PageBindingSchema,
  TabGroupSchema,
  TabIdSchema,
  TabLayoutSchema,
  TabOpenedBySchema,
  createId,
  tabGroupsMaxPerOwner,
  tabsMaxPerMutation,
  tabsMaxPerOwner,
  type BrowserProfileId,
  type BrowserSessionId,
  type ClosedPosition,
  type DeviceId,
  type PageBinding,
  type TabGroupId,
  type TabId,
  type TabLayout,
  type TabOpenedBy,
  type ComputerAppIdentity,
  type UserId,
} from "@opensteer/core";
import { BrowserFaviconSchema } from "@opensteer/protocol";
import type { TabGroupUpdateInput, TabOrganizeInput } from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { createHash, randomUUID } from "node:crypto";
import {
  expressionBuilder,
  sql,
  type Kysely,
  type RawBuilder,
  type Selectable,
  type Transaction,
} from "kysely";
import { z } from "zod";
import type { DatabaseSchema } from "./schema.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { databaseOperationOptions } from "./operation-budget.js";

type StoredTab = Selectable<DatabaseSchema["personalTabs"]>;
export type TabRecord = StoredTab;
// Inventory consumers only send the content reference. The icon endpoint and
// restore path still fetch the full row when they need the bytes.
const inventoryColumns = [
  "id",
  "ownerId",
  "kind",
  "computerId",
  "title",
  "url",
  "profileId",
  "profileName",
  "pluginId",
  "windowId",
  "windowApp",
  "pageBinding",
  "iconRef",
  "previewRef",
  "previewWidth",
  "previewHeight",
  "openerTabId",
  "openedBy",
  "generation",
  "createdAt",
  "updatedAt",
  "closedAt",
  "closedPosition",
] as const;
export const pageDescriptorBatchLimit = 64;
export interface PageUpdate {
  readonly generation: number;
  readonly binding: PageBinding;
  readonly descriptor: {
    title: string;
    url: string;
    favicon?: string | null;
    loading?: boolean;
    /** A new document can have exactly the same URL, title and icon as its predecessor. */
    documentChanged?: boolean;
  };
  readonly restoring?: boolean;
}

export type TabDatabase = Kysely<DatabaseSchema>;
export type TabTransaction = Transaction<DatabaseSchema>;
export type TabWrite = Pick<
  TabRecord,
  "id" | "ownerId" | "kind" | "computerId" | "title" | "openedBy"
> & {
  /** The browser claimed this new surface during this open, before its first descriptor. */
  readonly freshPage?: true;
} & Partial<
    Pick<
      TabRecord,
      | "url"
      | "profileId"
      | "profileName"
      | "pluginId"
      | "windowId"
      | "windowApp"
      | "pageBinding"
      | "favicon"
      | "openerTabId"
    >
  >;
export type TabAuthorization = (
  tx: TabTransaction,
  rows: readonly TabRecord[],
  layout: TabLayout,
  replayedTabIds?: readonly TabId[],
) => Promise<void>;
export interface TabMutation {
  tabIds: TabId[];
  layout: TabLayout;
  replayed?: boolean;
  currentLayout?: TabLayout;
}
export interface LocalTabSyncEntry {
  readonly tabId: TabId;
  readonly profileId: BrowserProfileId | null;
  readonly profileName: string | null;
  readonly guestContextId?: string | null;
  readonly url: string;
  readonly title: string;
  readonly openerTabId?: TabId | null;
  readonly afterTabId?: TabId | null;
  readonly generation?: number;
}
export interface LocalTabSyncInput {
  readonly ownerId: UserId;
  readonly computerId: DeviceId;
  readonly tabs: readonly LocalTabSyncEntry[];
  readonly closedTabIds?: readonly TabId[];
  readonly tombstonedTabIds?: ReadonlySet<TabId>;
}
export interface LocalTabSyncMutation {
  readonly tabIds: TabId[];
  readonly closedTabIds: TabId[];
  readonly closedGuestTabIds: TabId[];
  readonly closeTabIds: TabId[];
  readonly layout: TabLayout;
  readonly replayed?: boolean;
  readonly currentLayout?: TabLayout;
}
function guestTabHash(ownerId: UserId, tabId: TabId): string {
  return createHash("sha256")
    .update(ownerId + ":" + tabId)
    .digest("hex");
}

/** A closed Guest page retains no browsing content. */
export function isGuestPageTab(row: Pick<TabRecord, "kind" | "profileId">): boolean {
  return row.kind === "page" && row.profileId === null;
}
interface TabMutationState {
  rows: TabRecord[];
  layout: TabLayout;
  insertedPage?: TabRecord;
}
interface TabMutationMeta {
  readonly replayed: boolean;
  readonly currentLayout?: TabLayout;
  readonly changedTabIds?: readonly TabId[];
  readonly layoutChanged?: boolean;
  /** The row this transaction inserted, never a replay's historical generation. */
  readonly insertedPage?: TabRecord;
}
const mutationMeta = new WeakMap<TabMutation | LocalTabSyncMutation, TabMutationMeta>();
/** Local commit witnesses stay out of the serialized command receipt. */
export function tabMutationMeta(mutation: TabMutation | LocalTabSyncMutation): TabMutationMeta {
  return (
    mutationMeta.get(mutation) ?? {
      replayed: mutation.replayed === true,
      ...(mutation.currentLayout ? { currentLayout: mutation.currentLayout } : {}),
    }
  );
}
const resultSchema = z.object({ tabIds: z.array(TabIdSchema), layout: TabLayoutSchema });
const replaySchema = z.object({ request: z.string(), result: resultSchema });
const localSyncResultSchema = z.object({
  tabIds: z.array(TabIdSchema),
  closedTabIds: z.array(TabIdSchema),
  closedGuestTabIds: z.array(TabIdSchema),
  closeTabIds: z.array(TabIdSchema),
  layout: TabLayoutSchema,
});
const localSyncReplaySchema = z.object({ request: z.string(), result: localSyncResultSchema });
const restoreUrl = z
  .string()
  .min(1)
  .max(16384)
  .refine((value) => {
    if (value === "about:blank") return true;
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  });
/** Whether a page's address is one a tab row keeps (`about:blank`, or HTTP(S) without credentials). */
export function storablePageUrl(value: string): boolean {
  return restoreUrl.safeParse(value).success;
}

/** Distinguishes checked web previews from older unverified poster and screenshot hashes. */
export const checkedPagePreviewPrefix = "web2-";

/** A remote picture belongs to the exact bound page that the runtime checked. */
export interface TabPreviewTarget {
  readonly generation?: number | undefined;
  readonly url?: string | undefined;
  readonly documentId?: string | undefined;
  readonly page?: { readonly sessionId: BrowserSessionId; readonly url: string } | undefined;
  /** Optional live-document check for bound phone uploads, invoked inside the tab lock. */
  readonly isBoundDocumentCurrent?:
    ((sessionId: BrowserSessionId, documentId: string) => boolean) | undefined;
}

function phoneProfiles(database: TabDatabase) {
  return database
    .selectFrom("browserProfiles")
    .select("id")
    .where("storageEngine", "in", ["wkwebview", "android-webview"]);
}

async function allowsPreview(
  database: TabDatabase,
  row: TabRecord,
  target: TabPreviewTarget,
): Promise<boolean> {
  if (row.closedAt || isGuestPageTab(row)) return false;
  if (target.generation !== undefined && row.generation !== target.generation) return false;
  if (target.url !== undefined && row.url !== target.url) return false;
  // Generic uploads are for device-local tabs and displays. Remote browser pages must
  // pass through the runtime's checked capture, including at the locked write below.
  if (!target.page) {
    if (row.pageBinding) {
      // Phone WebView tabs can be bound by an agent or remote viewer while the phone still
      // owns native WebView capture and uploads privacy-checked JPEGs fenced by exact URL,
      // generation, and live document identity (blocking delayed uploads across same-URL reloads).
      if (
        row.kind !== "page" ||
        !row.profileId ||
        target.url === undefined ||
        target.generation === undefined ||
        target.documentId === undefined
      )
        return false;
      if (
        target.isBoundDocumentCurrent &&
        !target.isBoundDocumentCurrent(row.pageBinding.sessionId, target.documentId)
      )
        return false;
      return !!(await phoneProfiles(database)
        .where("id", "=", row.profileId)
        .executeTakeFirst(databaseOperationOptions()));
    }
    // Only local pages can be created unbound. Closing also unbinds remote pages,
    // so a reopened page must positively identify a phone WebView before uploading.
    if (row.kind !== "page" || row.generation === 1) return true;
    return (
      !!row.profileId &&
      !!(await phoneProfiles(database)
        .where("id", "=", row.profileId)
        .executeTakeFirst(databaseOperationOptions()))
    );
  }
  return (
    row.kind === "page" &&
    row.pageBinding?.sessionId === target.page.sessionId &&
    row.pageBinding.surfaceId === row.id &&
    row.generation === target.generation &&
    row.url === target.page.url
  );
}

function failure(code: "not_found" | "conflict" | "bad_request", message: string): never {
  throw new OpensteerError({ code, message });
}
export function tabLayoutIds(layout: TabLayout): TabId[] {
  return layout.items.flatMap((item) => (item.kind === "tab" ? [item.tabId] : item.group.tabIds));
}
export function tabGroupOf(layout: TabLayout, tabId: TabId): TabGroupId | null {
  for (const item of layout.items)
    if (item.kind === "group" && item.group.tabIds.includes(tabId)) return item.group.groupId;
  return null;
}
function removeIds(layout: TabLayout, ids: ReadonlySet<TabId>): void {
  layout.items = layout.items.flatMap<TabLayout["items"][number]>((item) =>
    item.kind === "tab"
      ? ids.has(item.tabId)
        ? []
        : [item]
      : [
          {
            kind: "group" as const,
            group: { ...item.group, tabIds: item.group.tabIds.filter((id) => !ids.has(id)) },
          },
        ],
  );
}
function position(layout: TabLayout, id: TabId): ClosedPosition {
  const groupId = tabGroupOf(layout, id);
  const ids =
    groupId === null
      ? layout.items.flatMap((item) => (item.kind === "tab" ? [item.tabId] : []))
      : layout.items.flatMap((item) =>
          item.kind === "group" && item.group.groupId === groupId ? item.group.tabIds : [],
        );
  return { groupId, beforeTabId: ids[ids.indexOf(id) + 1] ?? null };
}
function insert(layout: TabLayout, id: TabId, destination?: ClosedPosition | null): void {
  const group = destination?.groupId
    ? layout.items.find(
        (item) => item.kind === "group" && item.group.groupId === destination.groupId,
      )
    : undefined;
  if (
    group?.kind === "group" &&
    (!destination?.beforeTabId || group.group.tabIds.includes(destination.beforeTabId))
  ) {
    const index = destination?.beforeTabId
      ? group.group.tabIds.indexOf(destination.beforeTabId)
      : group.group.tabIds.length;
    group.group.tabIds.splice(index, 0, id);
  } else if (
    destination?.groupId === null &&
    destination.beforeTabId &&
    layout.items.some((item) => item.kind === "tab" && item.tabId === destination.beforeTabId)
  ) {
    layout.items.splice(
      layout.items.findIndex(
        (item) => item.kind === "tab" && item.tabId === destination.beforeTabId,
      ),
      0,
      { kind: "tab", tabId: id },
    );
  } else layout.items.push({ kind: "tab", tabId: id });
}
function insertAfter(layout: TabLayout, id: TabId, afterTabId: TabId): void {
  for (let i = 0; i < layout.items.length; i++) {
    const item = layout.items[i]!;
    if (item.kind === "tab" && item.tabId === afterTabId) {
      layout.items.splice(i + 1, 0, { kind: "tab", tabId: id });
      return;
    }
    if (item.kind === "group") {
      const idx = item.group.tabIds.indexOf(afterTabId);
      if (idx >= 0) {
        item.group.tabIds.splice(idx + 1, 0, id);
        return;
      }
    }
  }
  layout.items.push({ kind: "tab", tabId: id });
}
export function tabIconRef(lineageId: BrowserSessionId, favicon: string): string {
  return createHash("sha256").update(lineageId).update("\0").update(favicon).digest("base64url");
}

/** Membership and layout share the personal event fence, then the owner layout, then sorted tabs. */
export class TabStore {
  readonly database: TabDatabase;
  constructor(database: TabDatabase) {
    this.database = database;
  }

  async snapshot(
    ownerId: UserId,
    database: TabDatabase = this.database,
    includeFavicon = true,
  ): Promise<{ rows: TabRecord[]; layout: TabLayout }> {
    return withPersonalReadTransaction(database, async (tx) => {
      const [rows, stored] = await Promise.all([
        tx
          .selectFrom("personalTabs")
          .select(inventoryColumns)
          .select(includeFavicon ? "favicon" : sql<null>`null`.as("favicon"))
          .where("ownerId", "=", ownerId)
          .where("closedAt", "is", null)
          .execute(databaseOperationOptions()),
        tx
          .selectFrom("tabLayouts")
          .selectAll()
          .where("ownerId", "=", ownerId)
          .executeTakeFirst(databaseOperationOptions()),
      ]);
      const layout = TabLayoutSchema.parse({
        revision: Number(stored?.revision ?? 0),
        items: stored?.items ?? [],
      });
      const byId = new Map(rows.map((row) => [row.id, this.#parse(row)]));
      return {
        rows: tabLayoutIds(layout).flatMap((id) => {
          const row = byId.get(id);
          return row ? [row] : [];
        }),
        layout,
      };
    });
  }

  async resourceTabs(
    database: TabDatabase,
    ownerId: UserId,
    input: { readonly after?: TabId; readonly id?: TabId; readonly limit: number },
  ) {
    const rows = await database
      .selectFrom("personalTabs")
      .select(inventoryColumns)
      .select(sql<null>`null`.as("favicon"))
      .where("ownerId", "=", ownerId)
      .where("closedAt", "is", null)
      .$if(input.after !== undefined, (q) => q.where("id", ">", input.after!))
      .$if(input.id !== undefined, (q) => q.where("id", "=", input.id!))
      .orderBy("id")
      .limit(input.limit)
      .execute(databaseOperationOptions());
    return rows.map((row) => this.#parse(row));
  }

  async resourceLayout(
    database: TabDatabase,
    ownerId: UserId,
    input: { readonly after: number; readonly id?: string; readonly limit: number },
  ) {
    const end = input.id ? tabsMaxPerOwner + tabGroupsMaxPerOwner : input.after + input.limit;
    const { rows } = await sql<{
      revision: string;
      ordinal: number | null;
      item: TabLayout["items"][number] | null;
    }>`
      select l.revision, p.ordinal, p.item
      from tab_layouts l
      left join lateral (
        select ordinal, l.items->(ordinal - 1) as item
        from generate_series(${input.after}::integer + 1,
          least(jsonb_array_length(l.items), ${end}::integer)) positions(ordinal)
        ${
          input.id
            ? sql`where (l.items->(ordinal - 1)->>'tabId') = ${input.id}
          or (l.items->(ordinal - 1)->'group'->>'groupId') = ${input.id}
          or (l.items->(ordinal - 1)->'group'->'tabIds') ? ${input.id}`
            : sql``
        }
        order by ordinal
        limit ${input.limit}
      ) p on true
      where l.owner_id = ${ownerId}
      order by p.ordinal
    `.execute(database);
    return {
      revision: Number(rows[0]?.revision ?? 0),
      entries: rows.flatMap(({ ordinal, item }) =>
        ordinal === null || item === null ? [] : [{ ordinal, item }],
      ),
    };
  }

  async resourceTabGroups(database: TabDatabase, ownerId: UserId, ids: readonly TabId[]) {
    if (!ids.length) return new Map<TabId, TabGroupId>();
    const result = await sql<{ tabId: TabId; groupId: TabGroupId }>`
      select t.id as tab_id, item->'group'->>'groupId' as group_id
      from tab_layouts l
      cross join lateral jsonb_array_elements(l.items) entries(item)
      join unnest(${ids}::text[]) t(id) on item->'group'->'tabIds' ? t.id
      where l.owner_id = ${ownerId} and item->>'kind' = 'group'
    `.execute(database);
    return new Map(result.rows.map(({ tabId, groupId }) => [tabId, groupId]));
  }
  #parse(row: StoredTab): TabRecord {
    return {
      ...row,
      generation: Number(row.generation),
      openedBy: TabOpenedBySchema.parse(row.openedBy),
      pageBinding: row.pageBinding ? PageBindingSchema.parse(row.pageBinding) : null,
      closedPosition: row.closedPosition ? ClosedPositionSchema.parse(row.closedPosition) : null,
      windowApp: row.windowApp ? ComputerAppIdentitySchema.parse(row.windowApp) : null,
    };
  }
  async rows(
    ownerId: UserId,
    tabIds: readonly TabId[],
    includeClosed = false,
  ): Promise<TabRecord[]> {
    if (!tabIds.length) return [];
    const rows = await this.database
      .selectFrom("personalTabs")
      .select(inventoryColumns)
      .select(sql<null>`null`.as("favicon"))
      .where("ownerId", "=", ownerId)
      .where("id", "in", tabIds)
      .$if(!includeClosed, (query) => query.where("closedAt", "is", null))
      .execute(databaseOperationOptions());
    return rows.map((row) => this.#parse(row));
  }
  async get(
    ownerId: UserId,
    tabId: TabId,
    includeClosed = false,
    database: TabDatabase = this.database,
  ): Promise<TabRecord | null> {
    let query = database
      .selectFrom("personalTabs")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .where("id", "=", tabId);
    if (!includeClosed) query = query.where("closedAt", "is", null);
    const row = await query.executeTakeFirst(databaseOperationOptions());
    return row ? this.#parse(row) : null;
  }
  async singleton(
    ownerId: UserId,
    target: Pick<TabWrite, "kind" | "computerId" | "pluginId" | "windowId">,
    database: TabDatabase = this.database,
  ): Promise<TabRecord | null> {
    if (target.kind === "page") return null;
    let query = database
      .selectFrom("personalTabs")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .where("kind", "=", target.kind);
    if (target.kind === "plugin") query = query.where("pluginId", "=", target.pluginId!);
    else query = query.where("computerId", "=", target.computerId);
    if (target.kind === "window") query = query.where("windowId", "=", target.windowId!);
    const row = await query.executeTakeFirst(databaseOperationOptions());
    return row ? this.#parse(row) : null;
  }
  async latestClosed(ownerId: UserId): Promise<TabRecord | null> {
    const row = await this.database
      .selectFrom("personalTabs")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .where("closedAt", "is not", null)
      .where((eb) => eb.or([eb("kind", "!=", "page"), eb("profileId", "is not", null)]))
      .orderBy("closedAt", "desc")
      .orderBy("id")
      .executeTakeFirst(databaseOperationOptions());
    return row ? this.#parse(row) : null;
  }
  async #lock(
    tx: TabTransaction,
    ownerId: UserId,
    includeClosed: TabId[] | "latest" = [],
    onlyTabIds?: TabId[],
  ) {
    await tx
      .insertInto("tabLayouts")
      .values({ ownerId, items: sql`'[]'::jsonb` })
      .onConflict((c) => c.column("ownerId").doNothing())
      .execute(databaseOperationOptions());
    const stored = await tx
      .selectFrom("tabLayouts")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow(databaseOperationOptions());
    const rows = await tx
      .selectFrom("personalTabs")
      .select(inventoryColumns)
      .select(sql<null>`null`.as("favicon"))
      .where("ownerId", "=", ownerId)
      .where((eb) =>
        onlyTabIds
          ? eb("id", "in", onlyTabIds)
          : eb.or([
              eb("closedAt", "is", null),
              ...(includeClosed === "latest"
                ? [
                    eb(
                      "id",
                      "=",
                      eb
                        .selectFrom("personalTabs")
                        .select("id")
                        .where("ownerId", "=", ownerId)
                        .where("closedAt", "is not", null)
                        .where((eb2) =>
                          eb2.or([eb2("kind", "!=", "page"), eb2("profileId", "is not", null)]),
                        )
                        .orderBy("closedAt", "desc")
                        .orderBy("id")
                        .limit(1),
                    ),
                  ]
                : includeClosed.length
                  ? [eb("id", "in", includeClosed)]
                  : []),
            ]),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute(databaseOperationOptions());
    return {
      rows: rows.map((row) => this.#parse(row)),
      layout: TabLayoutSchema.parse({ revision: Number(stored.revision), items: stored.items }),
    };
  }
  async #save(tx: TabTransaction, ownerId: UserId, layout: TabLayout) {
    const rows = await tx
      .selectFrom("personalTabs")
      .select("id")
      .where("ownerId", "=", ownerId)
      .where("closedAt", "is", null)
      .execute(databaseOperationOptions());
    const ids = tabLayoutIds(layout),
      open = new Set(rows.map((row) => row.id));
    const groups = layout.items.flatMap((item) =>
      item.kind === "group" ? [item.group.groupId] : [],
    );
    if (open.size > tabsMaxPerOwner || groups.length > tabGroupsMaxPerOwner)
      failure("conflict", "The workspace tab or group limit was reached.");
    if (
      ids.length !== open.size ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !open.has(id)) ||
      new Set(groups).size !== groups.length
    )
      failure("conflict", "The tab layout does not match open membership.");
    TabLayoutSchema.parse(layout);
    await tx
      .updateTable("tabLayouts")
      .set({ revision: layout.revision, items: sql`${JSON.stringify(layout.items)}::jsonb` })
      .where("ownerId", "=", ownerId)
      .execute(databaseOperationOptions());
  }
  async #mutate(
    ownerId: UserId,
    key: string,
    type: string,
    input: unknown,
    authorize: TabAuthorization | undefined,
    action: (tx: TabTransaction, state: TabMutationState) => Promise<TabId[]>,
    includeClosed: TabId[] | "latest" | TabWrite = [],
  ): Promise<TabMutation> {
    z.string().min(1).max(255).parse(key);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      let closed: TabId[] | "latest";
      if (Array.isArray(includeClosed) || includeClosed === "latest") closed = includeClosed;
      else {
        const singleton = await this.singleton(ownerId, includeClosed, tx);
        closed = [includeClosed.id, ...(singleton ? [singleton.id] : [])];
      }
      const state: TabMutationState = await this.#lock(tx, ownerId, closed);
      const rawRequest = canonicalJson(input);
      const isGuestOpen =
        type === "tab.open" &&
        !Array.isArray(includeClosed) &&
        includeClosed !== "latest" &&
        includeClosed.kind === "page" &&
        (includeClosed.profileId ?? null) === null;
      const request = isGuestOpen
        ? `sha256:${createHash("sha256").update(rawRequest).digest("hex")}`
        : rawRequest;
      const replay = await tx
        .selectFrom("commands")
        .select(["type", "payload"])
        .where("requestedBy", "=", ownerId)
        .where("idempotencyKey", "=", key)
        .executeTakeFirst(databaseOperationOptions());
      const parsedReplay = replay ? replaySchema.safeParse(replay.payload) : null;
      const matchingReplay =
        replay &&
        replay.type === type &&
        parsedReplay?.success &&
        (parsedReplay.data.request === request || parsedReplay.data.request === rawRequest)
          ? parsedReplay.data.result
          : null;
      await authorize?.(tx, state.rows, state.layout, matchingReplay?.tabIds);
      if (replay) {
        if (!matchingReplay)
          failure("conflict", "This operation key was already used for another command.");
        const receipt: TabMutation = {
          tabIds: matchingReplay.tabIds,
          layout: matchingReplay.layout,
        };
        mutationMeta.set(receipt, { replayed: true, currentLayout: state.layout });
        return receipt;
      }
      const before = JSON.stringify(state.layout.items);
      const tabIds = await action(tx, state);
      if (JSON.stringify(state.layout.items) !== before) {
        state.layout.revision++;
        await this.#save(tx, ownerId, state.layout);
        mutation.bumpResource("tab-layout");
        mutation.bumpResource("tab");
        mutation.changeTabs(tabIds);
      }
      const result = { tabIds, layout: state.layout };
      if (state.insertedPage)
        mutationMeta.set(result, { replayed: false, insertedPage: state.insertedPage });
      const principal = await tx
        .selectFrom("principals")
        .select("id")
        .where("kind", "=", "user")
        .where("userId", "=", ownerId)
        .executeTakeFirstOrThrow(databaseOperationOptions());
      await tx
        .insertInto("commands")
        .values({
          id: createId("command"),
          requestedBy: ownerId,
          actorPrincipalId: principal.id,
          authoritySource: sql`'{"kind":"personal"}'::jsonb`,
          idempotencyKey: key,
          type,
          payload: sql`${JSON.stringify({ request, result })}::jsonb`,
          status: "succeeded",
          environmentId: null,
          threadId: null,
          runId: null,
          dispatcherId: null,
          lastError: null,
        })
        .execute(databaseOperationOptions());
      return result;
    });
  }
  open(
    input: TabWrite,
    key: string,
    authorize?: TabAuthorization,
    intent: unknown = input,
    membershipRevision?: number,
  ): Promise<TabMutation> {
    TabIdSchema.parse(input.id);
    TabOpenedBySchema.parse(input.openedBy);
    if (input.kind === "page" && input.id !== input.pageBinding?.surfaceId)
      failure("bad_request", "Page tabs retain their surface identity.");
    if (input.kind === "page") {
      restoreUrl.parse(input.url);
      if (input.pageBinding) PageBindingSchema.parse(input.pageBinding);
    }
    if (input.kind === "window") ComputerAppIdentitySchema.parse(input.windowApp);
    if (input.favicon) BrowserFaviconSchema.parse(input.favicon);
    return this.#mutate(
      input.ownerId,
      key,
      "tab.open",
      intent,
      authorize,
      async (tx, state) => {
        const { rows, layout } = state;
        if (input.kind === "page") {
          const session = input.pageBinding
            ? await this.#session(tx, input.pageBinding, input.ownerId)
            : null;
          if (input.openerTabId) {
            const opener = await this.get(input.ownerId, input.openerTabId, true, tx);
            if (opener?.pageBinding?.sessionId !== input.pageBinding?.sessionId)
              failure("conflict", "The popup opener changed browser.");
          }
          if (!session || ["closed", "failed"].includes(session.state))
            failure("conflict", "The browser session no longer admits new tabs.");
        }
        const held =
          rows.find((row) => row.id === input.id) ??
          (await this.singleton(input.ownerId, input, tx));
        // Only a newly claimed surface with unchanged membership cannot have closed.
        // Replayed opens, runtime descriptors and a close racing acquisition need the digest.
        const closedGuest =
          !held &&
          input.kind === "page" &&
          !input.profileId &&
          (!input.freshPage || membershipRevision !== layout.revision) &&
          (await this.closedGuestTabs(input.ownerId, [input.id], tx)).has(input.id);
        if (
          (held?.closedAt || closedGuest) &&
          membershipRevision !== undefined &&
          membershipRevision !== layout.revision
        )
          failure("conflict", "This tab was closed while its target was being acquired.");
        if (closedGuest) failure("not_found", "This Guest tab has closed.");
        if (held) {
          if (held.closedAt) {
            await tx
              .updateTable("personalTabs")
              .set({
                closedAt: null,
                closedPosition: null,
                generation: held.generation + 1,
                updatedAt: new Date(),
              })
              .where("id", "=", held.id)
              .execute(databaseOperationOptions());
            insert(layout, held.id, held.closedPosition);
          }
          return [held.id];
        }
        const values = {
          id: input.id,
          ownerId: input.ownerId,
          kind: input.kind,
          computerId: input.computerId,
          title:
            input.kind === "page" ? outsideName(input.title, 1024) : input.title.slice(0, 1024),
          openedBy: sql<TabOpenedBy>`${JSON.stringify(input.openedBy)}::jsonb`,
          url: input.url ?? null,
          profileId: input.profileId ?? null,
          profileName: input.profileName ?? null,
          pluginId: input.pluginId ?? null,
          windowId: input.windowId ?? null,
          windowApp: input.windowApp
            ? sql<ComputerAppIdentity>`${JSON.stringify(input.windowApp)}::jsonb`
            : null,
          pageBinding: input.pageBinding
            ? sql<PageBinding>`${JSON.stringify(input.pageBinding)}::jsonb`
            : null,
          favicon: input.favicon ?? null,
          iconRef:
            input.favicon && input.pageBinding
              ? tabIconRef(input.pageBinding.lineageId, input.favicon)
              : null,
          previewRef: null,
          previewWidth: null,
          previewHeight: null,
          openerTabId: input.openerTabId ?? null,
          closedPosition: null,
        };
        const insertTab = tx.insertInto("personalTabs").values(values);
        if (input.kind === "page")
          state.insertedPage = this.#parse(
            await insertTab.returningAll().executeTakeFirstOrThrow(databaseOperationOptions()),
          );
        else await insertTab.execute(databaseOperationOptions());
        if (input.openerTabId && tabLayoutIds(layout).includes(input.openerTabId)) {
          const opener = position(layout, input.openerTabId);
          insert(layout, input.id, opener);
        } else insert(layout, input.id);
        return [input.id];
      },
      input,
    );
  }
  close(
    ownerId: UserId,
    tabIds: TabId[],
    key: string,
    authorize?: TabAuthorization,
    canClose?: (row: TabRecord) => boolean,
  ): Promise<TabMutation> {
    z.array(TabIdSchema)
      .min(1)
      .max(tabsMaxPerMutation)
      .refine((ids) => new Set(ids).size === ids.length)
      .parse(tabIds);
    return this.#mutate(
      ownerId,
      key,
      "tab.close",
      { tabIds },
      authorize,
      async (tx, { rows, layout }) => {
        const open = rows.filter(
          (row) => !row.closedAt && tabIds.includes(row.id) && (!canClose || canClose(row)),
        );
        await this.#closeRows(tx, open, layout);
        return open.map((row) => row.id);
      },
      tabIds,
    );
  }
  reopen(
    ownerId: UserId,
    tabId: TabId | undefined,
    key: string,
    authorize?: TabAuthorization,
  ): Promise<TabMutation> {
    return this.#mutate(
      ownerId,
      key,
      "tab.reopen",
      { tabId: tabId ?? null },
      authorize,
      async (tx, { rows, layout }) => {
        const row = tabId
          ? rows.find((row) => row.id === tabId && !isGuestPageTab(row))
          : rows
              .filter((row) => row.closedAt && !isGuestPageTab(row))
              .sort(
                (a, b) => b.closedAt!.getTime() - a.closedAt!.getTime() || a.id.localeCompare(b.id),
              )[0];
        if (!row) failure("not_found", "There is no tab to reopen.");
        if (row.closedAt) {
          await tx
            .updateTable("personalTabs")
            .set({
              closedAt: null,
              closedPosition: null,
              updatedAt: new Date(),
              generation: row.generation + 1,
            })
            .where("id", "=", row.id)
            .execute(databaseOperationOptions());
          insert(layout, row.id, row.closedPosition);
        }
        return [row.id];
      },
      tabId ? [tabId] : "latest",
    );
  }
  organize(
    ownerId: UserId,
    input: TabOrganizeInput,
    key: string,
    authorize?: TabAuthorization,
    wire: TabOrganizeInput = input,
  ): Promise<TabMutation> {
    return this.#mutate(ownerId, key, "tab.organize", wire, authorize, async (_tx, { layout }) => {
      const ids = new Set(input.tabIds);
      if (!ids.size || ids.size !== input.tabIds.length || ids.size > tabsMaxPerMutation)
        failure("bad_request", "Supply unique tab IDs within the mutation limit.");
      if (input.tabIds.some((id) => !tabLayoutIds(layout).includes(id)))
        failure("not_found", "A tab is no longer open.");
      if (
        input.beforeTabId &&
        (ids.has(input.beforeTabId) || !tabLayoutIds(layout).includes(input.beforeTabId))
      )
        failure("conflict", "The destination tab is no longer a valid anchor.");
      const original = structuredClone(layout);
      const targetGroupId = input.group && "groupId" in input.group ? input.group.groupId : null;
      const target = targetGroupId
        ? layout.items.find((item) => item.kind === "group" && item.group.groupId === targetGroupId)
        : undefined;
      if (input.group && "groupId" in input.group && target?.kind !== "group")
        failure("not_found", "Tab group not found.");
      const anchorGroup = input.beforeTabId ? tabGroupOf(layout, input.beforeTabId) : null;
      const wholeGroup =
        target?.kind === "group" &&
        target.group.tabIds.length === ids.size &&
        target.group.tabIds.every((id) => ids.has(id));
      const outside =
        input.beforeTabId &&
        (target?.kind === "group" ? anchorGroup !== target.group.groupId : anchorGroup !== null);
      const creating = input.group !== null && "name" in input.group;
      // A group's place is named by its first member that is not moving.
      const rootBoundary =
        input.group === null &&
        layout.items.some(
          (item) =>
            item.kind === "group" &&
            item.group.tabIds.find((id) => !ids.has(id)) === input.beforeTabId,
        );
      if (outside && !creating && !wholeGroup && !rootBoundary)
        failure("conflict", "The anchor belongs to another destination.");
      removeIds(layout, ids);
      if (target?.kind === "group") {
        const current = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === target.group.groupId,
        )!;
        if (current.kind !== "group") failure("conflict", "The destination group changed.");
        if (wholeGroup && (outside || !input.beforeTabId)) {
          current.group.tabIds = [...input.tabIds];
          layout.items = layout.items.filter((item) => item !== current);
          const anchor = input.beforeTabId
            ? layout.items.findIndex((item) =>
                item.kind === "tab"
                  ? item.tabId === input.beforeTabId
                  : item.group.tabIds.includes(input.beforeTabId!),
              )
            : layout.items.length;
          layout.items.splice(anchor, 0, current);
        } else {
          const anchor = input.beforeTabId
            ? current.group.tabIds.indexOf(input.beforeTabId)
            : current.group.tabIds.length;
          current.group.tabIds.splice(anchor, 0, ...input.tabIds);
        }
      } else if (creating) {
        const group = TabGroupSchema.parse({
          ...input.group,
          groupId: `tgp_${randomUUID()}`,
          collapsed: false,
          tabIds: input.tabIds,
        });
        let anchor = layout.items.length;
        if (input.beforeTabId)
          anchor = layout.items.findIndex((item) =>
            item.kind === "tab"
              ? item.tabId === input.beforeTabId
              : item.group.tabIds.includes(input.beforeTabId!),
          );
        else {
          const first = original.items.findIndex((item) =>
            item.kind === "tab" ? ids.has(item.tabId) : item.group.tabIds.some((id) => ids.has(id)),
          );
          const preceding = original.items.slice(0, first);
          anchor = layout.items.filter((item) =>
            preceding.some((old) =>
              old.kind === "tab" && item.kind === "tab"
                ? old.tabId === item.tabId
                : old.kind === "group" &&
                  item.kind === "group" &&
                  old.group.groupId === item.group.groupId,
            ),
          ).length;
        }
        layout.items.splice(anchor, 0, { kind: "group", group });
      } else {
        const anchor = input.beforeTabId
          ? layout.items.findIndex((item) =>
              item.kind === "tab"
                ? item.tabId === input.beforeTabId
                : item.group.tabIds[0] === input.beforeTabId,
            )
          : layout.items.length;
        layout.items.splice(
          anchor,
          0,
          ...input.tabIds.map((tabId) => ({ kind: "tab" as const, tabId })),
        );
      }
      return input.tabIds;
    });
  }
  updateGroup(
    ownerId: UserId,
    input: TabGroupUpdateInput,
    key: string,
    authorize?: TabAuthorization,
  ) {
    return this.#mutate(
      ownerId,
      key,
      "tab.group.update",
      input,
      authorize,
      async (_tx, { layout }) => {
        const item = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === input.groupId,
        );
        if (item?.kind !== "group") failure("not_found", "Tab group not found.");
        item.group = TabGroupSchema.parse({ ...item.group, ...input });
        return item.group.tabIds;
      },
    );
  }
  /**
   * Closing a group, decided once here: the members the group has now close, and the group goes
   * once it has none left. A member that may not close keeps the group, with the members that
   * remain. A group already empty is removed. A single tab's close keeps its group (Undo needs it).
   */
  closeGroup(
    ownerId: UserId,
    groupId: TabGroupId,
    key: string,
    authorize?: TabAuthorization,
    canClose?: (row: TabRecord) => boolean,
    /**
     * The members the person was shown. The group closes only if it holds exactly these now: a
     * tab that left it or one that joined it since means it changed, and nothing closes. The card
     * said "close this group and its tabs"; that is what happens, or nothing.
     */
    only?: readonly TabId[],
  ): Promise<TabMutation> {
    return this.#mutate(
      ownerId,
      key,
      "tab.group.close",
      { groupId, ...(only ? { tabIds: [...only] } : {}) },
      authorize,
      async (tx, { rows, layout }) => {
        const item = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === groupId,
        );
        if (item?.kind !== "group") failure("not_found", "Tab group not found.");
        const members = new Set(item.group.tabIds);
        if (
          only &&
          (only.length !== members.size ||
            new Set(only).size !== members.size ||
            only.some((tabId) => !members.has(tabId)))
        )
          failure("conflict", "This group changed since you read it. Look at it again.");
        const shown = only ? new Set(only) : members;
        const open = rows.filter(
          (row) =>
            !row.closedAt &&
            members.has(row.id) &&
            shown.has(row.id) &&
            (!canClose || canClose(row)),
        );
        await this.#closeRows(tx, open, layout);
        const remaining = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === groupId,
        );
        if (remaining?.kind === "group" && remaining.group.tabIds.length === 0)
          layout.items = layout.items.filter((item) => item !== remaining);
        return open.map((row) => row.id);
      },
    );
  }
  deleteGroup(ownerId: UserId, groupId: TabGroupId, key: string, authorize?: TabAuthorization) {
    return this.#mutate(
      ownerId,
      key,
      "tab.group.delete",
      { groupId },
      authorize,
      async (_tx, { layout }) => {
        const index = layout.items.findIndex(
          (item) => item.kind === "group" && item.group.groupId === groupId,
        );
        const item = layout.items[index];
        if (item?.kind !== "group") failure("not_found", "Tab group not found.");
        layout.items.splice(
          index,
          1,
          ...item.group.tabIds.map((tabId) => ({ kind: "tab" as const, tabId })),
        );
        return item.group.tabIds;
      },
    );
  }
  /**
   * Marks retained tabs closed where the layout holds them, hard-deletes Guest page tabs so zero
   * URL/title/site/closed-tab row lingers in Postgres, then takes all closed tabs out of layout.
   */
  async #closeRows(tx: TabTransaction, open: readonly TabRecord[], layout: TabLayout) {
    if (!open.length) return;
    const guestIds: TabId[] = [];
    const retainedValues: RawBuilder<unknown>[] = [];
    for (const row of open) {
      if (isGuestPageTab(row)) {
        guestIds.push(row.id);
        continue;
      }
      retainedValues.push(
        sql`(${row.id}::text, ${JSON.stringify(position(layout, row.id))}::jsonb)`,
      );
    }
    if (retainedValues.length) {
      const now = new Date();
      // The closed tab lets go of its page in its own commit: no reopen, restore or bind ever
      // finds that page again, before or after a restart, awake or parked. A page no open row
      // binds is ended wherever the Home learns a session's pages.
      await sql`update personal_tabs t
        set closed_at = ${now},
            updated_at = ${now},
            generation = t.generation + 1,
            closed_position = v.closed_position,
            page_binding = null
        from (values ${sql.join(retainedValues)}) v(id, closed_position)
        where t.id = v.id`.execute(tx, databaseOperationOptions());
    }
    if (guestIds.length) {
      // #lock holds NO KEY UPDATE. Upgrade a batch in key order before deleting the rows.
      if (guestIds.length > 1)
        await tx
          .selectFrom("personalTabs")
          .select("id")
          .where("id", "in", guestIds)
          .orderBy("id")
          // FOR UPDATE: Guest rows are deleted below.
          .forUpdate()
          .execute(databaseOperationOptions());
      await tx
        .deleteFrom("personalTabs")
        .where("id", "in", guestIds)
        .execute(databaseOperationOptions());

      // The layout lock serializes registration for this owner. Expiry spans all owners,
      // so lock the existing digests for both the prune and the upsert in one order.
      const hashes = guestIds.map((id) => guestTabHash(open[0]!.ownerId, id));
      const existing = await tx
        .selectFrom("guestTabTombstones")
        .select("tabIdHash")
        .where((eb) =>
          eb.or([eb("expiresAt", "<=", sql<Date>`now()`), eb("tabIdHash", "in", hashes)]),
        )
        .orderBy("tabIdHash")
        // FOR UPDATE: Expired digests are deleted below.
        .forUpdate()
        .execute(databaseOperationOptions());
      if (existing.length)
        await tx
          .deleteFrom("guestTabTombstones")
          .where("expiresAt", "<=", sql<Date>`now()`)
          .execute(databaseOperationOptions());
      await tx
        .insertInto("guestTabTombstones")
        .values(
          hashes.map((tabIdHash) => ({
            tabIdHash,
            expiresAt: sql<Date>`now() + interval '7 days'`,
          })),
        )
        .onConflict((conflict) =>
          conflict
            .column("tabIdHash")
            .doUpdateSet({ expiresAt: sql<Date>`now() + interval '7 days'` }),
        )
        .execute(databaseOperationOptions());
    }
    removeIds(layout, new Set(open.map((row) => row.id)));
  }

  async closedGuestTabs(
    ownerId: UserId,
    ids: readonly TabId[],
    database: TabDatabase = this.database,
  ): Promise<Set<TabId>> {
    if (!ids.length) return new Set();
    const byHash = new Map(ids.map((id) => [guestTabHash(ownerId, id), id]));
    const matches = await database
      .selectFrom("guestTabTombstones")
      .select("tabIdHash")
      .where("tabIdHash", "in", [...byHash.keys()])
      .where("expiresAt", ">", sql<Date>`now()`)
      .execute(databaseOperationOptions());
    return new Set(matches.map(({ tabIdHash }) => byHash.get(tabIdHash)!));
  }

  /**
   * Declarative, idempotent registration/sync of locally-owned device page tabs into the shared
   * `TabLayout`. Never resurrects tabs already closed at a newer generation or tombstoned Guest
   * tab IDs; instead returns those IDs in `closeTabIds` so the device closes its stale copy.
   */
  async syncLocal(
    input: LocalTabSyncInput,
    key: string,
    commandType: "tab.registerLocal" | "tab.syncLocal" = "tab.syncLocal",
    authorize?: TabAuthorization,
    intent: unknown = input,
  ): Promise<LocalTabSyncMutation> {
    z.string().min(1).max(255).parse(key);
    for (const tab of input.tabs) TabIdSchema.parse(tab.tabId);
    for (const id of input.closedTabIds ?? []) TabIdSchema.parse(id);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const lockIds = [
        ...new Set([...input.tabs.map((tab) => tab.tabId), ...(input.closedTabIds ?? [])]),
      ];
      const state = await this.#lock(tx, input.ownerId, lockIds);
      // Hash request intent so Guest tab URLs/titles never linger in the `commands` ledger.
      const request = `sha256:${createHash("sha256").update(canonicalJson(intent)).digest("hex")}`;
      const replay = await tx
        .selectFrom("commands")
        .select(["type", "payload"])
        .where("requestedBy", "=", input.ownerId)
        .where("idempotencyKey", "=", key)
        .executeTakeFirst(databaseOperationOptions());
      const parsedReplay = replay ? localSyncReplaySchema.safeParse(replay.payload) : null;
      const matchingReplay =
        replay &&
        replay.type === commandType &&
        parsedReplay?.success &&
        parsedReplay.data.request === request
          ? parsedReplay.data.result
          : null;
      await authorize?.(tx, state.rows, state.layout, matchingReplay?.tabIds);
      if (replay) {
        if (!matchingReplay)
          failure("conflict", "This operation key was already used for another command.");
        const receipt: LocalTabSyncMutation = {
          tabIds: matchingReplay.tabIds,
          closedTabIds: matchingReplay.closedTabIds,
          closedGuestTabIds: matchingReplay.closedGuestTabIds,
          closeTabIds: matchingReplay.closeTabIds,
          layout: matchingReplay.layout,
        };
        mutationMeta.set(receipt, { replayed: true, currentLayout: state.layout });
        return receipt;
      }

      const beforeLayout = JSON.stringify(state.layout.items);
      const rowsById = new Map<TabId, TabRecord>(state.rows.map((row) => [row.id, row]));
      const layoutIds = new Set<TabId>(tabLayoutIds(state.layout));
      const closedInputSet = new Set(input.closedTabIds ?? []);
      const changedTabIds = new Set<TabId>();
      const closedTabIds: TabId[] = [];
      const closedGuestTabIds: TabId[] = [];
      const closeTabIds: TabId[] = [];
      const syncedTabIds: TabId[] = [];

      if (closedInputSet.size) {
        const toClose = state.rows.filter(
          (row) =>
            !row.closedAt &&
            row.kind === "page" &&
            row.computerId === input.computerId &&
            closedInputSet.has(row.id),
        );
        if (toClose.length) {
          await this.#closeRows(tx, toClose, state.layout);
          const closedNow = new Date();
          for (const row of toClose) {
            closedTabIds.push(row.id);
            changedTabIds.add(row.id);
            layoutIds.delete(row.id);
            if (isGuestPageTab(row)) {
              closedGuestTabIds.push(row.id);
              rowsById.delete(row.id);
            } else {
              rowsById.set(row.id, {
                ...row,
                closedAt: closedNow,
                generation: row.generation + 1,
                pageBinding: null,
              });
            }
          }
        }
      }

      const missingGuests = input.tabs.flatMap(({ tabId, profileId }) =>
        profileId === null &&
        !rowsById.has(tabId) &&
        !closedInputSet.has(tabId) &&
        !input.tombstonedTabIds?.has(tabId)
          ? [tabId]
          : [],
      );
      const closedGuests = await this.closedGuestTabs(input.ownerId, missingGuests, tx);
      const seenInBatch = new Set<TabId>();
      const updateValues: RawBuilder<unknown>[] = [];
      const insertValues: {
        id: TabId;
        ownerId: UserId;
        kind: "page";
        computerId: DeviceId;
        title: string;
        openedBy: RawBuilder<TabOpenedBy>;
        url: string;
        profileId: BrowserProfileId | null;
        profileName: string | null;
        pluginId: null;
        windowId: null;
        windowApp: null;
        pageBinding: null;
        favicon: null;
        iconRef: null;
        previewRef: null;
        previewWidth: null;
        previewHeight: null;
        openerTabId: TabId | null;
        closedPosition: null;
      }[] = [];
      const now = new Date();
      for (const entry of input.tabs) {
        if (closedInputSet.has(entry.tabId) || seenInBatch.has(entry.tabId)) continue;
        seenInBatch.add(entry.tabId);

        if (input.tombstonedTabIds?.has(entry.tabId) || closedGuests.has(entry.tabId)) {
          closeTabIds.push(entry.tabId);
          continue;
        }

        const existing = rowsById.get(entry.tabId);
        if (existing) {
          if (existing.closedAt !== null) {
            // Never resurrect a tab that is already closed on the Host.
            closeTabIds.push(entry.tabId);
            continue;
          }
          if (
            existing.kind !== "page" ||
            existing.computerId !== input.computerId ||
            existing.profileId !== entry.profileId
          ) {
            closeTabIds.push(entry.tabId);
            continue;
          }
          if (entry.generation !== undefined && existing.generation > entry.generation) {
            // Host already moved past this local incarnation (e.g. reopened to a newer generation).
            syncedTabIds.push(entry.tabId);
            continue;
          }
          const title = outsideName(entry.title, 1024);
          const url = storablePageUrl(entry.url) ? entry.url : (existing.url ?? "about:blank");
          const clearPreview = existing.previewRef !== null && existing.url !== url;
          if (
            existing.title !== title ||
            existing.url !== url ||
            existing.profileName !== entry.profileName ||
            clearPreview
          ) {
            updateValues.push(
              sql`(${entry.tabId}, ${title}, ${url}, ${entry.profileName}::text, ${clearPreview}::boolean)`,
            );
            changedTabIds.add(entry.tabId);
          }
          syncedTabIds.push(entry.tabId);
          continue;
        }

        const title = outsideName(entry.title, 1024);
        const url = storablePageUrl(entry.url) ? entry.url : "about:blank";
        insertValues.push({
          id: entry.tabId,
          ownerId: input.ownerId,
          kind: "page",
          computerId: input.computerId,
          title,
          openedBy: sql<TabOpenedBy>`${JSON.stringify("person")}::jsonb`,
          url,
          profileId: entry.profileId,
          profileName: entry.profileName,
          pluginId: null,
          windowId: null,
          windowApp: null,
          pageBinding: null,
          favicon: null,
          iconRef: null,
          previewRef: null,
          previewWidth: null,
          previewHeight: null,
          openerTabId: entry.openerTabId ?? null,
          closedPosition: null,
        });
        if (entry.afterTabId && layoutIds.has(entry.afterTabId)) {
          insertAfter(state.layout, entry.tabId, entry.afterTabId);
        } else if (entry.openerTabId && layoutIds.has(entry.openerTabId)) {
          insert(state.layout, entry.tabId, position(state.layout, entry.openerTabId));
        } else {
          insert(state.layout, entry.tabId);
        }
        layoutIds.add(entry.tabId);
        rowsById.set(entry.tabId, {
          id: entry.tabId,
          ownerId: input.ownerId,
          kind: "page",
          computerId: input.computerId,
          title,
          url,
          profileId: entry.profileId,
          profileName: entry.profileName,
          pluginId: null,
          windowId: null,
          windowApp: null,
          pageBinding: null,
          favicon: null,
          iconRef: null,
          previewRef: null,
          previewWidth: null,
          previewHeight: null,
          openerTabId: entry.openerTabId ?? null,
          openedBy: "person",
          generation: 1,
          createdAt: now,
          updatedAt: now,
          closedAt: null,
          closedPosition: null,
        });
        syncedTabIds.push(entry.tabId);
        changedTabIds.add(entry.tabId);
      }

      if (updateValues.length) {
        await sql`update personal_tabs t
          set title = v.title,
              url = v.url,
              profile_name = v.profile_name,
              preview_ref = case when v.clear_preview then null else t.preview_ref end,
              preview_width = case when v.clear_preview then null else t.preview_width end,
              preview_height = case when v.clear_preview then null else t.preview_height end,
              updated_at = ${now}
          from (values ${sql.join(updateValues)}) v(id, title, url, profile_name, clear_preview)
          where t.owner_id = ${input.ownerId} and t.id = v.id`.execute(
          tx,
          databaseOperationOptions(),
        );
      }
      if (insertValues.length) {
        await tx
          .insertInto("personalTabs")
          .values(insertValues)
          .execute(databaseOperationOptions());
      }

      const layoutChanged = JSON.stringify(state.layout.items) !== beforeLayout;
      if (layoutChanged) {
        state.layout.revision++;
        await this.#save(tx, input.ownerId, state.layout);
        mutation.bumpResource("tab-layout");
        mutation.bumpResource("tab");
        if (changedTabIds.size) mutation.changeTabs([...changedTabIds]);
      } else if (changedTabIds.size) {
        mutation.bumpResource("tab");
        mutation.changeTabs([...changedTabIds]);
      }

      const result: LocalTabSyncMutation = {
        tabIds: syncedTabIds,
        closedTabIds,
        closedGuestTabIds,
        closeTabIds,
        layout: state.layout,
      };
      mutationMeta.set(result, {
        replayed: false,
        changedTabIds: [...changedTabIds],
        layoutChanged,
      });
      // Pure no-op syncs write nothing to Postgres and skip commands-table bloat.
      if (
        commandType === "tab.syncLocal" &&
        !layoutChanged &&
        changedTabIds.size === 0 &&
        closedTabIds.length === 0 &&
        closeTabIds.length === 0
      ) {
        return result;
      }
      const principal = await tx
        .selectFrom("principals")
        .select("id")
        .where("kind", "=", "user")
        .where("userId", "=", input.ownerId)
        .executeTakeFirstOrThrow(databaseOperationOptions());
      await tx
        .insertInto("commands")
        .values({
          id: createId("command"),
          requestedBy: input.ownerId,
          actorPrincipalId: principal.id,
          authoritySource: sql`'{"kind":"personal"}'::jsonb`,
          idempotencyKey: key,
          type: commandType,
          payload: sql`${JSON.stringify({ request, result })}::jsonb`,
          status: "succeeded",
          environmentId: null,
          threadId: null,
          runId: null,
          dispatcherId: null,
          lastError: null,
        })
        .execute(databaseOperationOptions());
      return result;
    });
  }
  async #latest(tx: TabTransaction, binding: PageBinding, ownerId: UserId) {
    const latest = await tx
      .selectFrom("browserSessions")
      .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
      .select([
        "browserSessions.id",
        "browserSessions.origin",
        "browserSessions.opener",
        "browserSessions.state",
        "browserSessions.profileId",
        "browserProfiles.ownerId as profileOwnerId",
        "browserProfiles.archivedAt as profileArchivedAt",
      ])
      .where("browserSessions.tabGroupId", "=", binding.lineageId)
      .orderBy("browserSessions.createdAt", "desc")
      .orderBy("browserSessions.id", "desc")
      .executeTakeFirst(databaseOperationOptions());
    return latest?.id === binding.sessionId &&
      latest.origin !== "trigger" &&
      latest.opener?.kind !== "automation" &&
      (latest.profileId === null ||
        (latest.profileOwnerId === ownerId && latest.profileArchivedAt === null))
      ? latest
      : null;
  }
  async #session(tx: TabTransaction, binding: PageBinding, ownerId: UserId) {
    const session = await tx
      .selectFrom("browserSessions")
      .innerJoin("personalSettings as viewer", (join) => join.on("viewer.ownerId", "=", ownerId))
      .innerJoin("users as account", "account.id", "viewer.ownerId")
      .where("account.disabledAt", "is", null)
      .leftJoin("browserProfiles", "browserProfiles.id", "browserSessions.profileId")
      .select([
        "browserSessions.id",
        "browserSessions.origin",
        "browserSessions.opener",
        "browserSessions.state",
        "browserSessions.runnerId",
        "browserSessions.profileId",
        "browserProfiles.ownerId as profileOwnerId",
        "browserProfiles.archivedAt as profileArchivedAt",
      ])
      .where("browserSessions.id", "=", binding.sessionId)
      .where("browserSessions.tabGroupId", "=", binding.lineageId)
      .executeTakeFirst(databaseOperationOptions());
    if (
      !session ||
      session.origin === "trigger" ||
      session.opener?.kind === "automation" ||
      ["closed", "failed"].includes(session.state) ||
      (session.profileId !== null &&
        (session.profileOwnerId !== ownerId || session.profileArchivedAt !== null))
    )
      return null;
    return session;
  }
  async bindPage(
    ownerId: UserId,
    tabId: TabId,
    generation: number,
    previous: PageBinding | null,
    binding: PageBinding,
  ): Promise<TabRecord | null> {
    PageBindingSchema.parse(binding);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await this.#lock(tx, ownerId, [], [tabId]);
      if (!(await this.#latest(tx, binding, ownerId))) return null;
      const row = await this.get(ownerId, tabId, false, tx);
      if (
        !row ||
        row.kind !== "page" ||
        row.generation !== generation ||
        canonicalJson(row.pageBinding) !== canonicalJson(previous) ||
        tabId !== binding.surfaceId
      )
        return null;
      await tx
        .updateTable("personalTabs")
        .set({ pageBinding: sql`${JSON.stringify(binding)}::jsonb`, updatedAt: new Date() })
        .where("id", "=", tabId)
        .execute(databaseOperationOptions());
      mutation.bumpResource("tab");
      mutation.changeTabs([tabId]);
      // The row as this bind left it: the witness anything later acting on this binding checks.
      return await this.get(ownerId, tabId, false, tx);
    });
  }
  async updatePage(
    ownerId: UserId,
    tabId: TabId,
    generation: number,
    binding: PageBinding,
    descriptor: PageUpdate["descriptor"],
    restoring = false,
  ): Promise<boolean> {
    if (tabId !== binding.surfaceId) return false;
    const result = await this.updatePages(ownerId, [
      { generation, binding, descriptor, restoring },
    ]);
    return result.changed.length > 0;
  }

  /** One bounded, ordered set of descriptor changes from the same live browser. */
  async updatePages(ownerId: UserId, updates: readonly PageUpdate[]) {
    const first = updates[0]?.binding;
    if (!first || updates.length > pageDescriptorBatchLimit)
      failure("bad_request", "Invalid page update batch size.");
    const byId = new Map<TabId, PageUpdate>();
    for (const update of updates) {
      const { binding, descriptor } = update;
      PageBindingSchema.parse(binding);
      if (
        binding.sessionId !== first.sessionId ||
        binding.lineageId !== first.lineageId ||
        byId.has(binding.surfaceId)
      )
        failure("bad_request", "Invalid page update binding.");
      restoreUrl.parse(descriptor.url);
      if (descriptor.favicon) BrowserFaviconSchema.parse(descriptor.favicon);
      byId.set(binding.surfaceId, update);
    }
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      // Same lock order as membership. Existing tabs already have a layout.
      await tx
        .selectFrom("tabLayouts")
        .select("ownerId")
        .where("ownerId", "=", ownerId)
        .forNoKeyUpdate()
        .executeTakeFirst(databaseOperationOptions());
      const rows = await tx
        .selectFrom("personalTabs")
        .select(["id", "generation", "pageBinding", "title", "url", "iconRef", "previewRef"])
        .where("ownerId", "=", ownerId)
        .where("closedAt", "is", null)
        .where("id", "in", [...byId.keys()])
        .orderBy("id")
        .forNoKeyUpdate()
        .execute(databaseOperationOptions());
      const changed: TabId[] = [];
      const unmatched = new Set(byId.keys());
      const values = [];
      const session = await this.#session(tx, first, ownerId);
      for (const row of rows) {
        const { binding, generation, descriptor, restoring } = byId.get(row.id)!;
        if (
          Number(row.generation) !== generation ||
          canonicalJson(row.pageBinding) !== canonicalJson(binding)
        )
          continue;
        unmatched.delete(row.id);
        if (
          !session ||
          (restoring && descriptor.url === "about:blank" && row.url !== "about:blank")
        )
          continue;
        // The content hash lets a title change keep the icon entirely in Postgres.
        const icon = descriptor.favicon
          ? tabIconRef(binding.lineageId, descriptor.favicon)
          : descriptor.url === row.url
            ? row.iconRef
            : null;
        const clearPreview =
          row.previewRef !== null && (descriptor.documentChanged || row.url !== descriptor.url);
        // Keep an untitled load's old title until the document has loaded.
        const named = outsideName(descriptor.title, 1024);
        const title =
          named === "" && descriptor.loading && descriptor.url === row.url ? row.title : named;
        if (
          row.title === title &&
          row.url === descriptor.url &&
          row.iconRef === icon &&
          !clearPreview
        )
          continue;
        const favicon = icon === row.iconRef ? null : (descriptor.favicon ?? null);
        changed.push(row.id);
        values.push(
          sql`(${row.id}, ${title}, ${descriptor.url}, ${favicon}, ${icon}, ${clearPreview}::boolean)`,
        );
      }
      if (changed.length) {
        await sql`update personal_tabs t
          set title = v.title, url = v.url, icon_ref = v.icon_ref,
              favicon = case when v.icon_ref = t.icon_ref then t.favicon else v.favicon end,
              preview_ref = case when v.clear_preview then null else t.preview_ref end,
              preview_width = case when v.clear_preview then null else t.preview_width end,
              preview_height = case when v.clear_preview then null else t.preview_height end,
              updated_at = ${new Date()}
          from (values ${sql.join(values)}) v(id, title, url, favicon, icon_ref, clear_preview)
          where t.owner_id = ${ownerId} and t.id = v.id`.execute(tx, databaseOperationOptions());
        mutation.bumpResource("tab");
        mutation.changeTabs(changed);
      }
      return { changed, unmatched };
    });
  }

  async allowsPreview(
    ownerId: UserId,
    tabId: TabId,
    target: TabPreviewTarget = {},
  ): Promise<boolean> {
    TabIdSchema.parse(tabId);
    const [row] = await this.rows(ownerId, [tabId]);
    return !!row && allowsPreview(this.database, row, target);
  }
  async setPreview(
    ownerId: UserId,
    tabId: TabId,
    input: TabPreviewTarget & {
      readonly isCurrent?: () => boolean;
      readonly ref: string;
      readonly width: number;
      readonly height: number;
    },
  ): Promise<{ readonly updated: boolean; readonly previousRef: string | null }> {
    TabIdSchema.parse(tabId);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      // Navigation and preview updates take the same lock. A preflight check alone can race
      // a navigation that just cleared the pointer, even without a change of generation.
      const {
        rows: [row],
      } = await this.#lock(tx, ownerId, [], [tabId]);
      if (!row || !(await allowsPreview(tx, row, input)) || input.isCurrent?.() === false)
        return { updated: false, previousRef: null };
      if (
        row.previewRef === input.ref &&
        row.previewWidth === input.width &&
        row.previewHeight === input.height
      )
        return { updated: false, previousRef: null };
      const previousRef = row.previewRef;
      await tx
        .updateTable("personalTabs")
        .set({
          previewRef: input.ref,
          previewWidth: input.width,
          previewHeight: input.height,
          updatedAt: new Date(),
        })
        .where("id", "=", tabId)
        .execute(databaseOperationOptions());
      mutation.bumpResource("tab");
      mutation.changeTabs([tabId]);
      return { updated: true, previousRef };
    });
  }
  async clearPreview(ownerId: UserId, tabId: TabId): Promise<string | null> {
    TabIdSchema.parse(tabId);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await this.#lock(tx, ownerId, [], [tabId]);
      const row = await this.get(ownerId, tabId, true, tx);
      if (!row || row.previewRef === null) return null;
      const previousRef = row.previewRef;
      await tx
        .updateTable("personalTabs")
        .set({
          previewRef: null,
          previewWidth: null,
          previewHeight: null,
          updatedAt: new Date(),
        })
        .where("id", "=", tabId)
        .execute(databaseOperationOptions());
      mutation.bumpResource("tab");
      mutation.changeTabs([tabId]);
      return previousRef;
    });
  }
  async hasPreview(ownerId: UserId, tabId: TabId, ref: string): Promise<boolean> {
    return withPersonalReadTransaction(this.database, async (tx) => {
      const row = await tx
        .selectFrom("personalTabs")
        .select("id")
        .where("ownerId", "=", ownerId)
        .where("id", "=", tabId)
        .where("previewRef", "=", ref)
        .executeTakeFirst(databaseOperationOptions());
      return row !== undefined;
    });
  }
  /** Retire unverified browser pictures and return the references the startup sweep must keep. */
  async preparePreviewSweep(): Promise<
    readonly { readonly ownerId: UserId; readonly tabId: TabId; readonly ref: string }[]
  > {
    const eb = expressionBuilder<DatabaseSchema, "personalTabs">();
    const unchecked = eb.and([
      eb("kind", "=", "page"),
      sql<boolean>`preview_ref !~ ${`^${checkedPagePreviewPrefix}[A-Za-z0-9_-]{32}$`}`,
      eb.or([
        eb.and([
          eb("pageBinding", "is not", null),
          eb.or([
            eb("profileId", "is", null),
            eb("profileId", "not in", phoneProfiles(this.database)),
          ]),
        ]),
        // Closed and reopened browser tabs have already released their bindings.
        eb.and([eb("generation", ">", 1), eb("profileId", "not in", phoneProfiles(this.database))]),
      ]),
    ]);
    const rows = await this.database
      .selectFrom("personalTabs")
      .select(["ownerId", "id", "previewRef", unchecked.as("unchecked")])
      .where("previewRef", "is not", null)
      .execute(databaseOperationOptions());

    // Only an upgrade needs the sync lock. Recheck the same condition under that lock.
    if (rows.some((row) => row.unchecked)) {
      await commitPersonalMutation(this.database, async (tx, mutation) => {
        const cleared = await tx
          .updateTable("personalTabs")
          .set({ previewRef: null, previewWidth: null, previewHeight: null, updatedAt: new Date() })
          .where(unchecked)
          .returning("id")
          .execute(databaseOperationOptions());
        if (!cleared.length) return;
        mutation.bumpResource("tab");
        mutation.changeTabs(cleared.map(({ id }) => id));
      });
    }
    return rows.flatMap((row) =>
      row.previewRef && !row.unchecked
        ? [{ ownerId: row.ownerId, tabId: row.id, ref: row.previewRef }]
        : [],
    );
  }
  async ownerOf(tabId: TabId): Promise<UserId | null> {
    const row = await this.database
      .selectFrom("personalTabs")
      .select("ownerId")
      .where("id", "=", tabId)
      .where("closedAt", "is", null)
      .executeTakeFirst(databaseOperationOptions());
    return row?.ownerId ?? null;
  }
  /** Called inside the existing personal transaction, before a plugin is removed. */
  async removeTabs(tx: TabTransaction, pluginId: string): Promise<TabId[]> {
    return commitPersonalMutation(tx, async (tx, mutation) => {
      const owned = await tx
        .selectFrom("personalTabs")
        .select(["id", "ownerId"])
        .where("pluginId", "=", pluginId)
        .execute(databaseOperationOptions());
      for (const ownerId of [...new Set(owned.map((row) => row.ownerId))].sort()) {
        const ids = owned.filter((row) => row.ownerId === ownerId).map((row) => row.id);
        const { layout } = await this.#lock(tx, ownerId, ids);
        removeIds(layout, new Set(ids));
        await tx
          .deleteFrom("personalTabs")
          .where("ownerId", "=", ownerId)
          .where("id", "in", ids)
          .execute(databaseOperationOptions());
        layout.revision++;
        await this.#save(tx, ownerId, layout);
      }
      if (owned.length) {
        mutation.bumpResource("tab");
        mutation.bumpResource("tab-layout");
        mutation.changeTabs(owned.map((row) => row.id));
      }
      return owned.map((row) => row.id);
    });
  }
}

/**
 * Retires every tab belonging to `profileId` for `ownerId` inside the profile-deletion
 * transaction, stripping them from `tab_layouts` and dropping any tab group that becomes empty as
 * a result (preserving non-empty mixed groups and unrelated groups).
 */
export async function removeProfileTabs(
  tx: TabTransaction,
  ownerId: UserId,
  profileId: BrowserProfileId,
): Promise<TabId[]> {
  return commitPersonalMutation(tx, async (tx, mutation) => {
    const matched = await tx
      .selectFrom("personalTabs")
      .select("id")
      .where("ownerId", "=", ownerId)
      .where("profileId", "=", profileId)
      .orderBy("id")
      .execute(databaseOperationOptions());
    if (!matched.length) return [];
    const ids = matched.map((row) => row.id);
    const removedSet = new Set(ids);
    const stored = await tx
      .selectFrom("tabLayouts")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .forNoKeyUpdate()
      .executeTakeFirst(databaseOperationOptions());
    await tx
      .selectFrom("personalTabs")
      .select("id")
      .where("ownerId", "=", ownerId)
      .where((eb) => eb.or([eb("closedAt", "is", null), eb("id", "in", ids)]))
      .orderBy("id")
      // FOR UPDATE: The profile's tabs are deleted below; lock keys in deterministic order.
      .forUpdate()
      .execute(databaseOperationOptions());
    await tx
      .deleteFrom("personalTabs")
      .where("ownerId", "=", ownerId)
      .where("id", "in", ids)
      .execute(databaseOperationOptions());
    if (stored) {
      const layout = TabLayoutSchema.parse({
        revision: Number(stored.revision),
        items: stored.items,
      });
      const before = JSON.stringify(layout.items);
      layout.items = layout.items.flatMap<TabLayout["items"][number]>((item) => {
        if (item.kind === "tab") return removedSet.has(item.tabId) ? [] : [item];
        if (!item.group.tabIds.some((id) => removedSet.has(id))) return [item];
        const remaining = item.group.tabIds.filter((id) => !removedSet.has(id));
        return remaining.length
          ? [{ kind: "group" as const, group: { ...item.group, tabIds: remaining } }]
          : [];
      });
      if (JSON.stringify(layout.items) !== before) {
        layout.revision++;
        TabLayoutSchema.parse(layout);
        await tx
          .updateTable("tabLayouts")
          .set({
            revision: layout.revision,
            items: sql`${JSON.stringify(layout.items)}::jsonb`,
          })
          .where("ownerId", "=", ownerId)
          .execute(databaseOperationOptions());
        mutation.bumpResource("tab-layout");
      }
    }
    mutation.bumpResource("tab");
    mutation.changeTabs(ids);
    return ids;
  });
}
