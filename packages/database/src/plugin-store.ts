import { isDeepStrictEqual } from "node:util";
import { commandNotFoundMessage } from "./resource-access.js";
import { lockPersonalSyncState, withPersonalReadTransaction } from "./personal-transaction.js";
import { publishThreadCard } from "./message-visibility.js";
import { transcriptPreview } from "./transcript-store.js";
import { TabStore } from "./tab-store.js";
import { PluginHostStore } from "./plugin-host-store.js";
import {
  PluginHostingStore,
  isShareablePage,
  revokePluginAccess,
  type PluginHostedRecord,
} from "./plugin-hosting-store.js";
import {
  PluginServerStore,
  carryPluginServerCatalogue,
  pluginPlacement,
  type PluginPlacedServer,
  type PluginPlacement,
  type PluginServerDescriptor,
  type PluginStagedServer,
} from "./plugin-server-store.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  AgentConnectionStore,
  pluginBindingChanged,
  type PluginBindingRequest,
} from "./agent-connection-store.js";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  activePersonalMutation,
  commitPersonalMutation,
  type PersonalMutation,
} from "./personal-mutation.js";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { randomUUID } from "node:crypto";
import { sql, type Kysely, type NotNull, type Selectable, type Transaction } from "kysely";
import {
  AppNameSchema,
  AppBundleManifestSchema,
  appBundleMaxBytes,
  appBundleMaxFiles,
  appMaxBytes,
  OpensteerError,
  type UserId,
  type RunId,
  type RunnerId,
  type ThreadId,
} from "@opensteer/core";
import type {
  DatabaseSchema,
  DefaultPluginRecord,
  PluginHostCode,
  PluginStaticPages,
} from "./schema.js";
import { idempotencyConflict, jsonValue } from "./store-primitives.js";

async function renamePluginRecord(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  pluginId: string,
  name: string,
): Promise<void> {
  const cleanName = pluginName(name);
  await tx
    .updateTable("plugins")
    .set({
      name: cleanName,
      updatedAt: mutation.state.now,
    })
    .where("id", "=", pluginId)
    .execute();
  await reconcilePluginCards(tx, mutation, pluginId);
}

export const pluginListLimit = 500;
const pluginVersionRetentionLimit = 20;

export type PluginSandbox = NonNullable<Selectable<DatabaseSchema["pluginVersions"]>["sandbox"]>;
export type PluginPageSource = Selectable<DatabaseSchema["pluginVersions"]>["pageSource"];

export interface PluginParts {
  readonly sandbox?: PluginSandbox | null;
  readonly host?: PluginHostCode | null;
  readonly pages?: PluginStaticPages | null;
  readonly server?: PluginServerDescriptor | null;
  readonly pageSource: PluginPageSource;
}

export type PluginVersion = Selectable<DatabaseSchema["pluginVersions"]> & {
  readonly author: "catalog" | "agent";
};

export interface PluginRecord extends Selectable<DatabaseSchema["plugins"]> {
  readonly version: PluginVersion | null;
  readonly placement: PluginPlacement | null;
  readonly hosted: PluginHostedRecord | null;
  readonly shared: boolean;
  readonly access: "all" | "off";
  readonly author: "catalog" | "agent";
}

export interface PluginInventoryItem {
  readonly id: string;
  readonly name: string;
  readonly threadId: ThreadId | null;
  readonly namespace: string | null;
  readonly description: string | null;
  readonly version: number;
  readonly activationGeneration: number;
  /**
   * Whether the plugin engine holds the active version: its code, or, beside host code, only its
   * accounts.
   */
  readonly sandbox: boolean;
  /** Whether the active version's code runs on the plugin host. */
  readonly host: boolean;
  readonly hostStartFailed?: boolean;
  readonly pages: boolean;
  readonly server: boolean;
  readonly transportId: string | null;
  readonly pageSource: PluginPageSource;
  readonly placement: PluginPlacement | null;
  /** The computer the plugin's page is on: its server's, or the Home's own. */
  readonly pageComputerId: RunnerId | null;
  readonly hosted: Pick<PluginHostedRecord, "status" | "kind"> | null;
  readonly shared: boolean;
  readonly access: "all" | "off";
  readonly author: "catalog" | "agent";
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PluginInventoryCursor {
  readonly name: string;
  readonly id: string;
}

export interface PluginInventoryInput {
  readonly hasPage?: boolean;
  readonly query?: string;
  readonly cursor?: PluginInventoryCursor;
  readonly limit: number;
  readonly pluginIds?: readonly string[];
  /** The plugin whose active server part this provider ID names: its transport ID or plugin ID. */
  readonly serverProviderId?: string;
}

export interface PluginInventoryPage {
  readonly items: readonly PluginInventoryItem[];
  readonly nextCursor: PluginInventoryCursor | null;
}

export interface PluginCommitReceipt {
  readonly warnings?: readonly string[];
  readonly pluginId: string;
  readonly version: number;
  readonly activationGeneration: number;
  readonly retiredServer: PluginPlacedServer | null;
  readonly revokedAccess: readonly string[];
  /** The command it answers, where its publisher named one: no other command under its key. */
  readonly command?: string;
}

export interface PluginReserveInput {
  readonly ownerId: UserId;
  readonly pluginId?: string;
  readonly name: string;
  readonly callerKey: string;
  readonly publishKey: string;
  /** A digest of the exact command the key was given to. */
  readonly command?: string;
  readonly source: Readonly<Record<string, unknown>>;
  readonly namespace?: string | null;
  readonly description?: string | null;
  readonly threadId?: ThreadId | null;
  readonly runId?: RunId | null;
  readonly originConnectionId?: string | null;
  readonly admit?: PluginAdmission;
}

export type PluginReservation =
  | { readonly kind: "replay"; readonly receipt: PluginCommitReceipt }
  | {
      readonly kind: "reserved";
      readonly pluginId: string;
      readonly nextVersion: number;
    };

export type PluginAdmission = (tx: Transaction<DatabaseSchema>) => Promise<void>;

export interface PluginCommitInput extends PluginParts {
  readonly warnings?: readonly string[];
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly nextVersion: number;
  readonly callerKey: string;
  readonly publishKey: string;
  readonly command?: string;
  readonly name: string;
  readonly namespace?: string | null;
  readonly description?: string | null;
  readonly source?: Readonly<Record<string, unknown>>;
  /** The default plugin this version installs or updates, which the commit records. */
  readonly defaultPlugin?: { readonly key: string; readonly digest: string };
  readonly threadId?: ThreadId | null;
  readonly runId?: RunId | null;
  readonly author?: "catalog" | "agent";
  readonly stagedServer?: PluginStagedServer;
  readonly binding?: Omit<PluginBindingRequest, "userId" | "pluginId">;
  readonly identity?: CommandIdentity;
  readonly admit?: PluginAdmission;
}

export interface PluginActivateInput {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly version: number;
  readonly expectedVersion: number;
  readonly binding?: Omit<PluginBindingRequest, "userId" | "pluginId">;
  readonly identity?: CommandIdentity;
  readonly admit?: PluginAdmission;
}

export function pluginMissing() {
  return new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
}

const versionChanged = () =>
  new OpensteerError({
    code: "conflict",
    message: "The plugin version changed.",
  });

export async function lockPlugin(
  tx: Transaction<DatabaseSchema>,
  owner: UserId,
  pluginId: string,
  options?: { readonly draft?: boolean; readonly deleting?: boolean },
) {
  const plugin = await tx
    .selectFrom("plugins")
    .selectAll()
    .where("ownerId", "=", owner)
    .where("id", "=", pluginId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !plugin ||
    (!options?.deleting && plugin.deleting) ||
    (!options?.draft && plugin.activeVersion === null)
  )
    throw pluginMissing();
  return plugin;
}

function versionsQuery(db: Kysely<DatabaseSchema>) {
  return db
    .selectFrom("pluginVersions as version")
    .innerJoin("plugins as plugin", "plugin.id", "version.pluginId")
    .leftJoin("pluginAgentSettings as settings", (join) =>
      join
        .onRef("settings.ownerUserId", "=", "plugin.ownerId")
        .onRef("settings.pluginId", "=", "plugin.id"),
    )

    .select([
      "version.pluginId",
      "version.version",
      "version.sandbox",
      "version.host",
      "version.pages",
      "version.server",
      "version.pageSource",
      "version.packageDigest",
      "version.packageFormat",
      "version.packageManifest",
      "version.createdByRun",
      "version.publishCallerKey",
      "version.publishKey",
      "version.publishReceipt",
      "version.prunedAt",
      "version.createdAt",
    ])
    .select([
      sql<PluginVersion["author"]>`coalesce(settings.version_authors->>version.version::text,
        case when version.version = plugin.active_version then settings.author end, 'agent')`.as(
        "author",
      ),
    ]);
}

function activeEnabledVersions(db: Kysely<DatabaseSchema>, owner: UserId) {
  return db
    .selectFrom("plugins as plugin")
    .innerJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "plugin.id")
        .onRef("version.version", "=", "plugin.activeVersion"),
    )
    .leftJoin("pluginAgentSettings as settings", (join) =>
      join
        .onRef("settings.ownerUserId", "=", "plugin.ownerId")
        .onRef("settings.pluginId", "=", "plugin.id"),
    )
    .where("plugin.ownerId", "=", owner)
    .where("plugin.deleting", "=", false)
    .where("version.prunedAt", "is", null)
    .where("settings.access", "is distinct from", "off");
}

