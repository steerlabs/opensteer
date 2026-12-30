import {
  type HostedHint,
  BrowserHistoryUrlSchema,
  hostedTabId,
  hostedFavicon,
  browserPageSite,
} from "@opensteer/protocol";
import { operationPage } from "./agent-operation-view.js";
import { BrowserHistoryStore } from "./browser-history-store.js";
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
  guestTabPinWords,
  organizedTabs,
  pinnedTabIds,
  pinsLead,
  tabGroupsMaxPerOwner,
  tabLayoutIds,
  tabPosition,
  tabsMaxPerMutation,
  tabsMaxPerOwner,
  withOpenedTab,
  withTab,
  withTabAfter,
  withoutTabs,
  type AgentConnectionId,
  type BrowserProfileId,
  type BrowserSessionId,
  type DeviceId,
  type PageBinding,
  type RunnerId,
  type TabArrangement,
  type TabGroupId,
  type TabId,
  type TabLayout,
  type TabOpenedBy,
  type TabTarget,
  type ComputerAppIdentity,
  type UserId,
} from "@opensteer/core";
import { BrowserFaviconSchema } from "@opensteer/protocol";
import type {
  TabGroupUpdateInput,
  TabRegisterLocalInput,
  TabSyncLocalInput,
} from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { createHash } from "node:crypto";
import {
  expressionBuilder,
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type RawBuilder,
  type Selectable,
  type SqlBool,
  type Transaction,
} from "kysely";
import { z } from "zod";
import type { DatabaseSchema } from "./schema.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import { databaseOperationOptions } from "./operation-budget.js";
import { jsonValue, principalIdForUser } from "./store-primitives.js";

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
/** A page the browser has, as it reports it, bound to the session it runs in. */
export type PageWrite = Omit<TabWrite, "freshPage"> & {
  readonly kind: "page";
  readonly pageBinding: PageBinding;
};
export type TabAuthorization<Result = void> = (
  tx: TabTransaction,
  rows: readonly TabRecord[],
  layout: TabLayout,
  replayedTabIds?: readonly TabId[],
) => Promise<Result>;
export interface TabMutation {
  tabIds: TabId[];
  /** The tab list as it stands: after this change, or now when a retry is answered. */
  layout: TabLayout;
  replayed?: boolean;
}
export interface TabGroupCloseMutation extends TabMutation {
  /** The members that stayed, and so kept their group; empty once the group has gone. */
  keptTabIds: TabId[];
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
  readonly closedTabs?: TabSyncLocalInput["closedTabs"];
  readonly tombstonedTabIds?: ReadonlySet<TabId>;
}
export interface LocalTabSyncMutation {
  readonly tabIds: TabId[];
  readonly closedTabIds: TabId[];
  readonly closedGuestTabIds: TabId[];
  readonly closeTabIds: TabId[];
  readonly staleTabIds?: readonly TabId[];
  readonly layout: TabLayout;
  readonly replayed?: boolean;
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
  /** Tabs whose rows changed with no change to the layout. */
  changedTabIds?: TabId[];
}
interface TabMutationMeta {
  readonly replayed: boolean;
  readonly changedTabIds?: readonly TabId[];
  readonly layoutChanged?: boolean;
  /** The row this transaction inserted, never a replay's historical generation. */
  readonly insertedPage?: TabRecord;
}
const mutationMeta = new WeakMap<TabMutation | LocalTabSyncMutation, TabMutationMeta>();
/** Local commit witnesses stay out of the serialized command receipt. */
export function tabMutationMeta(mutation: TabMutation | LocalTabSyncMutation): TabMutationMeta {
  return mutationMeta.get(mutation) ?? { replayed: mutation.replayed === true };
}

export interface AgentTabActivity {
  readonly connectionId: AgentConnectionId;
  readonly reason?: string | undefined;
}

/**
 * What a caller asked of the tabs, under the key its retries carry. `asked` is the request as it
 * was made, and nothing the Home looked up or the browser showed: those change between a request
 * and its retry, which would then read as another request.
 */
interface TabRequest {
  readonly agent?: AgentTabActivity | undefined;
  readonly key: string;
  readonly type: string;
  readonly asked: unknown;
}
/** What a request's retry is answered from: ids alone, never what a tab showed. */
const requestResultSchema = z.object({ tabIds: z.array(TabIdSchema) });
const groupCloseResultSchema = requestResultSchema.extend({ keptTabIds: z.array(TabIdSchema) });
const localSyncResultSchema = requestResultSchema.extend({
  closedTabIds: z.array(TabIdSchema),
  closedGuestTabIds: z.array(TabIdSchema),
  closeTabIds: z.array(TabIdSchema),
});
/** The request's digest: an address or title in it never lingers in the `commands` ledger. */
function requestDigest({ asked }: TabRequest): string {
  return `sha256:${createHash("sha256").update(canonicalJson(asked)).digest("hex")}`;
}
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
/** Says nothing of what this attempt did: a page may have opened before the store was asked. */
function keyAlreadyUsed(): never {
  failure("conflict", "This operation key was already used for another command.");
}
export function tabIconRef(lineageId: BrowserSessionId, favicon: string): string {
  return createHash("sha256").update(lineageId).update("\0").update(favicon).digest("base64url");
}

function isDoorAddress(url: string) {
  try {
    const u = new URL(url);
    return u.searchParams.has("door") || /^\/s\/[^/]+\/source\//.test(u.pathname);
  } catch {
    return false;
  }
}

