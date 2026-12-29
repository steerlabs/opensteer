import { lockPluginChannels, endPluginChannels } from "./channel-deliveries.js";
import { lockGrantHolders, endGrantResource } from "./grant-end.js";
import { isDeepStrictEqual } from "node:util";
import {
  assertHomeTakesChanges,
  commandNotFoundMessage,
  pluginUnavailable,
} from "./resource-access.js";
import { wholeCompanyOf } from "./company.js";
import {
  assertPluginSourceAllowed,
  companyPluginStanding,
  companyRefusal,
  refusedPlugins,
  type CompanyPluginStanding,
} from "./plugin-company.js";
import { lockPersonalSyncState, withPersonalReadTransaction } from "./personal-transaction.js";
import { publishThreadCard } from "./message-visibility.js";
import { transcriptPreview } from "./transcript-store.js";
import { TabStore } from "./tab-store.js";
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
  type PluginInstallation,
  endInstallationGrants,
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
import type { LocalMcpLaunch } from "@opensteer/integration-core";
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
  PluginSourceSchema,
  companyGives,
  companyPluginKey,
  type DeviceId,
  type PluginSource,
  type UserId,
  type RunId,
  type RunnerId,
  type ThreadId,
} from "@opensteer/core";
import type { DatabaseSchema, PluginStaticPages } from "./schema.js";
import { idempotencyConflict, jsonValue, lockCommandIdempotency } from "./store-primitives.js";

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
  readonly installations: readonly PluginInstallation[];
  readonly hosted: PluginHostedRecord | null;
  readonly shared: boolean;
  readonly access: "all" | "off";
  readonly author: "catalog" | "agent";
  /** What the company says of it; `access` and what agents may do follow it. */
  readonly company: CompanyPluginStanding;
}

export type PluginInventoryInstallation = PluginInstallation & {
  /** The chat channel that runs through it, such as `imessage`. */
  readonly channel: string | null;
  /** Whether it answers there: at the active version, or a Mac's app at the version that Mac has. */
  readonly answers: boolean;
  /** The macOS permissions the version there asks for. */
  readonly asks: readonly string[];
  /** What its computer last said macOS allows the plugin's own app, by permission. */
  readonly permissions: Readonly<Record<string, string>> | null;
};