const shared = sql<boolean>`exists (
  select 1 from plugin_access access where access.plugin_id = plugin.id
    and access.revoked_at is null and (access.expires_at is null or access.expires_at > now())
)`.as("shared");

function pluginName(name: string) {
  return outsideName(AppNameSchema.parse(name), 160) || "Plugin";
}

const sha256Hex = /^[a-f0-9]{64}$/u;

function validateParts(parts: PluginParts) {
  if (!parts.sandbox && !parts.host && !parts.pages && !parts.server)
    throw new OpensteerError({ code: "bad_request", message: "Publish at least one plugin part." });
  // A host version's sandbox is the engine's record of its accounts and runs no code.
  if (parts.host && parts.sandbox && !parts.sandbox.accountsOnly)
    throw new OpensteerError({
      code: "bad_request",
      message: "A plugin version runs either engine code or host code, not both.",
    });
  if (parts.sandbox?.accountsOnly && !parts.host)
    throw new OpensteerError({
      code: "bad_request",
      message: "An accounts-only sandbox belongs to a version with host code.",
    });
  if (parts.host) {
    const { build, sourceDigest, appsVersion, effectVersion, contractVersion, bytes } = parts.host;
    if (
      !sha256Hex.test(build) ||
      !sha256Hex.test(sourceDigest) ||
      contractVersion !== 2 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      ![appsVersion, effectVersion].every(
        (version) => typeof version === "string" && version.length > 0 && version.length <= 100,
      )
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "The plugin's host build is invalid.",
      });
  }
  if (
    (parts.pageSource === "pages" && !parts.pages) ||
    (parts.pageSource === "sandbox" && !parts.sandbox?.hasPage) ||
    (parts.pageSource === "server" &&
      (parts.server?.kind !== "start" || parts.server.spec.page === false))
  )
    throw new OpensteerError({
      code: "bad_request",
      message: "The plugin's page source is unavailable.",
    });
  if (parts.pages) {
    const { sha256, bundle, sizeBytes } = parts.pages;
    if (
      Boolean(sha256) === Boolean(bundle) ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 1 ||
      sizeBytes > (bundle ? appBundleMaxBytes : appMaxBytes) ||
      (sha256 && !sha256Hex.test(sha256)) ||
      (bundle &&
        (!AppBundleManifestSchema.safeParse(bundle).success ||
          !bundle["index.html"] ||
          Object.keys(bundle).length > appBundleMaxFiles))
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "The plugin's static pages are invalid.",
      });
  }
}