function checkTabWrite(input: TabWrite): void {
  TabIdSchema.parse(input.id);
  TabOpenedBySchema.parse(input.openedBy);
  if (input.kind === "page") {
    if (input.id !== input.pageBinding?.surfaceId)
      failure("bad_request", "Page tabs retain their surface identity.");
    restoreUrl.parse(input.url);
    PageBindingSchema.parse(input.pageBinding);
  }
  if (input.kind === "window") ComputerAppIdentitySchema.parse(input.windowApp);
  if (input.favicon) BrowserFaviconSchema.parse(input.favicon);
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
  /** `resourceTabGroups` for a whole page: a group is read once, not compared with each tab. */
  async resourcePageGroups(database: TabDatabase, ownerId: UserId, ids: readonly TabId[]) {
    const groups = new Map<TabId, TabGroupId>();
    if (!ids.length) return groups;
    const page = new Set(ids);
    const { rows } = await sql<{ groupId: TabGroupId; tabIds: TabId[] | null }>`
      select item->'group'->>'groupId' as group_id, item->'group'->'tabIds' as tab_ids
      from tab_layouts l
      cross join lateral jsonb_array_elements(l.items) entries(item)
      where l.owner_id = ${ownerId} and item->>'kind' = 'group'
        and item->'group'->'tabIds' <> '[]'
    `.execute(database);
    for (const { groupId, tabIds } of rows)
      if (Array.isArray(tabIds)) for (const id of tabIds) if (page.has(id)) groups.set(id, groupId);
    return groups;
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
    includeClosed: TabId[] | "latest" | { consume: TabId } = [],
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
    const consume = includeClosed !== "latest" && !Array.isArray(includeClosed);
    const closed = consume ? [includeClosed.consume] : includeClosed;
    const inventory = tx
      .selectFrom("personalTabs")
      .select(inventoryColumns)
      .select(sql<null>`null`.as("favicon"))
      .where("ownerId", "=", ownerId)
      .where((eb) =>
        onlyTabIds
          ? eb("id", "in", onlyTabIds)
          : eb.or([
              eb("closedAt", "is", null),
              ...(closed === "latest"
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
                : closed.length
                  ? [eb("id", "in", closed)]
                  : []),
            ]),
      )
      .orderBy("id");
    // Lock the inventory in one ordered pass before locking the bindings.
    // FOR UPDATE: a hosted restore deletes its closed row.
    const rows = await (consume ? inventory.forUpdate() : inventory.forNoKeyUpdate()).execute(
      databaseOperationOptions(),
    );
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
      new Set(groups).size !== groups.length ||
      !pinsLead(layout.items)
    )
      failure("conflict", "The tab layout does not match open membership.");
    TabLayoutSchema.parse(layout);
    await tx
      .updateTable("tabLayouts")
      .set({ revision: layout.revision, items: sql`${JSON.stringify(layout.items)}::jsonb` })
      .where("ownerId", "=", ownerId)
      .execute(databaseOperationOptions());
  }
  /**
   * A request's first answer, for its retry: undefined when the key is new, and refused when the
   * key named another request.
   */
  async #replay<Result>(
    tx: TabTransaction,
    ownerId: UserId,
    request: TabRequest,
    schema: z.ZodType<Result>,
  ): Promise<{ readonly result?: Result } | undefined> {
    const command = await tx
      .selectFrom("commands")
      .select(["type", "payload"])
      .where("requestedBy", "=", ownerId)
      .where("idempotencyKey", "=", request.key)
      .executeTakeFirst(databaseOperationOptions());
    if (!command) return undefined;
    const receipt = z.object({ request: z.string(), result: schema }).safeParse(command.payload);
    return command.type === request.type &&
      receipt.success &&
      receipt.data.request === requestDigest(request)
      ? { result: receipt.data.result }
      : {};
  }
  async #remember(
    tx: TabTransaction,
    ownerId: UserId,
    request: TabRequest,
    result: { tabIds: TabId[] },
  ): Promise<void> {
    // Tab tools use the tab receipt, not a direct operation. Keep a saved page's
    // name beside the receipt, never in the result returned on replay.
    const tabId = result.tabIds.length === 1 ? result.tabIds[0] : undefined;
    const tab =
      request.agent && tabId
        ? await tx
            .selectFrom("personalTabs")
            .select(["id", "url", "title", "profileName"])
            .where("id", "=", tabId)
            .where("ownerId", "=", ownerId)
            .where("kind", "=", "page")
            .where("profileId", "is not", null)
            .executeTakeFirst(databaseOperationOptions())
        : undefined;
    const resultSummary = request.agent
      ? {
          ...(tab ? { page: operationPage(tab), profileName: tab.profileName } : {}),
          agentReason: request.agent.reason,
        }
      : undefined;
    await tx
      .insertInto("commands")
      .values({
        id: createId("command"),
        requestedBy: ownerId,
        actorPrincipalId: await principalIdForUser(tx, ownerId),
        authoritySource: jsonValue({
          kind: "personal",
          ...(request.agent ? { callerKey: `connection:${request.agent.connectionId}` } : {}),
        }),
        idempotencyKey: request.key,
        type: request.type,
        payload: jsonValue({ request: requestDigest(request), result, resultSummary }),
        status: "succeeded",
        environmentId: null,
        threadId: null,
        runId: null,
        dispatcherId: null,
        lastError: null,
      })
      .execute(databaseOperationOptions());
  }
  /** Makes one change under the held layout, saves the list if it moved, and tells who follows it. */
  async #commit<Result extends { tabIds: TabId[] }>(
    tx: TabTransaction,
    mutation: PersonalMutation,
    ownerId: UserId,
    state: TabMutationState,
    change: () => Promise<Result>,
  ): Promise<Result> {
    const before = JSON.stringify(state.layout.items);
    const result = await change();
    if (JSON.stringify(state.layout.items) !== before) {
      state.layout.revision++;
      await this.#save(tx, ownerId, state.layout);
      mutation.bumpResource("tab-layout");
      mutation.bumpResource("tab");
      mutation.changeTabs(result.tabIds);
    }
    if (state.changedTabIds?.length) {
      mutation.bumpResource("tab");
      mutation.changeTabs(state.changedTabIds);
    }
    return result;
  }
  /** One request to change the tabs: done once, and its retries answered as the first was. */
  async #request<Result extends { tabIds: TabId[] }>(
    ownerId: UserId,
    request: TabRequest,
    authorize: TabAuthorization | undefined,
    schema: z.ZodType<Result>,
    action: (tx: TabTransaction, state: TabMutationState) => Promise<Result>,
    includeClosed: TabId[] | "latest" | ((tx: TabTransaction) => Promise<TabId[]>) = [],
  ): Promise<Result & { layout: TabLayout }> {
    z.string().min(1).max(255).parse(request.key);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const state: TabMutationState = await this.#lock(
        tx,
        ownerId,
        typeof includeClosed === "function" ? await includeClosed(tx) : includeClosed,
      );
      const earlier = await this.#replay(tx, ownerId, request, schema);
      await authorize?.(tx, state.rows, state.layout, earlier?.result?.tabIds);
      if (earlier) {
        if (!earlier.result) keyAlreadyUsed();
        const answer = { ...earlier.result, layout: state.layout };
        mutationMeta.set(answer, { replayed: true });
        return answer;
      }
      const result = await this.#commit(tx, mutation, ownerId, state, () => action(tx, state));
      await this.#remember(tx, ownerId, request, result);
      const answer = { ...result, layout: state.layout };
      if (state.insertedPage)
        mutationMeta.set(answer, { replayed: false, insertedPage: state.insertedPage });
      return answer;
    });
  }
  /** A tab a request opened, or found already there. `target` is what it asked to open. */
  open(
    input: TabWrite,
    key: string,
    target: TabTarget,
    authorize?: TabAuthorization,
    membershipRevision?: number,
    agent?: AgentTabActivity,
  ): Promise<TabMutation> {
    checkTabWrite(input);
    return this.#request(
      input.ownerId,
      { key, type: "tab.open", asked: target, agent },
      authorize,
      requestResultSchema,
      async (tx, state) => {
        const { rows, layout } = state;
        if (input.kind === "page") await this.#requirePageSession(tx, input);
        const held =
          rows.find((row) => row.id === input.id) ??
          (await this.singleton(input.ownerId, input, tx));
        // Only a newly claimed surface with unchanged membership cannot have closed.
        // Replayed opens and a close racing acquisition need the digest.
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
            layout.items = withTab(layout.items, held.id, held.closedPosition);
          }
          return { tabIds: [held.id] };
        }
        await this.#insert(tx, state, input);
        return { tabIds: [input.id] };
      },
      async (tx) => {
        const singleton = await this.singleton(input.ownerId, input, tx);
        return [input.id, ...(singleton ? [singleton.id] : [])];
      },
    );
  }
  /**
   * A page the browser has. The browser reports it, nobody asks for it, so it takes no key and
   * leaves no receipt: its tab is its one record, and a page reported again is the tab it already
   * has, whatever the page shows by now. That tab is returned as it stands. A closed one is never
   * opened again by a report, and a Guest page whose tab closed has none (null).
   */
  recordPage(input: PageWrite, authorize?: TabAuthorization): Promise<TabRecord | null> {
    checkTabWrite(input);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const state: TabMutationState = await this.#lock(tx, input.ownerId, [input.id]);
      await authorize?.(tx, state.rows, state.layout);
      if (state.rows.some((row) => row.id === input.id))
        return this.get(input.ownerId, input.id, true, tx);
      if (
        isGuestPageTab({ kind: input.kind, profileId: input.profileId ?? null }) &&
        (await this.closedGuestTabs(input.ownerId, [input.id], tx)).has(input.id)
      )
        return null;
      await this.#requirePageSession(tx, input);
      await this.#commit(tx, mutation, input.ownerId, state, async () => {
        await this.#insert(tx, state, input);
        return { tabIds: [input.id] };
      });
      return state.insertedPage!;
    });
  }
  async #requirePageSession(tx: TabTransaction, input: TabWrite): Promise<void> {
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
  async #insert(tx: TabTransaction, state: TabMutationState, input: TabWrite): Promise<void> {
    const { layout } = state;
    const values = {
      id: input.id,
      ownerId: input.ownerId,
      kind: input.kind,
      computerId: input.computerId,
      title: input.kind === "page" ? outsideName(input.title, 1024) : input.title.slice(0, 1024),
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
    layout.items =
      input.openerTabId && tabLayoutIds(layout).includes(input.openerTabId)
        ? withOpenedTab(layout.items, input.id, input.openerTabId)
        : withTab(layout.items, input.id);
  }
  close(
    ownerId: UserId,
    tabIds: TabId[],
    key: string,
    authorize?: TabAuthorization,
    canClose?: (row: TabRecord) => boolean,
    agent?: AgentTabActivity,
  ): Promise<TabMutation> {
    z.array(TabIdSchema)
      .min(1)
      .max(tabsMaxPerMutation)
      .refine((ids) => new Set(ids).size === ids.length)
      .parse(tabIds);
    return this.#request(
      ownerId,
      { key, type: "tab.close", asked: { tabIds }, agent },
      authorize,
      requestResultSchema,
      async (tx, { rows, layout }) => {
        const open = rows.filter(
          (row) => !row.closedAt && tabIds.includes(row.id) && (!canClose || canClose(row)),
        );
        await this.#closeRows(tx, open, layout);
        return { tabIds: open.map((row) => row.id) };
      },
      tabIds,
    );
  }
  /**
   * A page that ended without the person closing its tab: the site closed it, or an agent's
   * browser did. Its tab closes with it, unless it is pinned. A pinned tab outlives its page: it
   * lets go of it and stays, asleep, to load its address again when it is next opened. Reported,
   * as `recordPage`'s is: a page that ended twice ended once. Answers whether the tab closed.
   */
  pageEnded(
    ownerId: UserId,
    tabId: TabId,
    authorize: TabAuthorization,
    canClose?: (row: TabRecord) => boolean,
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const state: TabMutationState = await this.#lock(tx, ownerId, [tabId]);
      await authorize(tx, state.rows, state.layout);
      const row = state.rows.find((row) => row.id === tabId && !row.closedAt);
      if (!row || (canClose && !canClose(row))) return false;
      const closes = !pinnedTabIds(state.layout).includes(tabId);
      await this.#commit(tx, mutation, ownerId, state, async () => {
        if (closes) {
          await this.#closeRows(tx, [row], state.layout);
          return { tabIds: [tabId] };
        }
        await this.#releasePage(tx, row);
        state.changedTabIds = [tabId];
        return { tabIds: [] };
      });
      return closes;
    });
  }
  async #releasePage(tx: TabTransaction, row: TabRecord) {
    await tx
      .updateTable("personalTabs")
      .set({ pageBinding: null, generation: row.generation + 1, updatedAt: new Date() })
      .where("id", "=", row.id)
      .execute(databaseOperationOptions());
  }
  /** Whether the person has this tab pinned now. */
  async isPinned(ownerId: UserId, tabId: TabId): Promise<boolean> {
    const { entries } = await this.resourceLayout(this.database, ownerId, {
      after: 0,
      id: tabId,
      limit: 1,
    });
    return pinnedTabIds({ items: entries.map(({ item }) => item) }).includes(tabId);
  }
  reopen(
    ownerId: UserId,
    tabId: TabId | undefined,
    key: string,
    authorize?: TabAuthorization,
  ): Promise<TabMutation> {
    return this.#request(
      ownerId,
      { key, type: "tab.reopen", asked: { tabId: tabId ?? null } },
      authorize,
      requestResultSchema,
      async (tx, { rows, layout }) => {
        const row = tabId
          ? rows.find((row) => row.id === tabId && !isGuestPageTab(row))
          : rows
              .filter((row) => row.closedAt && !isGuestPageTab(row))
              .sort(
                (a, b) => b.closedAt!.getTime() - a.closedAt!.getTime() || a.id.localeCompare(b.id),
              )[0];
        if (!row) failure("not_found", "There is no tab to reopen.");
        if (
          row.closedAt &&
          row.id.startsWith("hbt:") &&
          (await tx
            .selectFrom("hostedBrowserTabs")
            .select("tabId")
            .where("tabId", "=", row.id)
            .where("ownerId", "=", ownerId)
            .where("closed", "=", true)
            .executeTakeFirst())
        )
          return { tabIds: [row.id] };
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
          layout.items = withTab(layout.items, row.id, row.closedPosition);
        }
        return { tabIds: [row.id] };
      },
      tabId ? [tabId] : "latest",
    );
  }
  /** Moves, groups, pins and unpins tabs; `organizedTabs` holds the rules. */
  organize(
    ownerId: UserId,
    input: TabArrangement,
    key: string,
    authorize?: TabAuthorization,
  ): Promise<TabMutation> {
    return this.#request(
      ownerId,
      { key, type: "tab.organize", asked: input },
      authorize,
      requestResultSchema,
      async (_tx, { rows, layout }) => {
        if (input.tabIds.length > tabsMaxPerMutation)
          failure("bad_request", "Supply unique tab IDs within the mutation limit.");
        // A Guest tab leaves nothing behind when it closes, so it has no place to be kept in.
        if (
          input.pinned &&
          rows.some((row) => input.tabIds.includes(row.id) && isGuestPageTab(row))
        )
          failure("bad_request", guestTabPinWords);
        layout.items = organizedTabs(layout.items, input);
        return { tabIds: [...input.tabIds] };
      },
    );
  }
  updateGroup(
    ownerId: UserId,
    input: TabGroupUpdateInput,
    key: string,
    authorize?: TabAuthorization,
  ): Promise<TabMutation> {
    return this.#request(
      ownerId,
      { key, type: "tab.group.update", asked: input },
      authorize,
      requestResultSchema,
      async (_tx, { layout }) => {
        const item = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === input.groupId,
        );
        if (item?.kind !== "group") failure("not_found", "Tab group not found.");
        item.group = TabGroupSchema.parse({ ...item.group, ...input });
        return { tabIds: item.group.tabIds };
      },
    );
  }
  /**
   * Closing a group, decided once here: the members the group has now close, and the group goes
   * once it has none left. A member that may not close keeps the group, with the members that
   * remain. A group already empty is removed. A single tab's close keeps its group (Undo needs it).
   */
  async closeGroup(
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
    confirmHosted?: (members: readonly TabId[]) => Promise<ReadonlySet<TabId>>,
  ): Promise<TabGroupCloseMutation> {
    const request = {
      key,
      type: "tab.group.close",
      asked: { groupId, ...(only ? { tabIds: [...only] } : {}) },
    };
    const group = (layout: TabLayout) =>
      layout.items.find((item) => item.kind === "group" && item.group.groupId === groupId);
    const admit = (layout: TabLayout) => {
      const item = group(layout);
      if (item?.kind !== "group") failure("not_found", "Tab group not found.");
      const members = new Set(item.group.tabIds);
      if (
        only &&
        (only.length !== members.size ||
          new Set(only).size !== members.size ||
          only.some((tabId) => !members.has(tabId)))
      )
        failure("conflict", "This group changed since you read it. Look at it again.");
      return members;
    };
    // Admit the entire command, including its replay key, before a guest
    // can lose a page. The guest refreshes this same catalog during close,
    // so it must never run inside the layout transaction.
    let admitted: ReadonlySet<TabId> | undefined;
    let confirmed: ReadonlySet<TabId> | undefined;
    if (confirmHosted) {
      z.string().min(1).max(255).parse(key);
      const plan = await commitPersonalMutation(this.database, async (tx) => {
        const { rows, layout } = await this.#lock(tx, ownerId);
        const earlier = await this.#replay(tx, ownerId, request, groupCloseResultSchema);
        await authorize?.(tx, rows, layout, earlier?.result?.tabIds);
        if (earlier) {
          if (!earlier.result) keyAlreadyUsed();
          const answer = { ...earlier.result, layout };
          mutationMeta.set(answer, { replayed: true });
          return { answer };
        }
        const members = admit(layout);
        return {
          members,
          hosted: rows
            .filter(
              (row) =>
                members.has(row.id) && row.id.startsWith("hbt:") && (!canClose || canClose(row)),
            )
            .map((row) => row.id),
        };
      });
      if (plan.answer) return plan.answer;
      admitted = plan.members;
      confirmed = await confirmHosted(plan.hosted);
    }
    return this.#request(
      ownerId,
      request,
      admitted ? undefined : authorize,
      groupCloseResultSchema,
      async (tx, { rows, layout }) => {
        // The accepted set is immutable. Concurrent joiners never close,
        // and a guest observation of our own close cannot reject it retroactively.
        const item = group(layout);
        const members = admitted ?? admit(layout);
        const current = new Set(item?.kind === "group" ? item.group.tabIds : []);
        const open = rows.filter(
          (row) =>
            !row.closedAt &&
            members.has(row.id) &&
            (confirmed && row.id.startsWith("hbt:")
              ? confirmed.has(row.id)
              : current.has(row.id)) &&
            (!canClose || canClose(row)),
        );
        await this.#closeRows(tx, open, layout);
        const remaining = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === groupId,
        );
        const keptTabIds = remaining?.kind === "group" ? remaining.group.tabIds : [];
        if (!keptTabIds.length) layout.items = layout.items.filter((item) => item !== remaining);
        const tabIds = new Set(open.map((row) => row.id));
        for (const id of confirmed ?? []) tabIds.add(id);
        return { tabIds: [...tabIds], keptTabIds };
      },
    );
  }
  deleteGroup(
    ownerId: UserId,
    groupId: TabGroupId,
    key: string,
    authorize?: TabAuthorization,
  ): Promise<TabMutation> {
    return this.#request(
      ownerId,
      { key, type: "tab.group.delete", asked: { groupId } },
      authorize,
      requestResultSchema,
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
        return { tabIds: item.group.tabIds };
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
        sql`(${row.id}::text, ${JSON.stringify(tabPosition(layout.items, row.id))}::jsonb)`,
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
    }

    // A mixed close must finish deleting Guest rows before touching hosted
    // bindings. Take multiple bindings in the same key order as syncHosted.
    const hosted = open.filter((r) => r.id.startsWith("hbt:")).map((r) => r.id);
    if (hosted.length) {
      if (hosted.length > 1)
        await tx
          .selectFrom("hostedBrowserTabs")
          .select("tabId")
          .where("tabId", "in", hosted)
          .orderBy("browserId")
          .orderBy("guestId")
          .forNoKeyUpdate()
          .execute(databaseOperationOptions());
      await tx
        .updateTable("hostedBrowserTabs")
        .set({ closed: true })
        .where("tabId", "in", hosted)
        .execute(databaseOperationOptions());
    }

    if (guestIds.length) {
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
    layout.items = withoutTabs(layout.items, new Set(open.map((row) => row.id)));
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

  /** Both live feeds take the same layout lock. A missing observation is not a close. */
  async syncHosted(input: {
    ownerId: UserId;
    computerId: DeviceId;
    profileId: BrowserProfileId;
    profileName: string;
    sessionId: BrowserSessionId;
    lineageId: BrowserSessionId;
    hint: HostedHint;
    openedBy?: ReadonlyMap<string, TabOpenedBy>;
    staleFrame: (id: TabId, documentId: string, fromCurrent: boolean) => boolean;
  }) {
    const { ownerId, computerId, profileId, sessionId, lineageId, hint } = input;
    const { browserId } = hint;
    const home = (id: string) => hostedTabId(browserId, id);
    const pictures = new Map<
      string,
      { favicon: string | null; ref: string | null; previous: string | null }
    >();
    for (const { favicon, tabs } of hint.icons ?? []) {
      if (favicon !== null && !hostedFavicon(favicon)) continue;
      const ref = favicon ? tabIconRef(lineageId, favicon) : null;
      for (const { id, previous } of tabs) pictures.set(id, { favicon, ref, previous });
    }
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const session = await this.#session(
        tx,
        { sessionId, lineageId, surfaceId: home("check") },
        ownerId,
      );
      if (!session || session.profileId !== profileId)
        failure("conflict", "This browser session has ended.");
      const restore = hint.reopened ? TabIdSchema.parse(hint.reopened.from) : undefined;
      const { rows, layout } = await this.#lock(tx, ownerId, restore ? { consume: restore } : []);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const keys = [
        ...new Set([
          ...hint.tabs.map((t) => home(t.id)),
          ...hint.closed.map(home),
          ...hint.visits.map((t) => home(t.tabId)),
          ...(restore ? [restore] : []),
        ]),
      ];
      const bindings = keys.length
        ? await tx
            .selectFrom("hostedBrowserTabs")
            .selectAll()
            .where("browserId", "=", browserId)
            .where("tabId", "in", keys)
            .orderBy("browserId")
            .orderBy("guestId")
            .forNoKeyUpdate()
            .execute()
        : [];
      const known = new Map(bindings.map((r) => [r.tabId, r]));
      const tombstones = new Set(hint.closed.map(home));
      const changed = new Set<TabId>();
      const before = JSON.stringify(layout.items);
      const prior = restore ? byId.get(restore) : undefined;
      if (
        restore &&
        (!known.get(restore)?.closed || !hint.tabs.some((t) => t.id === hint.reopened?.id))
      )
        failure("conflict", "The closed page changed.");
      // A disappearing page is not a request to discard the person's pin.
      // Only a person frame can confirm its own close. Agent observations cannot.
      const dismissed = new Set(input.openedBy ? [] : hint.personClosed?.map(home));
      const pins = new Set(pinnedTabIds(layout));
      const kept = new Set<TabId>();
      const closing: TabRecord[] = [];
      for (const row of rows) {
        if (!known.has(row.id) || row.closedAt) continue;
        if (!row.pageBinding && known.get(row.id)?.closed) kept.add(row.id);
        if (!tombstones.has(row.id)) continue;
        if (dismissed.has(row.id) || (!kept.has(row.id) && !pins.has(row.id))) {
          closing.push(row);
          kept.delete(row.id);
        } else {
          if (row.pageBinding) await this.#releasePage(tx, row);
          kept.add(row.id);
        }
      }
      await this.#closeRows(tx, closing, layout);
      // An asleep tab can be unpinned or moved by another device. Its current
      // position wins over the position in effect when the guest page ended.
      const sleeping = prior && !prior.closedAt && kept.has(prior.id);
      const destination = sleeping ? tabPosition(layout.items, prior.id) : prior?.closedPosition;
      if (sleeping) layout.items = withoutTabs(layout.items, new Set([prior.id]));
      for (const guestId of hint.closed) {
        const tabId = home(guestId);
        await tx
          .insertInto("hostedBrowserTabs")
          .values({ browserId, guestId, tabId, ownerId, closed: true })
          .onConflict((o) =>
            o
              .columns(["browserId", "guestId"])
              .doUpdateSet({ closed: true, revision: sql`hosted_browser_tabs.revision+1` }),
          )
          .execute();
        changed.add(tabId);
      }
      const tabIds: TabId[] = [];
      const replaced = new Map<TabId, string>();
      const historyIcons = new Map<string, string>();
      for (const tab of hint.tabs) {
        const id = home(tab.id),
          binding = known.get(id),
          row = byId.get(id);
        if (tombstones.has(id) || binding?.closed || row?.closedAt) {
          tombstones.add(id);
          continue;
        }
        if (
          row &&
          (!binding ||
            row.ownerId !== ownerId ||
            row.computerId !== computerId ||
            row.profileId !== profileId)
        )
          failure("conflict", "This page belongs to another browser.");
        // Opaque document ids carry no ordering. Never accept metadata from
        // an older frame for a page that has already changed underneath it.
        if (binding?.documentId && binding.documentId !== tab.documentId) {
          if (
            !input.openedBy &&
            (!tab.documentId ||
              input.staleFrame(id, tab.documentId, tab.previousDocumentId === binding.documentId))
          )
            continue;
          if ((input.openedBy || tab.previousDocumentId) && tab.documentId)
            replaced.set(id, binding.documentId);
        }
        const restored = hint.reopened?.id === tab.id ? prior : undefined;
        const title = outsideName(tab.title, 1024) || "New tab";
        const url = storablePageUrl(tab.url) && !isDoorAddress(tab.url) ? tab.url : "about:blank";
        // Both feeds pass the document check above. Window writes additionally name
        // the icon they replace, so a delayed answer cannot undo a later picture.
        const picture = pictures.get(tab.id);
        const sameSite = !!row && browserPageSite(row.url ?? "") === browserPageSite(url);
        const accept =
          picture &&
          url !== "about:blank" &&
          (input.openedBy || !sameSite || picture.previous === row?.iconRef);
        const iconRef = accept ? picture.ref : sameSite ? row.iconRef : null;
        const favicon = accept ? picture.favicon : null;
        const iconChanged = iconRef !== (row?.iconRef ?? null);
        if (iconChanged && favicon && BrowserHistoryUrlSchema.safeParse(url).success)
          historyIcons.set(new URL(url).origin, favicon);
        const pageBinding = sql<PageBinding>`${JSON.stringify({ lineageId, sessionId, surfaceId: id })}::jsonb`;
        const openerTabId =
          tab.openerId &&
          tab.openerId !== tab.id &&
          (byId.has(home(tab.openerId)) || hint.tabs.some((t) => t.id === tab.openerId))
            ? home(tab.openerId)
            : null;
        if (!row) {
          const openedBy =
            restored?.openedBy ??
            input.openedBy?.get(tab.id) ??
            (openerTabId ? byId.get(openerTabId)?.openedBy : null) ??
            "person";
          await tx
            .insertInto("personalTabs")
            .values({
              id,
              ownerId,
              kind: "page",
              computerId,
              title,
              url,
              profileId,
              profileName: input.profileName,
              openedBy: sql`${JSON.stringify(openedBy)}::jsonb`,
              pageBinding,
              openerTabId,
              pluginId: null,
              windowId: null,
              windowApp: null,
              favicon,
              iconRef,
              previewRef: null,
              previewWidth: null,
              previewHeight: null,
              closedPosition: null,
              generation: (restored?.generation ?? 0) + 1,
            })
            .execute();
          layout.items = restored
            ? withTab(layout.items, id, destination)
            : openerTabId && tabLayoutIds(layout).includes(openerTabId)
              ? withOpenedTab(layout.items, id, openerTabId)
              : withTab(layout.items, id);
          changed.add(id);
        } else if (
          iconChanged ||
          row.url !== url ||
          row.title !== title ||
          row.pageBinding?.sessionId !== sessionId ||
          restored ||
          (row.openedBy === "person" && input.openedBy?.has(tab.id))
        ) {
          const openedBy = restored?.openedBy ?? input.openedBy?.get(tab.id);
          if (restored) {
            layout.items = withTab(withoutTabs(layout.items, new Set([id])), id, destination);
          }
          await tx
            .updateTable("personalTabs")
            .set({
              title,
              url,
              pageBinding,
              ...(iconChanged ? { favicon, iconRef } : {}),
              updatedAt: new Date(),
              ...(restored ? { generation: restored.generation + 1 } : {}),
              ...(openedBy && row.openedBy === "person"
                ? { openedBy: sql<TabOpenedBy>`${JSON.stringify(openedBy)}::jsonb` }
                : {}),
            })
            .where("id", "=", id)
            .execute();
          changed.add(id);
        }
        if (!binding)
          await tx
            .insertInto("hostedBrowserTabs")
            .values({
              browserId,
              guestId: tab.id,
              tabId: id,
              ownerId,
              documentId: tab.documentId ?? null,
            })
            .execute();
        else if (changed.has(id) || (tab.documentId && binding.documentId !== tab.documentId)) {
          await tx
            .updateTable("hostedBrowserTabs")
            .set({
              documentId: tab.documentId ?? binding.documentId,
              revision: sql`hosted_browser_tabs.revision+1`,
            })
            .where("tabId", "=", id)
            .execute();
        }
        tabIds.push(id);
      }
      if (prior && (prior.closedAt || sleeping) && hint.reopened) {
        if (!tabIds.includes(home(hint.reopened.id)))
          failure("conflict", "The new page has closed.");
        changed.add(prior.id);
        // Consume the restore entry. The old fleet id remains tombstoned.
        await tx.deleteFrom("personalTabs").where("id", "=", prior.id).execute();
      }
      if (JSON.stringify(layout.items) !== before) {
        layout.revision++;
        await this.#save(tx, ownerId, layout);
        mutation.bumpResource("tab-layout");
      }
      if (changed.size) {
        mutation.bumpResource("tab");
        mutation.changeTabs([...changed]);
      }
      const history = new BrowserHistoryStore(tx);
      const visits = [];
      for (const visit of hint.visits) {
        if (
          !BrowserHistoryUrlSchema.safeParse(visit.url).success ||
          isDoorAddress(visit.url) ||
          (!known.has(home(visit.tabId)) && !tabIds.includes(home(visit.tabId)))
        )
          continue;
        const receipt = await tx
          .insertInto("hostedBrowserVisits")
          .values({ browserId, visitId: visit.visitId })
          .onConflict((c) => c.doNothing())
          .returning("visitId")
          .executeTakeFirst();
        if (receipt) visits.push(visit);
      }
      // A visit and its image may arrive in either order. Only read bytes
      // for visits to a matching origin, never in the ordinary tab inventory.
      for (const visit of visits) {
        const origin = new URL(visit.url).origin;
        if (!historyIcons.has(origin)) {
          const page = await tx
            .selectFrom("personalTabs")
            .select(["url", "favicon"])
            .where("id", "=", home(visit.tabId))
            .where("profileId", "=", profileId)
            .where("ownerId", "=", ownerId)
            .executeTakeFirst();
          if (page?.favicon && browserPageSite(page.url ?? "") === origin)
            historyIcons.set(origin, page.favicon);
        }
        await history.recordVisit({
          ownerId,
          profileId,
          url: visit.url,
          title: visit.title,
          typed: visit.typed,
        });
      }
      for (const [origin, favicon] of historyIcons)
        await history.retainIcon({ profileId, origin, favicon });
      return {
        tabIds,
        layout,
        replaced,
        closeTabIds: [...tombstones].filter((id) => !kept.has(id)),
        changed: [...changed],
        newlyClosed: closing.map((r) => r.id),
        released: [...kept].filter((id) => changed.has(id)),
      };
    });
  }

  /**
   * Declarative, idempotent registration/sync of locally-owned device page tabs into the shared
   * `TabLayout`. Never resurrects tabs already closed at a newer generation or tombstoned Guest
   * tab IDs; instead returns those IDs in `closeTabIds` so the device closes its stale copy.
   */
  async syncLocal(
    input: LocalTabSyncInput,
    /** The device's own report, as it sent it. */
    request: {
      readonly key: string;
      readonly type: "tab.registerLocal" | "tab.syncLocal";
      readonly asked: TabRegisterLocalInput | TabSyncLocalInput;
    },
    authorize?: TabAuthorization<ReadonlyMap<BrowserProfileId, string>>,
  ): Promise<LocalTabSyncMutation> {
    z.string().min(1).max(255).parse(request.key);
    for (const tab of input.tabs) TabIdSchema.parse(tab.tabId);
    const closes = new Map(input.closedTabs?.map(({ tabId, generation }) => [tabId, generation]));
    for (const id of input.closedTabIds ?? []) if (!closes.has(id)) closes.set(id, Infinity);
    for (const id of closes.keys()) TabIdSchema.parse(id);
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      const lockIds = [...new Set([...input.tabs.map((tab) => tab.tabId), ...closes.keys()])];
      const state = await this.#lock(tx, input.ownerId, lockIds);
      const earlier = await this.#replay(tx, input.ownerId, request, localSyncResultSchema);
      const profiles = await authorize?.(tx, state.rows, state.layout, earlier?.result?.tabIds);
      if (earlier) {
        if (!earlier.result) keyAlreadyUsed();
        const answer: LocalTabSyncMutation = { ...earlier.result, layout: state.layout };
        mutationMeta.set(answer, { replayed: true });
        return answer;
      }

      const beforeLayout = JSON.stringify(state.layout.items);
      const rowsById = new Map<TabId, TabRecord>(state.rows.map((row) => [row.id, row]));
      const layoutIds = new Set<TabId>(tabLayoutIds(state.layout));
      const changedTabIds = new Set<TabId>();
      const closedTabIds: TabId[] = [];
      const closedGuestTabIds: TabId[] = [];
      const closeTabIds: TabId[] = [];
      const syncedTabIds: TabId[] = [];
      const staleTabIds: TabId[] = [];

      if (closes.size) {
        const toClose = state.rows.filter(
          (row) =>
            !row.closedAt &&
            row.kind === "page" &&
            row.computerId === input.computerId &&
            row.generation <= (closes.get(row.id) ?? 0),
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
        !closes.has(tabId) &&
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
        if (closes.has(entry.tabId) || seenInBatch.has(entry.tabId)) continue;
        seenInBatch.add(entry.tabId);

        const profileName =
          profiles && entry.profileId ? profiles.get(entry.profileId) : entry.profileName;
        if (
          profileName === undefined ||
          input.tombstonedTabIds?.has(entry.tabId) ||
          closedGuests.has(entry.tabId)
        ) {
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
            staleTabIds.push(entry.tabId);
            continue;
          }
          const title = outsideName(entry.title, 1024);
          const url = storablePageUrl(entry.url) ? entry.url : (existing.url ?? "about:blank");
          const clearPreview = existing.previewRef !== null && existing.url !== url;
          if (
            existing.title !== title ||
            existing.url !== url ||
            existing.profileName !== profileName ||
            clearPreview
          ) {
            updateValues.push(
              sql`(${entry.tabId}, ${title}, ${url}, ${profileName}::text, ${clearPreview}::boolean)`,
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
          profileName,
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
        const { items } = state.layout;
        state.layout.items =
          entry.afterTabId && layoutIds.has(entry.afterTabId)
            ? withTabAfter(items, entry.tabId, entry.afterTabId)
            : entry.openerTabId && layoutIds.has(entry.openerTabId)
              ? withOpenedTab(items, entry.tabId, entry.openerTabId)
              : withTab(items, entry.tabId);
        layoutIds.add(entry.tabId);
        rowsById.set(entry.tabId, {
          id: entry.tabId,
          ownerId: input.ownerId,
          kind: "page",
          computerId: input.computerId,
          title,
          url,
          profileId: entry.profileId,
          profileName,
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

      const result = { tabIds: syncedTabIds, closedTabIds, closedGuestTabIds, closeTabIds };
      const answer: LocalTabSyncMutation = {
        ...result,
        ...(staleTabIds.length ? { staleTabIds } : {}),
        layout: state.layout,
      };
      mutationMeta.set(answer, {
        replayed: false,
        changedTabIds: [...changedTabIds],
        layoutChanged,
      });
      // Pure no-op syncs write nothing to Postgres and skip commands-table bloat.
      if (
        request.type === "tab.registerLocal" ||
        layoutChanged ||
        changedTabIds.size ||
        closedTabIds.length ||
        closeTabIds.length
      )
        await this.#remember(tx, input.ownerId, request, result);
      return answer;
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
      // Closed and reopened browser tabs have already released their bindings.
      eb.or([eb("pageBinding", "is not", null), eb("generation", ">", 1)]),
      eb.or([eb("profileId", "is", null), eb("profileId", "not in", phoneProfiles(this.database))]),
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
        layout.items = withoutTabs(layout.items, new Set(ids));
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
  return removeTabs(tx, ownerId, (eb) => eb("profileId", "=", profileId));
}

/** Every tab on this Runner's own device, a Guest's too: nothing can open one of them again. */
export async function removeRunnerTabs(
  tx: TabTransaction,
  ownerId: UserId,
  runnerId: RunnerId,
): Promise<TabId[]> {
  return removeTabs(tx, ownerId, (eb) =>
    eb("computerId", "in", (eb) =>
      eb
        .selectFrom("deviceDrivers")
        .select("deviceId")
        .where("runnerId", "=", runnerId)
        .where("role", "=", "self"),
    ),
  );
}

async function removeTabs(
  tx: TabTransaction,
  ownerId: UserId,
  which: (eb: ExpressionBuilder<DatabaseSchema, "personalTabs">) => Expression<SqlBool>,
): Promise<TabId[]> {
  return commitPersonalMutation(tx, async (tx, mutation) => {
    const matched = await tx
      .selectFrom("personalTabs")
      .select("id")
      .where("ownerId", "=", ownerId)
      .where(which)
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
      // FOR UPDATE: These tabs are deleted below; lock keys in deterministic order.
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