export interface PluginInventoryItem {
  readonly id: string;
  readonly name: string;
  readonly threadId: ThreadId | null;
  readonly namespace: string | null;
  readonly description: string | null;
  readonly version: number;
  readonly activationGeneration: number;
  readonly sandbox: boolean;
  readonly pages: boolean;
  readonly server: boolean;
  readonly serverKind: PluginServerDescriptor["kind"] | null;
  readonly transportId: string | null;
  readonly decision?: import("@opensteer/core").AccessDecision | null;
  readonly pageSource: PluginPageSource;
  readonly placement: PluginPlacement | null;
  readonly installations: readonly PluginInventoryInstallation[];
  /** What its server part is: the Mac app an `app` is, the systems it says it runs on, its secrets. */
  readonly serverApp: { readonly bundleId: string; readonly name: string } | null;
  readonly serverPlatforms: readonly ("macos" | "windows" | "linux")[] | null;
  readonly serverSecrets: number;
  /** The computer the plugin's page is on: its server's, or the Home's own. */
  readonly pageComputerId: RunnerId | null;
  readonly hosted: Pick<PluginHostedRecord, "status" | "kind"> | null;
  readonly shared: boolean;
  readonly access: "all" | "off";
  readonly author: "catalog" | "agent";
  readonly source: PluginSource;
  /** What the Home last installed of it from the catalog or for the company; else null. */
  readonly upstream: InstalledSource | null;
  readonly company: CompanyPluginStanding;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PluginInventoryCursor {
  readonly name: string;
  readonly id: string;
}

export interface PluginInventoryInput {
  /** Only the plugins on this computer. */
  readonly deviceId?: DeviceId;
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
  readonly pluginId: string;
  readonly version: number;
  readonly activationGeneration: number;
  readonly retiredServer: PluginPlacedServer | null;
  readonly otherRetiredServers?: readonly PluginPlacedServer[];
  readonly revokedAccess: readonly string[];
  /** The command it answers, where its publisher named one: no other command under its key. */
  readonly command?: string;
}

export interface PluginReserveInput {
  readonly ownerId: UserId;
  readonly pluginId?: string;
  /** The version the new one was made from, where its publisher said. */
  readonly expectedVersion?: number;
  readonly name: string;
  readonly callerKey: string;
  readonly publishKey: string;
  /** A digest of the exact command the key was given to. */
  readonly command?: string;
  /** Where a new plugin comes from; an agent or the person made one that does not say. */
  readonly source?: PluginSource;
  /** The company's own change, which alone may touch what it gave. */
  readonly company?: true;
  readonly namespace?: string | null;
  readonly description?: string | null;
  readonly threadId?: ThreadId | null;
  readonly runId?: RunId | null;
  readonly originConnectionId?: string | null;
  readonly admit?: PluginAdmission;
}

/** A version whose server starts from a stored package. */
export interface PluginLaunchPackage {
  readonly pluginId: string;
  readonly version: number;
  readonly digest: string;
  readonly launch: Extract<LocalMcpLaunch, { readonly type: "stdio" | "streamable-http" }>;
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
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly nextVersion: number;
  /** As reserved with, and compared again: the person may have gone back a version meanwhile. */
  readonly expectedVersion?: number;
  readonly callerKey: string;
  readonly publishKey: string;
  readonly command?: string;
  readonly name: string;
  readonly namespace?: string | null;
  readonly description?: string | null;
  /** The catalog document this version is, which the commit records as what is installed. */
  readonly upstream?: PluginUpstream;
  /** The same content on another computer: a plugin at its installed version stays at it. */
  readonly moved?: true;
  readonly threadId?: ThreadId | null;
  readonly runId?: RunId | null;
  readonly author?: "catalog" | "agent";
  readonly stagedServer?: PluginStagedServer;
  readonly binding?: Omit<PluginBindingRequest, "userId" | "pluginId">;
  readonly identity?: CommandIdentity;
  readonly admit?: PluginAdmission;
}

export interface PluginUpstream {
  /** The catalog's ID, or for a plugin that is only the company's, its key there. */
  readonly id: string;
  readonly origin?: "company";
  /** The company gives it: one the person had from the catalog becomes the company's with this. */
  readonly company?: { readonly key: string };
  /** The SHA-256 of the document, as the catalog lists it. */
  readonly digest: string;
  /** A plugin every Home gets: Personal settings remember that this one did. */
  readonly default?: true;
  /** The person asked for it over a version they or an agent made, or rolled back to. */
  readonly asked?: true;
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

/** Refuses to put a version made from another one in the place of the active one. */
function assertExpectedVersion(
  { activeVersion }: { readonly activeVersion: number | null },
  { expectedVersion }: { readonly expectedVersion?: number },
) {
  if (expectedVersion !== undefined && expectedVersion !== activeVersion)
    throw new OpensteerError({
      code: "conflict",
      reason: "plugin-version-changed",
      message: `Version ${activeVersion} is active now, not ${expectedVersion}: someone else changed this plugin meanwhile. Bring your change into version ${activeVersion}, so theirs is kept, then publish with expectedVersion ${activeVersion}.`,
    });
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
    .where(sql<boolean>`${pluginUnavailable} is not true`);
}

const shared = sql<boolean>`exists (
  select 1 from plugin_access access where access.plugin_id = plugin.id
    and access.revoked_at is null and (access.expires_at is null or access.expires_at > now())
)`.as("shared");

/** A plugin's name as it is kept. */
export function pluginName(name: string) {
  return outsideName(AppNameSchema.parse(name), 160) || "Plugin";
}

function validateParts(parts: PluginParts) {
  if (!parts.sandbox && !parts.pages && !parts.server)
    throw new OpensteerError({ code: "bad_request", message: "Publish at least one plugin part." });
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
      (sha256 && !/^[a-f0-9]{64}$/u.test(sha256)) ||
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

export type CatalogSource = Extract<PluginSource, { origin: "catalog" }>;
/** A plugin the Home installs and updates from somewhere: our catalog, or the company's rules. */
export type InstalledSource = CatalogSource | Extract<PluginSource, { origin: "company" }>;
/** What the Home last installed of a plugin; null for one that nothing updates. */
export function installedUpstream(plugin: { readonly source: unknown }): InstalledSource | null {
  const source = PluginSourceSchema.safeParse(plugin.source).data;
  return source?.origin === "catalog" || source?.origin === "company" ? source : null;
}

/** A plugin the company gave this Home. */
export interface CompanyPluginRow {
  readonly id: string;
  readonly name: string;
  readonly activeVersion: number;
  /** Its key in the company's rules. */
  readonly key: string;
  readonly source: InstalledSource;
}

/**
 * The source a version from the catalog or for the company leaves its plugin with. It goes onto a plugin only while
 * the active version is still the one the Home installed: one somebody made since, or went back
 * to, stays theirs until the person asks.
 */
function recordUpstream(
  plugin: { readonly source: unknown; readonly activeVersion: number | null },
  version: number,
  { id, digest, asked, origin, company }: PluginUpstream,
): PluginSource {
  const source = installedUpstream(plugin);
  const key = companyPluginKey(source);
  if (
    !source ||
    source.origin !== (origin ?? "catalog") ||
    source.id !== id ||
    (key !== null && key !== company?.key) ||
    (plugin.activeVersion !== null && !asked && source.installed.version !== plugin.activeVersion)
  )
    throw versionChanged();
  const installed = { version, digest };
  if (source.origin === "company") return { ...source, installed };
  return {
    ...source,
    installed,
    ...(company && key === null ? { company: { key: company.key, own: true } } : {}),
  };
}

/** The plugin each default is, by catalog ID: null once the person removed it. */
async function lockDefaults(tx: Transaction<DatabaseSchema>, owner: UserId) {
  return tx
    .selectFrom("personalSettings")
    .select("defaultPlugins")
    .where("singletonKey", "=", "personal")
    .where("ownerId", "=", owner)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * What a change of a plugin locks before the agent that asked for it is admitted
 * (`lockGrantHolders`): the command's key, which plugins are defaults, then every connection.
 */
async function lockBeforeAdmission(
  tx: Transaction<DatabaseSchema>,
  { ownerId, identity }: { readonly ownerId: UserId; readonly identity?: CommandIdentity },
  defaults = false,
) {
  if (identity) await lockCommandIdempotency(tx, identity.requestedBy, identity.idempotencyKey);
  const settings = defaults ? await lockDefaults(tx, ownerId) : undefined;
  await lockGrantHolders(tx, ownerId);
  return settings;
}

async function writeDefaults(
  tx: Transaction<DatabaseSchema>,
  defaultPlugins: Record<string, string | null>,
) {
  await tx
    .updateTable("personalSettings")
    .set({ defaultPlugins: jsonValue(defaultPlugins) })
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

  /** Every plugin from the catalog the person has, by the catalog's ID. */
  async fromCatalog(owner: UserId, database: Kysely<DatabaseSchema> = this.database) {
    const rows = await database
      .selectFrom("plugins")
      .select(["id", "source", "activeVersion"])
      .where("ownerId", "=", owner)
      .where("deleting", "=", false)
      .where("activeVersion", "is not", null)
      .where(sql<string>`source->>'origin'`, "=", "catalog")
      .orderBy("id")
      .$narrowType<{ activeVersion: NotNull }>()
      .execute();
    return rows.flatMap(({ id, activeVersion, ...row }) => {
      const source = installedUpstream(row);
      return source?.origin === "catalog" ? [{ id, activeVersion, source }] : [];
    });
  }

  /** Every plugin the company gave this Home, also one its rules do not name any more. */
  async ofCompany(owner: UserId, database = this.database): Promise<CompanyPluginRow[]> {
    const rows = await database
      .selectFrom("plugins")
      .select(["id", "name", "source", "activeVersion"])
      .where("ownerId", "=", owner)
      .where("deleting", "=", false)
      .where("activeVersion", "is not", null)
      .where(sql<boolean>`(source->>'origin' = 'company' or source->'company' is not null)`)
      .orderBy("id")
      .$narrowType<{ activeVersion: NotNull }>()
      .execute();
    return rows.flatMap((row) => {
      const source = installedUpstream(row);
      const key = companyPluginKey(source);
      return source && key !== null ? [{ ...row, source, key }] : [];
    });
  }

  /**
   * Makes a plugin the person has from the catalog the company's while its rules give the same one,
   * as it is: its accounts, schedules, data and rules stay, and nothing of it stops. Once they do
   * not, it is the person's again. One they changed becomes the company's with its next version
   * (`recordUpstream`), and one that still holds the company's secrets waits until it does not.
   * While the company is suspended nothing changes hands. Returns the plugins whose owner changed.
   */
  async followCompany(owner: UserId): Promise<string[]> {
    const { current } = wholeCompanyOf(this.database);
    if (!current || current.suspended) return [];
    const rules = current.rules?.plugins;
    const keys = new Map(
      [...(rules ?? [])].flatMap(([key, { from }]) =>
        from.kind === "catalog" ? [[from.id, key] as const] : [],
      ),
    );
    const change = ({
      source,
      activeVersion,
    }: {
      source: CatalogSource;
      activeVersion: number;
    }) => {
      const { company, ...own } = source;
      const key = keys.get(source.id);
      const given = key && { ...own, company: { key, own: true as const } };
      if (company) {
        const entry = rules?.get(company.key);
        const stays = !company.own || source.provided || (entry && companyGives(entry, source));
        return stays ? undefined : given || own;
      }
      return activeVersion === source.installed.version ? given || undefined : undefined;
    };
    const due = (await this.fromCatalog(owner)).filter((plugin) => change(plugin));
    if (!due.length) return [];
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await assertHomeTakesChanges(tx);
      const followed: string[] = [];
      for (const { id } of due) {
        const plugin = await lockPlugin(tx, owner, id).catch(() => undefined);
        const source = plugin && installedUpstream(plugin);
        if (!plugin?.activeVersion || source?.origin !== "catalog") continue;
        const next = change({ source, activeVersion: plugin.activeVersion });
        if (!next) continue;
        await tx
          .updateTable("plugins")
          .set({ source: jsonValue(next) })
          .where("id", "=", id)
          .execute();
        followed.push(id);
      }
      if (followed.length) mutation.bumpResource("plugin");
      return followed;
    });
  }

  /** Records what of the company's secrets and origins a plugin was last set up with; null: none. */
  async setProvided(owner: UserId, pluginId: string, provided: string | null): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      await assertHomeTakesChanges(tx);
      const source = installedUpstream(await lockPlugin(tx, owner, pluginId));
      if (!source) return;
      const { provided: _earlier, ...rest } = source;
      await tx
        .updateTable("plugins")
        .set({ source: jsonValue(provided === null ? rest : { ...rest, provided }) })
        .where("id", "=", pluginId)
        .execute();
    });
  }

  /**
   * A Home has one copy of a catalog plugin: the catalog opens that one and offers no other. A Home
   * with two from before keeps both, and each is updated by itself.
   */
  async #refuseCopy(
    tx: Transaction<DatabaseSchema>,
    { ownerId, name }: Pick<PluginReserveInput, "ownerId" | "name">,
    catalogId: string,
  ) {
    const installed = await this.fromCatalog(ownerId, tx);
    if (installed.some(({ source }) => source.id === catalogId))
      throw new OpensteerError({
        code: "conflict",
        message: `${pluginName(name)} is already installed.`,
      });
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
        if (!input.company) assertPluginSourceAllowed(tx, plugin.source, "changed");
        assertExpectedVersion(plugin, input);
        return { kind: "reserved", pluginId: plugin.id, nextVersion: plugin.latestVersion + 1 };
      }
      if (!input.company) assertPluginSourceAllowed(tx, null, "changed");
      if (input.source?.origin === "catalog") await this.#refuseCopy(tx, input, input.source.id);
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
          source: jsonValue(input.source ?? { origin: "agent" }),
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
    const defaults = await lockBeforeAdmission(tx, input, input.upstream?.default);
    return administrationCommand(tx, input.identity, async () => {
      await input.admit?.(tx);
      const replay = await this.#replay(tx, input);
      if (replay) return replay;
      validateParts(input);
      const app = input.server?.kind === "app" ? input.server : undefined;
      if (Boolean(input.server) !== Boolean(input.stagedServer) && !app)
        throw new OpensteerError({
          code: "conflict",
          message: "The plugin's server generation is not staged.",
        });
      const bind = await this.#prepareBinding(tx, input);
      await lockPluginChannels(tx, input.pluginId);
      await lockCardThreads(tx, input.pluginId, input.threadId);
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId, { draft: true });
      if (!input.upstream?.company)
        assertPluginSourceAllowed(tx, plugin.source, input.moved ? "run" : "changed");
      assertExpectedVersion(plugin, input);
      if (plugin.latestVersion + 1 !== input.nextVersion) throw versionChanged();
      if (!plugin.activeVersion && plugin.creationKey !== draftKey(input)) throw versionChanged();
      const version = plugin.latestVersion + 1;
      const upstream = installedUpstream(plugin);
      const source = input.upstream
        ? recordUpstream(plugin, version, input.upstream)
        : input.moved && upstream?.installed.version === plugin.activeVersion
          ? { ...upstream, installed: { ...upstream.installed, version } }
          : undefined;
      if (input.upstream && plugin.activeVersion === null) {
        // Another install of it may have landed while this one was built.
        await this.#refuseCopy(tx, input, input.upstream.id);
        if (defaults)
          await writeDefaults(tx, { ...defaults.defaultPlugins, [input.upstream.id]: plugin.id });
      }
      // The catalog's name is only the first one: the person may have given it theirs.
      const name =
        input.upstream && plugin.activeVersion !== null ? plugin.name : pluginName(input.name);
      const priorPlacement = await new PluginServerStore(tx).get(
        input.ownerId,
        input.stagedServer?.installationId ?? input.pluginId,
      );
      if (priorPlacement && priorPlacement.pluginId !== input.pluginId) throw versionChanged();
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
        ((previousServer?.kind === "app" &&
          (input.server.kind !== "app" ||
            input.server.launch.bundleId !== previousServer.launch.bundleId)) ||
          (input.server.transportId ?? null) !== (previousServer?.transportId ?? null) ||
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
          ...(source ? { source: jsonValue(source) } : {}),
        })
        .where("id", "=", plugin.id)
        .execute();
      await pruneInactivePayloads(tx, plugin.id, version);
      const servers = new PluginServerStore(tx);
      const placement = input.stagedServer
        ? await servers.promoteStage(
            tx,
            input.stagedServer.installationId ?? plugin.id,
            version,
            input.stagedServer,
          )
        : null;
      const [first, ...otherRetiredServers] =
        placement || app ? [] : await servers.installations(input.ownerId, plugin.id);
      const retiredServer = first ? await this.#retire(tx, plugin.id, first) : null;
      // A page nobody else can open any more ends the Home's own links. A cloud copy is a
      // version the person shipped: its links stay with it until they end them there.
      const revokedAccess = isShareablePage(input.pageSource)
        ? []
        : await revokePluginAccess(tx, plugin.id, "local");
      if (placement && placement.version === version && input.stagedServer)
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
        ...(otherRetiredServers.length ? { otherRetiredServers } : {}),
        revokedAccess,
        ...(input.command ? { command: input.command } : {}),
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
    await lockBeforeAdmission(tx, input);
    return administrationCommand(tx, input.identity, async () => {
      await input.admit?.(tx);
      const bind = await this.#prepareBinding(tx, input);
      await lockPluginChannels(tx, input.pluginId);
      await lockCardThreads(tx, input.pluginId);
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId);
      assertPluginSourceAllowed(tx, plugin.source, "changed");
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
      const servers = new PluginServerStore(tx);
      const placements: PluginPlacedServer[] = await servers.installations(
        input.ownerId,
        plugin.id,
      );
      if (!placements.length) {
        const retired = await servers.get(input.ownerId, plugin.id);
        // An app is on wherever it is placed: a rollback never puts it back on a Mac it left.
        if (retired?.suspended && version.server?.kind !== "app") placements.push(retired);
      }
      const app = version.server?.kind === "app";
      // One a Mac is taking over now fails at its own commit: this is the version by then.
      if (!app && placements.some((row) => row.staged)) throw versionChanged();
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
      let retiredServer: PluginPlacedServer | null = null;
      for (const prior of placements) {
        const sameServer = Boolean(
          version.server &&
          prior &&
          !prior.retired &&
          isDeepStrictEqual(prior.descriptor, version.server),
        );
        if (!version.server) {
          retiredServer ??= await this.#retire(tx, plugin.id, prior);
        } else if (prior && !sameServer) {
          // Each Mac goes on with the app it has until it has this one.
          if (app) continue;
          // Online servers were stopped before activation. A running MCP installation
          // that was offline keeps its generation and intent until reconnect reconciles it.
          if (
            !prior.retired &&
            prior.desiredState === "running" &&
            prior.descriptor?.kind !== "start" &&
            (version.server.kind === "launch" || version.server.kind === "attach")
          )
            continue;
          await servers.activatePlacement(tx, prior, version.version, version.server);
        } else if (prior) {
          await tx
            .updateTable("pluginServers")
            .set({ version: version.version, updatedAt: new Date() })
            .where("installationId", "=", prior.installationId)
            .execute();
        }
        if (sameServer)
          await carryPluginServerCatalogue(tx, prior, {
            version: version.version,
            generation: prior.generation,
          });
      }
      const revokedAccess = isShareablePage(version.pageSource)
        ? []
        : await revokePluginAccess(tx, plugin.id, "local");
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
    for (const placement of await tx
      .selectFrom("pluginServers")
      .selectAll()
      .where("pluginId", "=", pluginId)
      .where("retired", "=", false)
      .orderBy("installationId")
      .forNoKeyUpdate()
      .execute())
      await endInstallationGrants(tx, placement);
    await tx
      .updateTable("pluginServers")
      .set({
        retired: true,
        suspended: true,
        desiredState: "stopped",
        launchPending: false,
        launchDigest: null,
        updatedAt: new Date(),
      })
      .where("pluginId", "=", pluginId)
      .where("retired", "=", false)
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
          .on(
            sql<boolean>`placement.installation_id = (select p.installation_id from plugin_servers p where p.plugin_id=plugin.id and not p.retired order by p.installation_id=p.plugin_id desc, p.installation_id limit 1)`,
          )
          .on("placement.retired", "=", false),
      )
      .leftJoin("pluginAgentSettings as settings", (join) =>
        join
          .onRef("settings.pluginId", "=", "plugin.id")
          .onRef("settings.ownerUserId", "=", "plugin.ownerId"),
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
        "plugin.source",
        "plugin.createdAt",
        "plugin.updatedAt",
        "version.pageSource",
        "settings.decision",
      ])
      .select([
        sql<boolean>`version.sandbox is not null`.as("sandbox"),
        sql<boolean>`version.pages is not null`.as("pages"),
        sql<boolean>`version.server is not null`.as("server"),
        sql<PluginInventoryItem["serverKind"]>`version.server->>'kind'`.as("serverKind"),
        sql<string | null>`version.server->>'transportId'`.as("transportId"),
        sql<PluginInventoryItem["serverApp"]>`case when version.server->>'kind'='app' then
          json_build_object('bundleId', version.server#>>'{launch,bundleId}', 'name', version.server#>>'{launch,name}') end`.as(
          "serverApp",
        ),
        sql<PluginInventoryItem["serverPlatforms"]>`version.server->'platforms'`.as(
          "serverPlatforms",
        ),
        sql<number>`coalesce(jsonb_array_length(version.server#>'{launch,secrets}'),0)`.as(
          "serverSecrets",
        ),
        sql<
          PluginInventoryItem["access"]
        >`case when ${pluginUnavailable} then 'off' else 'all' end`.as("access"),
        sql<PluginInventoryItem["author"]>`coalesce(settings.author, 'agent')`.as("author"),
        sql<PluginInventoryItem["hosted"]>`case when hosted.plugin_id is not null then
          json_build_object('kind', hosted.kind, 'status', hosted.status) end`.as("hosted"),
        sql<PluginPlacement | null>`case when placement.plugin_id is not null then json_build_object(
          'installationId', placement.installation_id, 'pluginId', placement.plugin_id, 'computerId', placement.computer_id, 'version', placement.version,
          'port', placement.port, 'generation', placement.generation, 'desiredState', placement.desired_state,
          'retired', placement.retired, 'lastError', placement.last_error, 'launchPending', placement.launch_pending,
          'launchDigest', placement.launch_digest) end`.as("placement"),
        sql<PluginInventoryInstallation[]>`(select coalesce(json_agg(json_build_object(
          'installationId', installed.installation_id, 'pluginId', installed.plugin_id, 'computerId', installed.computer_id, 'version', installed.version,
          'port', installed.port, 'generation', installed.generation, 'desiredState', installed.desired_state,
          'retired', installed.retired, 'lastError', installed.last_error, 'launchPending', installed.launch_pending,
          'deviceId', (select device_id from device_drivers where runner_id=installed.computer_id and role='self' and detached_at is null),
          'deviceName',(select d.name from devices d join device_drivers driver on driver.device_id=d.id where driver.runner_id=installed.computer_id and driver.role='self' and driver.detached_at is null),
          'accessPolicy',(select d.access_policy from devices d join device_drivers driver on driver.device_id=d.id where driver.runner_id=installed.computer_id and driver.role='self' and driver.detached_at is null and d.removed_at is null),
          'accessRule', installed.access_rule, 'accessLevel', installed.access_level, 'accessTools', installed.access_tools,
          'channel',(select channel.provider from channel_connections channel where channel.plugin_installation_id=installed.installation_id and channel.status<>'revoked' limit 1),
          'answers', coalesce(installed.version = plugin.active_version or placed.server->>'kind' = 'app', false),
          'asks', coalesce(placed.server->'permissions', '[]'::jsonb),
          'permissions',(select d.facts->'plugins'->(placed.server#>>'{launch,bundleId}') from devices d join device_drivers driver on driver.device_id=d.id where driver.runner_id=installed.computer_id and driver.role='self' and driver.detached_at is null),
          'launchDigest', installed.launch_digest) order by installed.installation_id=installed.plugin_id desc, installed.installation_id),'[]'::json) from plugin_servers installed
          left join plugin_versions placed on (placed.plugin_id, placed.version) = (installed.plugin_id, installed.version)
          where installed.plugin_id=plugin.id and not installed.retired)`.as("installations"),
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
    if (input.deviceId !== undefined)
      query = query.where(
        sql<boolean>`exists(select 1 from plugin_servers i join device_drivers driver on driver.runner_id=i.computer_id
          where i.plugin_id=plugin.id and not i.retired and driver.role='self' and driver.detached_at is null and driver.device_id=${input.deviceId})`,
      );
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
          and (coalesce(version.server->>'transportId', version.plugin_id) = ${input.serverProviderId}
          or exists(select 1 from plugin_servers i where i.plugin_id=plugin.id and i.installation_id <> plugin.id and i.installation_id=${input.serverProviderId} and not i.retired))`,
      );
    const rows = await query
      .orderBy(sql`lower(plugin.name)`)
      .orderBy("plugin.id")
      .limit(limit + 1)
      .execute();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    const items = rows
      .slice(0, limit)
      .map(({ sortName: _sortName, activationGeneration, ...row }) => {
        const company = companyPluginStanding(database, row.source);
        return {
          ...row,
          ...(company.refused === null
            ? {}
            : { access: "off" as const, decision: "refuse" as const }),
          company,
          source: PluginSourceSchema.safeParse(row.source).data ?? { origin: "agent" as const },
          upstream: installedUpstream(row),
          activationGeneration: Number(activationGeneration),
        };
      });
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
        .selectFrom("pluginAgentSettings as settings")
        .select(pluginUnavailable.as("off"))
        .where("ownerUserId", "=", owner)
        .where("pluginId", "=", pluginId)
        .executeTakeFirst();
      const installations = await new PluginServerStore(tx).installations(owner, pluginId);
      const placed = installations[0];
      const hosted = await new PluginHostingStore(tx).get(owner, pluginId);
      const company = companyPluginStanding(tx, plugin.source);
      return {
        ...plugin,
        activationGeneration: Number(plugin.activationGeneration),
        version: stored,
        installations: installations.map((row) => ({
          ...pluginPlacement(row),
          deviceId: row.deviceId,
          deviceName: row.deviceName,
          accessPolicy: row.accessPolicy,
          accessRule: row.accessRule,
          accessLevel: row.accessLevel,
          accessTools: row.accessTools,
        })),
        placement:
          placed && (version === undefined || placed.version === stored.version) && !placed.retired
            ? pluginPlacement(placed)
            : null,
        hosted,
        access: settings?.off || company.refused !== null ? "off" : "all",
        author: stored.author,
        company,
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
    const packages = await activeEnabledVersions(this.database, owner)
      .select(["plugin.id", "plugin.name", "version.packageDigest as digest"])
      .where("version.packageDigest", "is not", null)
      .where("version.packageManifest", "is not", null)
      .orderBy("plugin.id")
      .$narrowType<{ digest: NotNull }>()
      .execute();
    const refused = await refusedPlugins(this.database, owner);
    return packages.filter(({ id }) => !refused.has(id));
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

  /** The versions whose server starts from a package, with how it starts. */
  async launchPackages(): Promise<readonly PluginLaunchPackage[]> {
    const { rows } = await sql<PluginLaunchPackage>`select plugin_id, version,
        server->'launch' as launch, server->'launch'->>'packageDigest' as digest
      from plugin_versions
      where pruned_at is null and server->'launch'->>'packageDigest' is not null
      order by plugin_id, version`.execute(this.database);
    return rows;
  }

  /** Names the package one version's server starts from by `to`, where it was `from`. */
  async replaceLaunchPackage(input: {
    readonly pluginId: string;
    readonly version: number;
    readonly from: string;
    readonly to: string;
    readonly format: string;
  }) {
    await commitPersonalMutation(this.database, (tx) =>
      sql`update plugin_versions set
        package_format = case when package_digest = ${input.from} then ${input.format} else package_format end,
        package_digest = case when package_digest = ${input.from} then ${input.to} else package_digest end,
        server = jsonb_set(server, '{launch,packageDigest}', to_jsonb(${input.to}::text))
          || case when server ? 'snapshotDigest'
            then jsonb_build_object('snapshotDigest', ${input.to}::text) else '{}'::jsonb end
        where plugin_id = ${input.pluginId} and version = ${input.version}
          and server->'launch'->>'packageDigest' = ${input.from}`.execute(tx),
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
    return sandbox && (await companyRefusal(this.database, pluginId)) === null
      ? { ...sandbox, activationGeneration: Number(sandbox.activationGeneration) }
      : null;
  }

  async rename(
    owner: UserId,
    pluginId: string,
    name: string,
    identity?: CommandIdentity,
    /** The company's own name for a plugin it gave, which alone may be put on one. */
    company?: true,
  ): Promise<void> {
    await commitPersonalMutation(this.database, (tx, mutation) =>
      administrationCommand(tx, identity, async () => {
        await lockCardThreads(tx, pluginId);
        if (company) await assertHomeTakesChanges(tx);
        const { source } = await lockPlugin(tx, owner, pluginId);
        if (!company) assertPluginSourceAllowed(tx, source, "renamed");
        await renamePluginRecord(tx, mutation, pluginId, name);
      }),
    );
  }

  async markDeleting(owner: UserId, pluginId: string, admit?: PluginAdmission): Promise<void> {
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      const defaults = await lockBeforeAdmission(tx, { ownerId: owner }, true);
      await admit?.(tx);
      const owned = await tx
        .selectFrom("plugins")
        .select("id")
        .where("id", "=", pluginId)
        .where("ownerId", "=", owner)
        .executeTakeFirst();
      if (!owned) throw pluginMissing();
      await new TabStore(tx).removeTabs(tx, pluginId);
      await lockPluginChannels(tx, pluginId);
      await lockCardThreads(tx, pluginId);
      const plugin = await lockPlugin(tx, owner, pluginId, { deleting: true });
      if (plugin.deleting) return;
      await endGrantResource(tx, owner, { kind: "plugin", pluginId });
      await endPluginChannels(tx, pluginId);
      if (defaults && Object.values(defaults.defaultPlugins).includes(pluginId))
        await writeDefaults(
          tx,
          Object.fromEntries(
            Object.entries(defaults.defaultPlugins).map(([key, id]) => [
              key,
              id === pluginId ? null : id,
            ]),
          ),
        );
      await tx.updateTable("plugins").set({ deleting: true }).where("id", "=", pluginId).execute();
      // Its own connection has ended by what it now is: its Disconnect starts once this commits.
      pluginBindingChanged(tx, owner);
      const servers = await tx
        .selectFrom("pluginServers")
        .select("installationId")
        .where("pluginId", "=", pluginId)
        .orderBy("installationId")
        .forNoKeyUpdate()
        .execute();
      if (servers.length)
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
          .where((eb) =>
            eb.or([
              eb("resourceId", "=", pluginId),
              eb(
                "resourceId",
                "in",
                eb
                  .selectFrom("pluginServers")
                  .select("installationId")
                  .where("pluginId", "=", pluginId),
              ),
            ]),
          )
          .where("terminalEvidenceAt", "is", null)
          .$if(!options?.draft, (query) => query.where("backend", "<>", "hosted"))
          .executeTakeFirst();
        const placement = await tx
          .selectFrom("pluginServers")
          .select("installationId")
          .where("pluginId", "=", pluginId)
          .where((eb) => eb.or([eb("staged", "is not", null), eb("launchPending", "=", true)]))
          .executeTakeFirst();
        if (open || placement) return false;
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