async function lockCardThreads(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  threadId?: ThreadId | null,
) {
  await tx
    .selectFrom("threads")
    .select("id")
    .where((eb) =>
      eb.or([
        eb(
          "id",
          "in",
          eb.selectFrom("transcriptItems").select("threadId").where("pluginId", "=", pluginId),
        ),
        ...(threadId ? [eb("id", "=", threadId)] : []),
      ]),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

async function pruneInactivePayloads(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  latest: number,
) {
  const floor = latest - pluginVersionRetentionLimit + 1;
  if (floor <= 1) return;
  const rows = await tx
    .selectFrom("pluginVersions as version")
    .select("version.version")
    .where("version.pluginId", "=", pluginId)
    .where("version.version", "<", floor)
    .where("version.prunedAt", "is", null)
    .where("version.sandbox", "is", null)
    .where("version.host", "is", null)
    .where("version.packageDigest", "is", null)
    .where(
      sql<boolean>`
      version.version is distinct from (
        select max(server.version) from plugin_versions server
        where server.plugin_id = version.plugin_id and server.server is not null
      ) and not exists (
        select 1 from plugin_servers placement where placement.plugin_id = version.plugin_id
          and placement.version = version.version
      ) and not exists (
        select 1 from plugin_hosted_deployments hosted where hosted.plugin_id = version.plugin_id
          and version.version in (hosted.live_version, hosted.operation_version, hosted.failure_version)
      ) and not exists (
        select 1 from plugin_server_attempts attempt where attempt.resource_id = version.plugin_id
          and attempt.backend = 'hosted' and attempt.generation = version.version
          and attempt.terminal_evidence_at is null
      )
    `,
    )
    .orderBy("version.version")
    .forNoKeyUpdate()
    .execute();
  if (rows.length)
    await tx
      .updateTable("pluginVersions")
      .set({
        pages: null,
        server: null,
        pageSource: null,
        prunedAt: new Date(),
      })
      .where("pluginId", "=", pluginId)
      .where(
        "version",
        "in",
        rows.map(({ version }) => version),
      )
      .execute();
}

/** Records who wrote a version, under the plugin's version number: the one key authors have. */
export async function setPluginAuthor(
  tx: Transaction<DatabaseSchema>,
  ownerId: UserId,
  pluginId: string,
  version: number,
  author?: "catalog" | "agent",
) {
  const previous = await tx
    .selectFrom("pluginAgentSettings")
    .select("versionAuthors")
    .where("ownerUserId", "=", ownerId)
    .where("pluginId", "=", pluginId)
    .executeTakeFirst();
  const chosen = author ?? previous?.versionAuthors[version] ?? "agent";
  const versionAuthors = jsonValue({ ...previous?.versionAuthors, [version]: chosen });
  await tx
    .insertInto("pluginAgentSettings")
    .values({
      ownerUserId: ownerId,
      pluginId,
      access: "all",
      author: chosen,
      versionAuthors,
    })
    .onConflict((conflict) =>
      conflict.columns(["ownerUserId", "pluginId"]).doUpdateSet({ author: chosen, versionAuthors }),
    )
    .execute();
}

interface StagedPluginCard {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly createdAt: Date;
  readonly visible: boolean;
  readonly position: string | null;
}

/** Newly created plugin cards staged by `publishThreadCard` before `mutation.write` flushes them. */
const stagedPluginCards = new WeakMap<
  PersonalMutation,
  Map<string, Map<string, StagedPluginCard>>
>();

/**
 * Keeps a plugin's transcript cards aligned with its canonical state: a card is visible iff the
 * plugin is not deleting and its active version has a page (`pageSource !== null`). Callers hold
 * `lockCardThreads` and `lockPlugin` before calling.
 */
async function reconcilePluginCards(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  pluginId: string,
  publish?: { readonly threadId?: ThreadId | null; readonly runId?: RunId | null },
): Promise<void> {
  const plugin = await tx
    .selectFrom("plugins as plugin")
    .leftJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "plugin.id")
        .onRef("version.version", "=", "plugin.activeVersion"),
    )
    .select(["plugin.name", "plugin.deleting", "plugin.activeVersion", "version.pageSource"])
    .where("plugin.id", "=", pluginId)
    .executeTakeFirst();
  const storedCards = await tx
    .selectFrom("transcriptItems")
    .select(["id", "threadId", "runId", "createdAt", "visible", "position"])
    .where("pluginId", "=", pluginId)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const byId = new Map<string, StagedPluginCard>(storedCards.map((card) => [card.id, card]));
  const staged = stagedPluginCards.get(mutation)?.get(pluginId);
  if (staged) for (const [id, card] of staged) if (!byId.has(id)) byId.set(id, card);
  const cards = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const hasPage =
    plugin !== undefined &&
    !plugin.deleting &&
    plugin.activeVersion !== null &&
    plugin.pageSource !== null;
  if (!hasPage) {
    for (const card of cards) {
      const placement = mutation.transcriptPlacement(card.id);
      if (!(placement?.visible ?? card.visible)) continue;
      const position = placement?.position ?? card.position;
      mutation.stageTranscript(
        card.id,
        { position, visible: false, nodeId: null, isTurnStart: false },
        async () => {
          await tx
            .updateTable("transcriptItems")
            .set({ visible: false, revision: mutation.sequence })
            .where("id", "=", card.id)
            .execute();
          mutation.change({
            scopeKey: `thread:${card.threadId}`,
            entityKind: "item",
            entityId: card.id,
            operation: "remove",
          });
        },
      );
    }
  } else {
    const view = transcriptPreview({ title: plugin.name, version: plugin.activeVersion! });
    const publishingThreadId = publish?.threadId ?? null;
    for (const card of cards) {
      const move = publishingThreadId !== null && card.threadId === publishingThreadId;
      await publishThreadCard(
        tx,
        mutation,
        {
          id: card.id,
          threadId: card.threadId,
          runId: move ? (publish?.runId ?? null) : card.runId,
          createdAt: move ? mutation.state.now : card.createdAt,
          kind: "plugin",
          pluginId,
          view,
        },
        move,
      );
    }
    if (publishingThreadId && !cards.some((card) => card.threadId === publishingThreadId)) {
      const id = `app:${publishingThreadId}:${pluginId}`;
      const runId = publish?.runId ?? null;
      const createdAt = mutation.state.now;
      await publishThreadCard(tx, mutation, {
        id,
        threadId: publishingThreadId,
        runId,
        kind: "plugin",
        pluginId,
        createdAt,
        view,
      });
      let byPlugin = stagedPluginCards.get(mutation);
      if (!byPlugin) {
        byPlugin = new Map();
        stagedPluginCards.set(mutation, byPlugin);
      }
      let cardsForPlugin = byPlugin.get(pluginId);
      if (!cardsForPlugin) {
        cardsForPlugin = new Map();
        byPlugin.set(pluginId, cardsForPlugin);
      }
      cardsForPlugin.set(id, {
        id,
        threadId: publishingThreadId,
        runId,
        createdAt,
        visible: true,
        position: mutation.transcriptPlacement(id)?.position ?? null,
      });
    }
  }
  mutation.bumpResource("tab");
}

type PublishKey = Pick<
  PluginReserveInput,
  "ownerId" | "pluginId" | "callerKey" | "publishKey" | "command"
>;

/** A draft's key: who reserved it, under which key, and for which command where one is named. */
const draftKey = (input: Pick<PublishKey, "callerKey" | "publishKey" | "command">) =>
  JSON.stringify([input.callerKey, input.publishKey, ...(input.command ? [input.command] : [])]);

/**
 * Records the default plugin a version installs or updates. A default goes onto a new plugin
 * when the Home never installed it or its plugin was removed, and onto its plugin only while the
 * active version is still the one the Home installed: one anybody else published stays theirs.
 */
async function recordDefaultPlugin(
  tx: Transaction<DatabaseSchema>,
  plugin: { readonly id: string; readonly ownerId: UserId; readonly activeVersion: number | null },
  version: number,
  entry: NonNullable<PluginCommitInput["defaultPlugin"]>,
) {
  const settings = await tx
    .selectFrom("personalSettings")
    .select("defaultPlugins")
    .where("singletonKey", "=", "personal")
    .where("ownerId", "=", plugin.ownerId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!settings) throw versionChanged();
  const recorded = settings.defaultPlugins[entry.key];
  const untouched = recorded?.pluginId === plugin.id && plugin.activeVersion === recorded.version;
  const fresh =
    plugin.activeVersion === null &&
    (!recorded ||
      !(await tx
        .selectFrom("plugins")
        .select("id")
        .where("id", "=", recorded.pluginId)
        .where("deleting", "=", false)
        .executeTakeFirst()));
  if (!untouched && !fresh) throw versionChanged();
  const record: DefaultPluginRecord = { pluginId: plugin.id, version, digest: entry.digest };
  await tx
    .updateTable("personalSettings")
    .set({
      defaultPlugins: sql`jsonb_set(default_plugins, array[${entry.key}]::text[], ${JSON.stringify(record)}::jsonb)`,
    })
    .where("singletonKey", "=", "personal")
    .execute();
  // Clients find a default's plugin by the ID the Home recorded, in Personal settings.
  activePersonalMutation(tx)?.bumpResource("settings");
}

export class PluginStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  defaultPluginSettings() {
    return this.database
      .selectFrom("personalSettings")
      .select(["ownerId", "defaultPlugins"])
      .where("singletonKey", "=", "personal")
      .executeTakeFirst();
  }

  /** The keys of the defaults the Home installed whose plugin the person still has. */
  async installedDefaults(owner: UserId): Promise<ReadonlySet<string>> {
    const { rows } = await sql<{ key: string }>`
      select entry.key from personal_settings settings
      cross join lateral jsonb_each(settings.default_plugins) entry
      join plugins plugin on plugin.id = entry.value->>'pluginId'
        and plugin.owner_id = settings.owner_id and not plugin.deleting
      where settings.singleton_key = 'personal' and settings.owner_id = ${owner}
    `.execute(this.database);
    return new Set(rows.map(({ key }) => key));
  }

  /** The receipt of the publish a caller made under a key, once it committed. It only reads. */
  published(input: PublishKey) {
    return this.#replay(this.database, input);
  }

  async #replay(tx: Kysely<DatabaseSchema>, input: PublishKey) {
    const receipt = await tx
      .selectFrom("pluginVersions as version")
      .innerJoin("plugins as plugin", "plugin.id", "version.pluginId")
      .select([
        "version.publishReceipt",
        "version.version",
        "plugin.id",
        "plugin.activationGeneration",
      ])
      .where("plugin.ownerId", "=", input.ownerId)
      .where("plugin.deleting", "=", false)
      .where("version.publishCallerKey", "=", input.callerKey)
      .where("version.publishKey", "=", input.publishKey)
      .executeTakeFirst();
    if (!receipt) return;
    // A key answers the command it was given to: another one under it is never answered as that.
    const answers = receipt.publishReceipt?.command;
    if (answers !== undefined && answers !== input.command)
      throw idempotencyConflict(input.publishKey);
    if (input.pluginId && receipt.id !== input.pluginId) throw versionChanged();
    return (
      receipt.publishReceipt ?? {
        pluginId: receipt.id,
        version: receipt.version,
        activationGeneration: Number(receipt.activationGeneration),
        retiredServer: null,
        revokedAccess: [],
      }
    );
  }

  async reserve(input: PluginReserveInput): Promise<PluginReservation> {
    // The Personal transaction orders reservations across all plugin parts, including drafts.
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await input.admit?.(tx);
      await requirePersonalOwner(tx, input.ownerId);
      const receipt = await this.#replay(tx, input);
      if (receipt) return { kind: "replay", receipt };
      if (input.pluginId) {
        const plugin = await lockPlugin(tx, input.ownerId, input.pluginId);
        return { kind: "reserved", pluginId: plugin.id, nextVersion: plugin.latestVersion + 1 };
      }
      const creationKey = draftKey(input);
      // The caller's key up to its command: a draft another command reserved under it is found.
      const key = JSON.stringify([input.callerKey, input.publishKey]).slice(0, -1);
      const draft = await tx
        .selectFrom("plugins")
        .select(["id", "creationKey"])
        .where("ownerId", "=", input.ownerId)
        .where(sql<boolean>`starts_with(creation_key, ${key})`)
        .where("activeVersion", "is", null)
        .where("deleting", "=", false)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (draft) {
        if (draft.creationKey !== creationKey) throw idempotencyConflict(input.publishKey);
        return { kind: "reserved", pluginId: draft.id, nextVersion: 1 };
      }
      const { count } = await tx
        .selectFrom("plugins")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("ownerId", "=", input.ownerId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= pluginListLimit)
        throw new OpensteerError({
          code: "resource_exhausted",
          message: `You can store at most ${pluginListLimit} plugins.`,
        });
      const pluginId = `app_${randomUUID()}`;
      await tx
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: input.ownerId,
          name: pluginName(input.name),
          namespace: input.namespace ?? null,
          description: input.description ?? null,
          source: jsonValue(input.source),
          threadId: input.threadId ?? null,
          runId: input.runId ?? null,
          originConnectionId: input.originConnectionId ?? null,
          creationKey,
          latestVersion: 0,
          activeVersion: null,
          activeVersionBase: null,
          createdAt: mutation.state.now,
          updatedAt: mutation.state.now,
        })
        .execute();
      return { kind: "reserved", pluginId, nextVersion: 1 };
    });
  }

  async commitVersion(
    tx: Transaction<DatabaseSchema>,
    input: PluginCommitInput,
  ): Promise<PluginCommitReceipt> {
    await lockPersonalSyncState(tx);
    return administrationCommand(tx, input.identity, async () => {
      await input.admit?.(tx);
      const replay = await this.#replay(tx, input);
      if (replay) return replay;
      validateParts(input);
      if (
        input.host &&
        !(await tx
          .selectFrom("pluginHostBuilds")
          .select("digest")
          .where("digest", "=", input.host.build)
          .executeTakeFirst())
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The plugin's host build is not recorded.",
        });
      if (Boolean(input.server) !== Boolean(input.stagedServer))
        throw new OpensteerError({
          code: "conflict",
          message: "The plugin's server generation is not staged.",
        });
      const bind = await this.#prepareBinding(tx, input);
      await lockCardThreads(tx, input.pluginId, input.threadId);
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId, { draft: true });
      if (plugin.latestVersion + 1 !== input.nextVersion) throw versionChanged();
      if (input.host && plugin.namespace && input.namespace && input.namespace !== plugin.namespace)
        throw new OpensteerError({
          code: "conflict",
          message: "A new version must keep its plugin's namespace.",
        });
      if (!plugin.activeVersion && plugin.creationKey !== draftKey(input)) throw versionChanged();
      const version = plugin.latestVersion + 1;
      if (input.defaultPlugin) await recordDefaultPlugin(tx, plugin, version, input.defaultPlugin);
      const name = pluginName(input.name);
      const priorPlacement = await new PluginServerStore(tx).get(input.ownerId, input.pluginId);
      if (
        input.stagedServer &&
        !isDeepStrictEqual(priorPlacement?.staged?.descriptor, input.server)
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The staged server descriptor changed.",
        });
      const previousServer =
        priorPlacement?.descriptor ??
        (
          await versionsQuery(tx)
            .where("plugin.id", "=", input.pluginId)
            .where(sql<boolean>`version.server is not null`)
            .orderBy("version.version", "desc")
            .limit(1)
            .executeTakeFirst()
        )?.server;
      if (
        input.server &&
        ((input.server.transportId ?? null) !== (previousServer?.transportId ?? null) ||
          (input.server.dataKey ?? null) !== (previousServer?.dataKey ?? null))
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The plugin's server transport or data identity changed.",
        });
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId: plugin.id,
          version,
          sandbox: input.sandbox ? jsonValue(input.sandbox) : null,
          host: input.host ? jsonValue(input.host) : null,
          pages: input.pages ? jsonValue(input.pages) : null,
          server: input.server ? jsonValue(input.server) : null,
          pageSource: input.pageSource,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: input.runId ?? plugin.runId,
          publishCallerKey: input.callerKey,
          publishKey: input.publishKey,
          prunedAt: null,
          createdAt: new Date(),
        })
        .execute();
      const activationGeneration = Number(plugin.activationGeneration) + 1;
      await tx
        .updateTable("plugins")
        .set({
          name,
          latestVersion: version,
          activeVersion: version,
          activeVersionBase: version,
          activationGeneration,
          updatedAt: new Date(),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
          ...(input.source === undefined ? {} : { source: jsonValue(input.source) }),
        })
        .where("id", "=", plugin.id)
        .execute();
      await pruneInactivePayloads(tx, plugin.id, version);
      const servers = new PluginServerStore(tx);
      const placement = input.stagedServer
        ? await servers.promoteStage(tx, plugin.id, version, input.stagedServer)
        : null;
      const retiredServer = placement ? null : await this.#retire(tx, plugin.id, priorPlacement);
      // A page nobody else can open any more ends the Home's own links. A cloud copy is a
      // version the person shipped: its links stay with it until they end them there.
      const revokedAccess = isShareablePage(input.pageSource)
        ? []
        : await revokePluginAccess(tx, plugin.id, "local");
      if (input.host) await new PluginHostStore(tx).activated(plugin.id);
      if (placement && input.stagedServer)
        await servers.replaceTools(tx, placement, input.server?.transportId ?? plugin.id, {
          tools: input.stagedServer.tools,
          definitions: {},
        });
      await setPluginAuthor(tx, input.ownerId, plugin.id, version, input.author);
      await bind?.(plugin.id, version);
      const mutation = activePersonalMutation(tx);
      if (mutation)
        await reconcilePluginCards(tx, mutation, plugin.id, {
          threadId: input.threadId ?? null,
          runId: input.runId ?? null,
        });
      const receipt = {
        pluginId: plugin.id,
        version,
        activationGeneration,
        retiredServer,
        revokedAccess,
        ...(input.command ? { command: input.command } : {}),
        ...(input.warnings?.length ? { warnings: input.warnings } : {}),
      };
      await tx
        .updateTable("pluginVersions")
        .set({ publishReceipt: jsonValue(receipt) })
        .where("pluginId", "=", plugin.id)
        .where("version", "=", version)
        .execute();
      return receipt;
    });
  }

  async activateVersion(
    tx: Transaction<DatabaseSchema>,
    input: PluginActivateInput,
  ): Promise<PluginCommitReceipt> {
    await lockPersonalSyncState(tx);
    return administrationCommand(tx, input.identity, async () => {
      await input.admit?.(tx);
      const bind = await this.#prepareBinding(tx, input);
      await lockCardThreads(tx, input.pluginId);
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId);
      if (plugin.activeVersion !== input.expectedVersion) throw versionChanged();
      const version = await versionsQuery(tx)
        .where("plugin.id", "=", plugin.id)
        .where("version.version", "=", input.version)
        .where("version.prunedAt", "is", null)
        .executeTakeFirst();
      if (!version) throw pluginMissing();
      if (version.version === plugin.activeVersion)
        return {
          pluginId: plugin.id,
          version: version.version,
          activationGeneration: Number(plugin.activationGeneration),
          retiredServer: null,
          revokedAccess: [],
        };
      const prior = await new PluginServerStore(tx).get(input.ownerId, plugin.id);
      if (prior?.staged) throw versionChanged();
      const activationGeneration = Number(plugin.activationGeneration) + 1;
      await tx
        .updateTable("plugins")
        .set({
          activeVersion: version.version,
          activationGeneration,
          updatedAt: new Date(),
        })
        .where("id", "=", plugin.id)
        .execute();
      const sameServer = Boolean(
        version.server &&
        prior &&
        !prior.retired &&
        isDeepStrictEqual(prior.descriptor, version.server),
      );
      let retiredServer: PluginPlacedServer | null = null;
      if (!version.server) {
        retiredServer = await this.#retire(tx, plugin.id, prior);
      } else if (prior && !sameServer) {
        await new PluginServerStore(tx).activatePlacement(
          tx,
          prior,
          version.version,
          version.server,
        );
      } else if (prior) {
        await tx
          .updateTable("pluginServers")
          .set({ version: version.version, updatedAt: new Date() })
          .where("pluginId", "=", plugin.id)
          .execute();
      }
      const revokedAccess = isShareablePage(version.pageSource)
        ? []
        : await revokePluginAccess(tx, plugin.id, "local");
      if (version.host) await new PluginHostStore(tx).activated(plugin.id);
      if (prior && sameServer)
        await carryPluginServerCatalogue(tx, prior, {
          version: version.version,
          generation: prior.generation,
        });
      await setPluginAuthor(tx, input.ownerId, plugin.id, version.version);
      await bind?.(plugin.id, version.version);
      const mutation = activePersonalMutation(tx);
      if (mutation) await reconcilePluginCards(tx, mutation, plugin.id);
      return {
        pluginId: plugin.id,
        version: version.version,
        activationGeneration,
        retiredServer,
        revokedAccess,
      };
    });
  }

  async #prepareBinding(
    tx: Transaction<DatabaseSchema>,
    input: Pick<PluginActivateInput, "ownerId" | "pluginId" | "binding">,
  ) {
    return new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
      originConnectionId: null,
      subject: { kind: "person" },
      widening: "none",
      ...input.binding,
      userId: input.ownerId,
      pluginId: input.pluginId,
    });
  }

  async #retire(
    tx: Transaction<DatabaseSchema>,
    pluginId: string,
    prior?: PluginPlacedServer | null,
  ) {
    if (!prior || prior.retired) return null;
    await tx
      .updateTable("pluginServers")
      .set({
        retired: true,
        desiredState: "stopped",
        launchPending: false,
        launchDigest: null,
        updatedAt: new Date(),
      })
      .where("pluginId", "=", pluginId)
      .execute();
    return prior;
  }

  async inventoryPage(
    owner: UserId,
    input: PluginInventoryInput,
    database = this.database,
  ): Promise<PluginInventoryPage> {
    const limit = Math.max(1, Math.min(pluginListLimit, Math.trunc(input.limit)));
    let query = database
      .selectFrom("plugins as plugin")
      .leftJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .leftJoin("pluginServers as placement", (join) =>
        join
          .onRef("placement.pluginId", "=", "plugin.id")
          .onRef("placement.version", "=", "plugin.activeVersion")
          .on("placement.retired", "=", false),
      )
      .leftJoin("pluginAgentSettings as settings", (join) =>
        join
          .onRef("settings.pluginId", "=", "plugin.id")
          .onRef("settings.ownerUserId", "=", "plugin.ownerId"),
      )
      .leftJoin("pluginHostState as hostState", "hostState.pluginId", "plugin.id")
      .leftJoin("pluginHostBuilds as hostBuild", (join) =>
        join.on(sql<boolean>`host_build.digest = version.host->>'build' `),
      )
      .leftJoin("pluginHostedDeployments as hosted", "hosted.pluginId", "plugin.id")
      .select([
        "plugin.id",
        "plugin.name",
        "plugin.threadId",
        "plugin.namespace",
        "plugin.description",
        "plugin.activeVersion as version",
        "plugin.activationGeneration",
        "plugin.createdAt",
        "plugin.updatedAt",
        "version.pageSource",
      ])
      .select([
        sql<boolean>`version.sandbox is not null`.as("sandbox"),
        sql<boolean>`version.host is not null`.as("host"),
        sql<boolean>`host_state.failure is not null or host_build.description->>'startFailure' is not null`.as(
          "hostStartFailed",
        ),
        sql<boolean>`version.pages is not null`.as("pages"),
        sql<boolean>`version.server is not null`.as("server"),
        sql<string | null>`version.server->>'transportId'`.as("transportId"),
        sql<
          PluginInventoryItem["access"]
        >`case when settings.access = 'off' then 'off' else 'all' end`.as("access"),
        sql<PluginInventoryItem["author"]>`coalesce(settings.author, 'agent')`.as("author"),
        sql<PluginInventoryItem["hosted"]>`case when hosted.plugin_id is not null then
          json_build_object('kind', hosted.kind, 'status', hosted.status) end`.as("hosted"),
        sql<PluginPlacement | null>`case when placement.plugin_id is not null then json_build_object(
          'pluginId', placement.plugin_id, 'computerId', placement.computer_id, 'version', placement.version,
          'port', placement.port, 'generation', placement.generation, 'desiredState', placement.desired_state,
          'retired', placement.retired, 'lastError', placement.last_error, 'launchPending', placement.launch_pending,
          'launchDigest', placement.launch_digest) end`.as("placement"),
        sql<RunnerId | null>`coalesce(placement.computer_id, (
          select agent_home_computer_id from personal_settings where singleton_key = 'personal'
        ))`.as("pageComputerId"),
        sql<string>`lower(plugin.name)`.as("sortName"),
        shared,
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("plugin.activeVersion", "is not", null)
      .$narrowType<{ version: NotNull }>();
    if (input.hasPage !== undefined)
      query = query.where("version.pageSource", input.hasPage ? "is not" : "is", null);
    if (input.query) {
      const pattern = input.query.replace(/[\\%_]/gu, (char) => `\\${char}`);
      query = query.where("plugin.name", "ilike", `%${pattern}%`);
    }
    if (input.cursor)
      query = query.where(
        sql<boolean>`(lower(plugin.name), plugin.id) > (${input.cursor.name}, ${input.cursor.id})`,
      );
    if (input.pluginIds)
      query = query.where(sql<boolean>`plugin.id = any(${input.pluginIds}::text[])`);
    if (input.serverProviderId !== undefined)
      query = query.where(
        sql<boolean>`version.server is not null
          and coalesce(version.server->>'transportId', version.plugin_id) = ${input.serverProviderId}`,
      );
    const rows = await query
      .orderBy(sql`lower(plugin.name)`)
      .orderBy("plugin.id")
      .limit(limit + 1)
      .execute();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    const items = rows
      .slice(0, limit)
      .map(({ sortName: _sortName, activationGeneration, ...row }) => ({
        ...row,
        activationGeneration: Number(activationGeneration),
      }));
    return { items, nextCursor: last ? { name: last.sortName, id: last.id } : null };
  }

  async get(owner: UserId, pluginId: string, version?: number): Promise<PluginRecord | null> {
    return withPersonalReadTransaction(this.database, async (tx) => {
      const plugin = await tx
        .selectFrom("plugins as plugin")
        .selectAll("plugin")
        .select(shared)
        .where("plugin.ownerId", "=", owner)
        .where("plugin.id", "=", pluginId)
        .where("plugin.deleting", "=", false)
        .where("plugin.activeVersion", "is not", null)
        .$narrowType<{ activeVersion: NotNull }>()
        .executeTakeFirst();
      if (!plugin) return null;
      const stored = await versionsQuery(tx)
        .where("version.pluginId", "=", pluginId)
        .where("version.version", "=", version ?? plugin.activeVersion)
        .where("version.prunedAt", "is", null)
        .executeTakeFirst();
      if (!stored) return null;
      const settings = await tx
        .selectFrom("pluginAgentSettings")
        .select("access")
        .where("ownerUserId", "=", owner)
        .where("pluginId", "=", pluginId)
        .executeTakeFirst();
      const placed = await new PluginServerStore(tx).get(owner, pluginId);
      const hosted = await new PluginHostingStore(tx).get(owner, pluginId);
      return {
        ...plugin,
        activationGeneration: Number(plugin.activationGeneration),
        version: stored,
        placement:
          placed && placed.version === stored.version && !placed.retired
            ? pluginPlacement(placed)
            : null,
        hosted,
        access: settings?.access === "off" ? "off" : "all",
        author: stored.author,
      };
    });
  }

  /** The visible page's kept version summaries, with the total before the per-plugin limit. */
  async versionSummaries(owner: UserId, pluginIds: readonly string[], max: number) {
    if (pluginIds.length === 0) return [];
    const ranked = this.database
      .selectFrom("pluginVersions as version")
      .innerJoin("plugins as plugin", "plugin.id", "version.pluginId")
      .select(["version.pluginId", "version.version"])
      .select([
        sql<boolean>`version.version = plugin.active_version`.as("active"),
        sql<number>`count(*) over (partition by version.plugin_id)::integer`.as("count"),
        sql<number>`row_number() over (partition by version.plugin_id order by version.version desc)`.as(
          "rank",
        ),
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("plugin.activeVersion", "is not", null)
      .where("plugin.id", "in", pluginIds)
      .where("version.prunedAt", "is", null)
      .as("ranked");
    return this.database
      .selectFrom(ranked)
      .select(["pluginId", "version", "active", "count"])
      .where("rank", "<=", max)
      .orderBy("version", "desc")
      .execute();
  }

  async versions(
    owner: UserId,
    pluginId: string,
    includeDeleting = false,
  ): Promise<PluginVersion[]> {
    return versionsQuery(this.database)
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .$if(!includeDeleting, (query) => query.where("plugin.deleting", "=", false))
      .where("plugin.activeVersion", "is not", null)
      .orderBy("version.version", "desc")
      .execute();
  }

  async packages(owner: UserId): Promise<readonly { id: string; name: string; digest: string }[]> {
    return activeEnabledVersions(this.database, owner)
      .select(["plugin.id", "plugin.name", "version.packageDigest as digest"])
      .where("version.packageDigest", "is not", null)
      .where("version.packageManifest", "is not", null)
      .where(
        sql<boolean>`not exists (
        select 1 from plugin_owner_settings setting
        where setting.owner_user_id = plugin.owner_id and not setting.enabled
          and setting.target->>'kind' = 'plugin'
          and setting.target->>'pluginId' = plugin.id
      )`,
      )
      .orderBy("plugin.id")
      .$narrowType<{ digest: NotNull }>()
      .execute();
  }

  /** The digests of packages stored before a version recorded the format of its digest. */
  async packagesWithoutFormat(): Promise<readonly string[]> {
    const { rows } = await sql<{ digest: string }>`select distinct package_digest as digest
      from plugin_versions where package_digest is not null and package_format is null
      order by 1`.execute(this.database);
    return rows.map(({ digest }) => digest);
  }

  /**
   * A package's same files, named by the digest they make in `format`: every version that named
   * them by `from` before it recorded a format, and its server's launch, names them by `to`.
   */
  async renamePackage(input: {
    readonly from: string;
    readonly to: string;
    readonly format: string;
  }) {
    await commitPersonalMutation(this.database, (tx) =>
      sql`update plugin_versions set package_digest = ${input.to}, package_format = ${input.format},
        server = case when server->'launch'->>'packageDigest' = ${input.from}
          then jsonb_set(server, '{launch,packageDigest}', to_jsonb(${input.to}::text))
            || jsonb_build_object('snapshotDigest', ${input.to}::text)
          else server end
        where package_digest = ${input.from} and package_format is null`.execute(tx),
    );
  }

  async activeSandbox(
    owner: UserId,
    pluginId: string,
  ): Promise<{ version: number; deploymentId: string; activationGeneration: number } | null> {
    const deploymentId = sql<string | null>`version.sandbox->>'deploymentId'`;
    const sandbox = await activeEnabledVersions(this.database, owner)
      .select(["version.version", "plugin.activationGeneration", deploymentId.as("deploymentId")])
      .where("plugin.id", "=", pluginId)
      .where(deploymentId, "is not", null)
      .$narrowType<{ deploymentId: NotNull }>()
      .executeTakeFirst();
    return sandbox
      ? { ...sandbox, activationGeneration: Number(sandbox.activationGeneration) }
      : null;
  }

  /** The host build the plugin's active version runs, while agents may use the plugin. */
  async activeHost(
    owner: UserId,
    pluginId: string,
  ): Promise<{ version: number; host: PluginHostCode; activationGeneration: number } | null> {
    const active = await activeEnabledVersions(this.database, owner)
      .select(["version.version", "version.host", "plugin.activationGeneration"])
      .where("plugin.id", "=", pluginId)
      .where("version.host", "is not", null)
      .$narrowType<{ host: NotNull }>()
      .executeTakeFirst();
    return active ? { ...active, activationGeneration: Number(active.activationGeneration) } : null;
  }

  async rename(
    owner: UserId,
    pluginId: string,
    name: string,
    identity?: CommandIdentity,
  ): Promise<void> {
    await commitPersonalMutation(this.database, (tx, mutation) =>
      administrationCommand(tx, identity, async () => {
        await lockCardThreads(tx, pluginId);
        await lockPlugin(tx, owner, pluginId);
        await renamePluginRecord(tx, mutation, pluginId, name);
      }),
    );
  }

  async markDeleting(owner: UserId, pluginId: string, admit?: PluginAdmission): Promise<void> {
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      await admit?.(tx);
      const owned = await tx
        .selectFrom("plugins")
        .select("id")
        .where("id", "=", pluginId)
        .where("ownerId", "=", owner)
        .executeTakeFirst();
      if (!owned) throw pluginMissing();
      await new TabStore(tx).removeTabs(tx, pluginId);
      await lockCardThreads(tx, pluginId);
      const plugin = await lockPlugin(tx, owner, pluginId, { deleting: true });
      if (plugin.deleting) return;
      await tx.updateTable("plugins").set({ deleting: true }).where("id", "=", pluginId).execute();
      // Its own connection has ended by what it now is: its Disconnect starts once this commits.
      pluginBindingChanged(tx, owner);
      await tx
        .updateTable("pluginServers")
        .set({ desiredState: "stopped" })
        .where("pluginId", "=", pluginId)
        .execute();
      const hosted = await tx
        .selectFrom("pluginHostedDeployments")
        .select("deploymentId")
        .where("pluginId", "=", pluginId)
        .executeTakeFirst();
      const inFlight = await tx
        .selectFrom("pluginServerAttempts")
        .select("id")
        .where("resourceId", "=", pluginId)
        .where("backend", "=", "hosted")
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (hosted || inFlight)
        await tx
          .insertInto("pluginHostedCleanupQueue")
          .values({ pluginId, deploymentId: hosted?.deploymentId ?? null, createdAt: new Date() })
          .onConflict((conflict) => conflict.column("pluginId").doNothing())
          .execute();
      await reconcilePluginCards(tx, mutation, pluginId);
      mutation.bumpResource("tab-layout");
    });
  }

  /**
   * Records whether a migrated sandbox version has a page (`ui/index.html`) and reconciles its
   * transcript cards in the same Personal mutation when it is the active version.
   */
  async settlePageDeclaration(
    pluginId: string,
    deploymentId: string,
    hasPage: boolean,
  ): Promise<boolean> {
    const pending = await this.database
      .selectFrom("pluginVersions")
      .select("version")
      .where("pluginId", "=", pluginId)
      .where("sandbox", "is not", null)
      .where(sql<boolean>`sandbox->>'deploymentId' = ${deploymentId}`)
      .where(sql<boolean>`sandbox->'hasPage' = 'null'::jsonb`)
      .executeTakeFirst();
    if (!pending) return false;
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await lockCardThreads(tx, pluginId);
      const plugin = await tx
        .selectFrom("plugins")
        .select(["id", "ownerId", "activeVersion"])
        .where("id", "=", pluginId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!plugin) return false;
      const lockedVersions = await tx
        .selectFrom("pluginVersions")
        .select("version")
        .where("pluginId", "=", pluginId)
        .where("sandbox", "is not", null)
        .where(sql<boolean>`sandbox->>'deploymentId' = ${deploymentId}`)
        .where(sql<boolean>`sandbox->'hasPage' = 'null'::jsonb`)
        .orderBy("version")
        .forNoKeyUpdate()
        .execute();
      if (lockedVersions.length === 0) return false;
      await tx
        .updateTable("pluginVersions")
        .set({
          sandbox: sql`jsonb_set(sandbox, '{hasPage}', to_jsonb(${hasPage}::boolean))`,
          pageSource: hasPage ? "sandbox" : null,
        })
        .where("pluginId", "=", pluginId)
        .where(
          "version",
          "in",
          lockedVersions.map(({ version }) => version),
        )
        .execute();
      if (lockedVersions.some(({ version }) => version === plugin.activeVersion)) {
        await reconcilePluginCards(tx, mutation, pluginId);
        mutation.react({ type: "pluginPageChanged", ownerUserId: plugin.ownerId, pluginId });
      }
      return true;
    });
  }

  /**
   * Brings existing transcript cards for `owner` in line with each plugin's active `pageSource`
   * through normal Personal mutations so already-synced clients receive `remove` / `upsert` deltas.
   * Legacy migrated versions whose `sandbox.hasPage` is still `null` are left for
   * `settlePageDeclaration` so they do not flicker off before the engine probes their source.
   */
  async reconcileCards(owner: UserId): Promise<number> {
    const mismatched = await this.database
      .selectFrom("transcriptItems as item")
      .innerJoin("plugins as plugin", "plugin.id", "item.pluginId")
      .leftJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select("plugin.id")
      .distinct()
      .where("plugin.ownerId", "=", owner)
      .where((eb) =>
        eb.or([
          eb.and([
            eb("item.visible", "=", true),
            eb.or([
              eb("plugin.deleting", "=", true),
              eb("plugin.activeVersion", "is", null),
              eb.and([
                eb("version.pageSource", "is", null),
                sql<boolean>`(version.sandbox is null or version.sandbox->'hasPage' is distinct from 'null'::jsonb)`,
              ]),
            ]),
          ]),
          eb.and([
            eb("item.visible", "=", false),
            eb("plugin.deleting", "=", false),
            eb("plugin.activeVersion", "is not", null),
            eb("version.pageSource", "is not", null),
          ]),
        ]),
      )
      .orderBy("plugin.id")
      .execute();
    for (const { id } of mismatched)
      await commitPersonalMutation(this.database, async (tx, mutation) => {
        await lockCardThreads(tx, id);
        const plugin = await tx
          .selectFrom("plugins")
          .select("id")
          .where("ownerId", "=", owner)
          .where("id", "=", id)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!plugin) return;
        await reconcilePluginCards(tx, mutation, id);
      });
    return mismatched.length;
  }

  async remove(
    owner: UserId,
    pluginId: string,
    options?: {
      readonly draft?: boolean;
      readonly identity?: CommandIdentity;
    },
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, (tx) =>
      administrationCommand(tx, options?.identity, async () => {
        const plugin = await tx
          .selectFrom("plugins")
          .select(["deleting", "activeVersion"])
          .where("ownerId", "=", owner)
          .where("id", "=", pluginId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!plugin || (options?.draft ? plugin.activeVersion !== null : !plugin.deleting))
          return false;
        const open = await tx
          .selectFrom("pluginServerAttempts")
          .select("id")
          .where("resourceId", "=", pluginId)
          .where("terminalEvidenceAt", "is", null)
          .$if(!options?.draft, (query) => query.where("backend", "<>", "hosted"))
          .executeTakeFirst();
        const placement = await tx
          .selectFrom("pluginServers")
          .select(["staged", "launchPending"])
          .where("pluginId", "=", pluginId)
          .executeTakeFirst();
        if (open || placement?.staged || placement?.launchPending) return false;
        await tx.deleteFrom("plugins").where("id", "=", pluginId).execute();
        return true;
      }),
    );
  }

  async drafts(owner: UserId): Promise<readonly string[]> {
    const rows = await this.database
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", owner)
      .where("activeVersion", "is", null)
      .where("deleting", "=", false)
      .orderBy("id")
      .execute();
    return rows.map((row) => row.id);
  }

  async deleting(owner: UserId): Promise<readonly string[]> {
    const rows = await this.database
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", owner)
      .where("deleting", "=", true)
      .orderBy("id")
      .execute();
    return rows.map(({ id }) => id);
  }

  async owner(pluginId: string): Promise<UserId | null> {
    const plugin = await this.database
      .selectFrom("plugins")
      .select("ownerId")
      .where("id", "=", pluginId)
      .where("deleting", "=", false)
      .executeTakeFirst();
    return plugin?.ownerId ?? null;
  }

  async versionForDeployment(
    tx: Transaction<DatabaseSchema>,
    pluginId: string,
    deploymentId: string,
  ): Promise<number | null> {
    const version = await tx
      .selectFrom("pluginVersions")
      .select("version")
      .where("pluginId", "=", pluginId)
      .where("prunedAt", "is", null)
      .where(sql<boolean>`sandbox->>'deploymentId' = ${deploymentId}`)
      .executeTakeFirst();
    return version?.version ?? null;
  }

  async referencedDigests(): Promise<{
    readonly html: readonly string[];
    readonly blobs: readonly string[];
  }> {
    const rows = await sql<{ kind: "html" | "blobs"; digest: string }>`
      select 'html' as kind, pages->>'sha256' as digest from plugin_versions where pages ? 'sha256'
      union select 'blobs', file->>'sha256' from plugin_versions
        cross join lateral jsonb_each(pages->'bundle') entry(path, file)
      union select 'blobs', file->>'sha256' from ui_builds
        cross join lateral jsonb_each(screens->'bundle') entry(path, file)
    `.execute(this.database);
    const html: string[] = [];
    const blobs: string[] = [];
    for (const { kind, digest } of rows.rows)
      if (digest) (kind === "html" ? html : blobs).push(digest);
    return { html, blobs };
  }
}
