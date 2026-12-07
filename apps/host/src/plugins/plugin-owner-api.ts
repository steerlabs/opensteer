import type { Command } from "@opensteer/protocol/command-table";
import { createHash } from "node:crypto";
import { KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { z } from "zod";
import { pluginIconRefOf } from "./plugin-icons.js";
import {
  ownerManagementResults,
  EngineScheduledRunSchema,
  EngineScheduledApprovalSchema,
  EngineWorkflowRunSchema,
  EngineWorkflowRunPageSchema,
  EngineWebhookSetupSchema,
  EngineWebhookSchema,
} from "./engine-feature-schemas.js";
import {
  OpensteerError,
  raisedBeforeEffect,
  type App,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { callerLineage } from "../mcp/agent-caller.js";
import {
  pluginDetailPageMax,
  pluginDetailPreview,
  pluginLocalToolsMax,
  pluginReads,
  pluginRunsMax,
  pluginToolsMax,
  pluginsInstalledPageMax,
  rpcSuccess,
  type HostApiHandlers,
  type HostApiServerContext,
  appShareNext,
  type PluginChange,
  type PluginResourceCategory,
  type PluginServerSummaryView,
  type PluginServerView,
  type PluginsInstalledFilter,
  type PluginCommand,
  type PluginCommandResult,
  type PluginEngineStateView,
  type PluginLocalToolView,
  type InstalledPluginView,
  type PluginRequirementView,
  type PluginSummaryView,
  type PluginToolView,
  type PluginVersionView,
} from "@opensteer/protocol";
import { admitPluginServerCommand } from "@opensteer/database";
import type {
  AgentConnectionStore,
  AuthoritySubject,
  CommandIdentity,
  PluginAgentStore,
  PluginBindingRequest,
} from "@opensteer/database";
import { PluginRegistryStore } from "@opensteer/database";
import { IntegrationServerIdSchema } from "@opensteer/integration-core/ids";
import { requireSession } from "../server/rpc-context.js";
import {
  PluginServiceError,
  ConsentSchema,
  type EngineAccountMetadata,
  type PluginCaller,
  type PluginConsent,
  type PluginInput,
  type PluginJson,
} from "./engine-protocol.js";
import type { PluginService, PluginServiceState } from "./plugin-service.js";
import { keysetPage } from "./keyset-page.js";
import type { CommandAuthority } from "../commands/dispatch.js";
import type { CommandProposal } from "../commands/actor.js";
import { confirmedCommandFailure } from "../commands/command-effect.js";

type ServerCommand = Extract<
  PluginCommand,
  { type: "plugins.server.start" | "plugins.server.stop" }
>;
type PublishCommand = Extract<PluginCommand, { type: "plugins.publish" }>;
type ConnectionCommand = Extract<PluginCommand, { type: "plugins.connection.set" }>;
type PlaceCommand = Extract<PluginCommand, { type: "plugins.server.place" }>;
type HostedCommand = Extract<
  PluginCommand,
  { type: "plugins.hosted.deploy" | "plugins.hosted.cancel" | "plugins.hosted.remove" }
>;
type ShareCommand = Extract<
  PluginCommand,
  { type: "plugins.share.grant" | "plugins.share.revoke" }
>;
type RemoveCommand = Extract<PluginCommand, { type: "plugins.remove" }>;
type ActivateCommand = Extract<PluginCommand, { type: "plugins.version.activate" }>;
type PageSource = NonNullable<PublishCommand["pageSource"]>;
type ServerComponent = Awaited<ReturnType<PluginRegistryStore["reserveServerComponent"]>>;

function publicationKey(command: PublishCommand, ownerId: UserId, authority?: CommandAuthority) {
  return JSON.stringify([authority?.caller.key ?? ownerId, command.type, command.idempotencyKey]);
}

function invalidPublication(message: string) {
  return raisedBeforeEffect(new OpensteerError({ code: "bad_request", message }));
}

function selectPageSource<P extends PageSource>(
  requested: PageSource | undefined,
  eligible: readonly P[],
) {
  if (requested !== undefined) {
    const selected = eligible.find((source) => source === requested);
    if (!selected) throw invalidPublication("Choose a page source this publication provides.");
    return selected;
  }
  if (eligible.length > 1)
    throw invalidPublication("Choose pageSource when more than one part serves a page.");
  return eligible[0];
}

/**
 * The person's own authority over their plugins. Every call acts as the
 * personal owner; no caller context ever comes from a client.
 */
const owner: PluginCaller = { caller: "personal", mode: "automatic" };
/** The plugin's record and its served page changed: its open tabs and views reload. */
const pageChange = (pluginId: string) => ({ pluginIds: [pluginId], viewPluginIds: [pluginId] });
type LocalTool = Omit<PluginLocalToolView, "access" | "toolCount" | "readOnlyToolCount">;

type Service = Pick<
  PluginService,
  | "state"
  | "installedInventoryEmpty"
  | "installed"
  | "detail"
  | "detailSection"
  | "scheduleApprovals"
  | "catalogList"
  | "catalogDetail"
  | "icons"
  | "install"
  | "activate"
  | "remove"
  | "accounts"
  | "createApiKeyAccount"
  | "removeAccount"
  | "reviewAccountLink"
  | "linkAccount"
  | "unlinkAccount"
  | "manage"
  | "resourcesUpdate"
>;

export interface PluginOwnerApiOptions {
  readonly service: Service;
  /** The canonical inventory every plugin list and version list reads. */
  readonly registry: Pick<
    PluginRegistryStore,
    "enginePage" | "inventory" | "versions" | "engineVersion" | "pageActivation"
  > &
    Partial<Pick<PluginRegistryStore, "activeVersion">>;
  readonly published?: {
    readonly registry: Pick<
      PluginRegistryStore,
      | "backend"
      | "engineVersion"
      | "packageServer"
      | "enginePublishedVersion"
      | "admitPublication"
      | "rename"
    > &
      Partial<
        Pick<
          PluginRegistryStore,
          | "reserveServerComponent"
          | "serverBackend"
          | "serverToolNames"
          | "recordInterruptedSandboxPublication"
          | "componentBackend"
          | "sandboxPublication"
          | "pendingServerComponents"
          | "abandonServerComponent"
        >
      >;
    readonly apps: Pick<
      import("../apps/app-service.js").AppService,
      | "start"
      | "stop"
      | "delete"
      | "read"
      | "list"
      | "rename"
      | "grantAccess"
      | "revokeAccess"
      | "hostedLogs"
      | "rollback"
      | "publish"
      | "place"
      | "preparePages"
      | "deployHosted"
      | "cancelHosted"
      | "removeHosted"
    >;
    readonly servers: Pick<
      import("../local-servers/local-server-service.js").LocalServerService,
      | "requestState"
      | "place"
      | "activateVersion"
      | "prepareVersionActivation"
      | "setServerSecrets"
      | "serverSecrets"
    >;
    readonly packages: Pick<
      import("../local-servers/local-server-registry.js").LocalServerRegistry,
      "add" | "removePlugin" | "removePublishedServer"
    >;
    readonly deviceRunner: import("@opensteer/database").IntegrationPlatformStore["getDeviceSelfRunnerId"];
  };
  /** Reads a sandbox part's source from its folder inside Agent home for `plugins.publish`. */
  readonly folder?: (
    directory: string,
  ) => Promise<Extract<PluginInput<"install">, { readonly kind: "files" }>>;
  readonly pages?: import("./plugin-pages.js").PluginPages;
  readonly webhooks?: {
    service: Pick<PluginService, "webhook" | "readStream">;
    origin: () => Promise<string | undefined>;
  };
  readonly settings: Pick<PluginAgentStore, "settings" | "versionAuthors" | "setAccess">;
  readonly connections?: Pick<AgentConnectionStore, "bindPlugin" | "preparePluginBinding">;
  readonly bindingChanged?: (owner: UserId) => void;
  readonly database?: import("kysely").Kysely<import("@opensteer/database").DatabaseSchema>;
  readonly call?: import("./plugin-executions.js").PluginExecutions["callOwner"];
  /** Fulfils Requests waiting on this link; called after a person-reviewed link commits. */
  readonly accountLinked: (input: {
    owner: UserId;
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    consent: PluginConsent;
    settlementSessionId?: string;
  }) => Promise<void>;
  readonly assertOwner: (userId: UserId) => Promise<void>;
  /** The owner's device data apps and local servers in the plugin namespace, read live. */
  readonly localTools?: (owner: UserId, id?: string) => Promise<readonly LocalTool[]>;
  readonly cancelPlugin?: (owner: UserId, plugin: string) => Promise<void>;
  /** Tells the owner's clients to reread what they show. */
  readonly changed: (owner: UserId, change?: PluginChange) => void;
  /** A published version has a page: counted, anonymously, as the `app_publish` feature. */
  readonly pagePublished?: () => void;
}

const settingsRow = z.object({
  pluginId: z.string(),
  access: z.enum(["all", "read-only", "off"]),
  author: z.enum(["catalog", "agent"]),
  versionAuthors: z.record(z.string(), z.enum(["catalog", "agent"])),
});
type Settings = z.infer<typeof settingsRow>;

export function pluginEngineStateView(state: PluginServiceState): PluginEngineStateView {
  const status =
    state.status === "ready"
      ? "ready"
      : state.status === "starting" || state.status === "restarting"
        ? "starting"
        : state.status === "unavailable"
          ? "unavailable"
          : "idle";
  return {
    status,
    ...(state.unavailable ? { unavailable: state.unavailable } : {}),
    ...(status === "unavailable" && state.reason ? { reason: state.reason.slice(0, 500) } : {}),
  };
}

const requirementSchema = z.object({
  scope: z.enum(["app", "user"]),
  provider: z.string(),
  cardinality: z.enum(["one", "many"]),
  definition: z.object({ name: z.string().min(1) }).passthrough(),
});
function requirements(plugin: { requirements: { accounts: Record<string, unknown> } }) {
  return Object.entries(plugin.requirements.accounts).flatMap(([name, value]) => {
    return [[name, requirementSchema.parse(value)] as const];
  });
}

function authorOf(row: Settings | undefined, version: string | null) {
  return (version ? row?.versionAuthors[version] : undefined) ?? row?.author ?? "agent";
}

function summary(
  plugin: {
    id: string;
    name: string;
    slug: string;
    activeVersion: string | null;
    requirements: { accounts: Record<string, unknown>; icons?: unknown };
  },
  { links, readiness }: EngineAccountMetadata,
  row: Settings | undefined,
): Omit<PluginSummaryView, "version" | "hasPage" | "taskId" | "server" | "updatedAt"> {
  const required = requirements(plugin);
  const linked = required.filter(([name, r]) =>
    links.some((link) => link.requirement === name && link.scope === r.scope),
  );
  const states = Object.values(readiness).map(({ state }) => state);
  const accountReadiness = states.includes("consent-needs-review")
    ? "consent-needs-review"
    : states.includes("required-but-missing")
      ? "required-but-missing"
      : "usable";
  return {
    id: plugin.id,
    name: plugin.name.slice(0, 240),
    slug: plugin.slug.slice(0, 240),
    icon: null,
    iconRef: pluginIconRefOf(plugin.requirements.icons, "plugin"),
    author: authorOf(row, plugin.activeVersion),
    access: row?.access ?? "all",
    activeVersion: plugin.activeVersion,
    status:
      plugin.activeVersion === null
        ? "not-built"
        : accountReadiness === "usable"
          ? "ready"
          : "needs-account",
    accountReadiness,
    accounts: { required: required.length, linked: linked.length },
  };
}

function each<T>(values: unknown[], schema: z.ZodType<T>, max: number): T[] {
  const result: T[] = [];
  for (const value of values) {
    if (result.length >= max) break;
    result.push(schema.parse(value));
  }
  return result;
}
const iso = (value: unknown) => {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
};
const clip = (value: unknown, max: number) =>
  typeof value === "string" ? value.slice(0, max) : "";

/** Plugins that need the person come first, as the list groups them. */
const installedKey = (plugin: PluginSummaryView) =>
  `${plugin.status === "ready" ? 1 : 0}\u0000${plugin.name.toLocaleLowerCase()}\u0000${plugin.id}`;
const nameKey = (item: { name: string }) => item.name;
const versionKey = (version: PluginVersionView) => String(version.version).padStart(16, "0");
/** A cursor holds the filter it was made under; another filter's cursor is refused. */
const installedScope = (filter: PluginsInstalledFilter) =>
  `installed/${JSON.stringify([filter.hasPage ?? null, filter.query?.toLocaleLowerCase() ?? null])}`;

/** A plugin the engine does not run, as its list shows it: no accounts, the registry's name. */
function registrySummary(
  row: {
    readonly id: string;
    readonly name: string;
    readonly namespace: string | null;
    readonly version: number | null;
  },
  settings: Settings | undefined,
) {
  return {
    id: row.id,
    name: row.name.slice(0, 240),
    slug: (row.namespace ?? row.name).slice(0, 240),
    icon: null,
    iconRef: null,
    author: settings?.author ?? ("agent" as const),
    access: settings?.access ?? "all",
    activeVersion: row.version === null ? null : String(row.version),
    status: row.version === null ? ("not-built" as const) : ("ready" as const),
    accounts: { required: 0, linked: 0 },
  };
}

/** A local server's state as a plugin's server part: its computer, and whether it runs. */
function localServerSummary(server: {
  readonly runnerId: RunnerId | null;
  readonly running: boolean;
  readonly status: "active" | "disabled" | "needs-attention";
  readonly statusDetail: string | null;
}): PluginServerSummaryView {
  // Older records used needs-attention for a deliberate stop.
  const failed = server.status === "needs-attention" && server.statusDetail !== "Stopped.";
  return {
    computerId: server.runnerId,
    state: server.running ? "running" : failed ? "failed" : "stopped",
  };
}

/** A provider no installed plugin names any more still reads as a word, not an identifier. */
function providerTitle(provider: string) {
  const words = provider.replace(/[-_]+/gu, " ").trim();
  return words ? `${words[0]!.toLocaleUpperCase()}${words.slice(1)}` : provider;
}

const webhookView = (w: z.infer<typeof EngineWebhookSchema>) => ({
  id: w.id,
  name: w.name.slice(0, 240),
  status: w.status,
  failure: w.failure,
  account: w.sourceAccount,
  createdAt: w.createdAt,
});

/**
 * Engine refusals keep their meaning on the wire; an engine that is starting says so. Two expected
 * refusals of a version change are said plainly: a version whose migrations the plugin's data has
 * moved past (the activation's migration check, the only `VersionBuildFailed` that is thrown rather
 * than returned as a build error), and a change that lost to another one (`AppVersionChanged`).
 */
function hostError(error: unknown): never {
  if (error instanceof PluginServiceError) {
    if (error.tag === "PluginBindingUnavailable")
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    const code =
      error.code === "invalid"
        ? "bad_request"
        : error.code === "forbidden"
          ? "forbidden"
          : error.code === "cancelled" || error.code === "interrupted"
            ? "timeout"
            : "conflict";
    throw new OpensteerError({
      code,
      message:
        error.tag === "AppWebhooksActive"
          ? "Remove this plugin's webhook subscriptions before removing the plugin."
          : error.tag === "AppWorkflowsActive"
            ? "Stop this plugin's workflow runs before removing the plugin."
            : error.tag === "VersionBuildFailed"
              ? "That older version isn't compatible with this plugin's data, so it can't be restored. The current version is still active."
              : error.tag === "AppVersionChanged"
                ? "Another change to this plugin finished first. Try again."
                : error.message.slice(0, 1_000) || "The plugin engine refused this.",
      reason:
        error.tag === "AccountFieldsInvalid"
          ? "plugin-key-invalid"
          : error.tag === "AppWebhooksActive"
            ? "plugin-webhooks-active"
            : error.tag === "AppWorkflowsActive"
              ? "plugin-workflows-active"
              : error.tag === "VersionBuildFailed"
                ? "plugin-version-incompatible"
                : error.tag === "AppVersionChanged"
                  ? "plugin-version-changed"
                  : error.code === "unavailable"
                    ? "plugin-engine-unavailable"
                    : `plugin-${error.code}`,
    });
  }
  throw error;
}

type EngineDetail = Awaited<ReturnType<Service["detail"]>>;
/** A plugin's tools, skills and versions whole, in the shapes the detail and its pages send. */
function sections(detail: EngineDetail) {
  const tools: PluginToolView[] | null = detail.tools
    ? each(
        detail.tools.items,
        z.object({
          name: z.string().min(1),
          description: z.string().optional(),
          readOnly: z.boolean().optional(),
        }),
        detail.tools.items.length,
      ).map((tool) => ({
        name: tool.name.slice(0, 240),
        description: (tool.description ?? "").slice(0, 2_000),
        readOnly: tool.readOnly === true,
      }))
    : null;
  const skills =
    detail.skills === null
      ? null
      : detail.skills.skills.map((skill) => ({
          name: skill.name.slice(0, 240),
          description: (skill.description ?? "").slice(0, 2_000),
        }));
  return { tools, skills };
}

export class PluginOwnerApi {
  engineState(): PluginEngineStateView {
    return pluginEngineStateView(this.#options.service.state());
  }
  readonly #options: PluginOwnerApiOptions;
  /** A sandbox part needs Agent home's files; a Home without them has no folder to read. */
  #folder(directory: string) {
    if (!this.#options.folder)
      throw new OpensteerError({ code: "not_found", message: "Folder not found" });
    return this.#options.folder(directory);
  }
  readonly pages: PluginOwnerApiOptions["pages"];
  readonly webhooks: PluginOwnerApiOptions["webhooks"];
  #gateway: import("../apps/app-gateway.js").AppGateway | undefined;
  gateway(gateway: import("../apps/app-gateway.js").AppGateway) {
    this.#gateway = gateway;
  }
  /** Retried commands from a weak connection resolve to the first attempt's result. */
  readonly #recent = new Map<string, Promise<PluginCommandResult>>();
  readonly #versions = new KeyedMutationQueue();
  #recoveringPublications: Promise<void> | undefined;
  #rerunPublicationRecovery = false;
  /** A start begun for a list that went out without plugins; it tells the owner when it ends. */
  #warming: Promise<void> | undefined;
  constructor(options: PluginOwnerApiOptions) {
    this.#options = options;
    this.pages = options.pages;
    this.webhooks = options.webhooks;
  }

  async #owner(context: HostApiServerContext) {
    const session = requireSession(context);
    await this.#options.assertOwner(session.user.id);
    return session;
  }
  /** Access for every plugin, and authors for only the versions named. */
  async #settings(
    userId: UserId,
    versions: readonly { pluginId: string; version: string | null }[] = [],
  ) {
    const named = versions.flatMap(({ pluginId, version }) =>
      version ? [{ pluginId, version }] : [],
    );
    const [rows, authors] = await Promise.all([
      this.#options.settings.settings(userId),
      this.#options.settings.versionAuthors(userId, named),
    ]);
    return z.array(settingsRow).parse(
      rows.map((row) => ({
        ...row,
        versionAuthors: Object.fromEntries(
          named.flatMap(({ pluginId, version }) => {
            const author = authors.get(`${pluginId}\u0000${version}`);
            return pluginId === row.pluginId && author ? [[version, author]] : [];
          }),
        ),
      })),
    );
  }
  #call<T>(promise: Promise<T>): Promise<T> {
    return promise.catch(hostError);
  }

  async #webhookIssue(urls: readonly string[]) {
    const origin = await this.webhooks?.origin();
    if (!origin)
      return "No public callback address is currently available. Webhooks cannot be received; enable Connect or use a public Host address.";
    return urls.some((url) => new URL(url).origin !== origin)
      ? "This webhook uses a previous public address. Remove it and reconnect its source to register the current address."
      : null;
  }

  /**
   * The first screen of Plugins, or of Apps with `hasPage`. Every installed plugin lists from the
   * registry. A plugin the engine runs lists once the engine is ready: while it is not, the list
   * goes out without them, the engine starts, and a change notice follows once it can say. Local
   * tools never wait for it.
   */
  async installed(userId: UserId, filter: PluginsInstalledFilter = {}, signal?: AbortSignal) {
    const service = this.#options.service;
    const [plugins, settings, local] = await Promise.all([
      this.#summaries(userId, filter, signal),
      this.#settings(userId),
      this.#options.localTools?.(userId) ?? [],
    ]);
    if (plugins.engineWaiting) this.#warm(userId);
    const engine = pluginEngineStateView(service.state());
    const access = (id: string) => settings.find((row) => row.pluginId === id)?.access ?? "all";
    const page = keysetPage(plugins.items, installedKey, {
      scope: installedScope(filter),
      max: pluginsInstalledPageMax,
    });
    return {
      engine: this.#warming && engine.status === "idle" ? { status: "starting" as const } : engine,
      plugins: page.items,
      cursor: page.cursor,
      local: local
        .slice(0, pluginLocalToolsMax)
        .map(({ tools, ...tool }) => ({
          ...tool,
          toolCount: tools.length,
          readOnlyToolCount: tools.filter(({ readOnly }) => readOnly).length,
          access: access(tool.pluginId ?? tool.id),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /**
   * Every installed plugin as the list shows it, filtered. A plugin the engine runs is left out
   * while the engine is not ready (`engineWaiting`), and its accounts come from the engine.
   */
  async #summaries(
    userId: UserId,
    filter: PluginsInstalledFilter,
    signal?: AbortSignal,
  ): Promise<{ items: PluginSummaryView[]; engineWaiting: boolean }> {
    const ready = this.#options.service.state().status === "ready";
    const query = filter.query?.toLocaleLowerCase();
    const inventory = (await this.#options.registry.inventory(userId)).filter(
      (row) =>
        (filter.hasPage === undefined || row.hasPage === filter.hasPage) &&
        (!query || row.name.toLocaleLowerCase().includes(query)),
    );
    const engineRows = inventory.filter((row) => row.sandbox);
    const engine =
      ready && engineRows.length
        ? await this.#options.service
            .installed({ plugins: engineRows.map(({ id }) => id) }, owner, signal)
            .catch((error: unknown) => {
              if (error instanceof PluginServiceError && error.code === "unavailable") return null;
              return hostError(error);
            })
        : [];
    const settings = await this.#settings(
      userId,
      (engine ?? []).map(({ plugin }) => ({ pluginId: plugin.id, version: plugin.activeVersion })),
    );
    const servers = await this.#serverSummaries(
      userId,
      inventory.filter((row) => row.server !== null),
    );
    const items = inventory.flatMap((row) => {
      const row_ = settings.find((entry) => entry.pluginId === row.id);
      const server = servers.get(row.id);
      const extra = {
        version: row.version ?? null,
        hasPage: row.hasPage,
        taskId: row.threadId,
        server: server ? { computerId: server.computerId, state: server.state } : null,
        updatedAt: row.updatedAt.toISOString(),
      };
      if (row.sandbox) {
        const installed = engine?.find(({ plugin }) => plugin.id === row.id);
        return installed ? [{ ...summary(installed.plugin, installed, row_), ...extra }] : [];
      }
      return [{ ...registrySummary(row, row_), ...extra }];
    });
    return { items, engineWaiting: engineRows.length > 0 && (!ready || engine === null) };
  }

  /**
   * Every plugin an agent may see, as its list shows it: the registry's inventory cut to what
   * `visible` holds, each with where its server runs. A page server carries the local URL its
   * computer calls it at; a local server carries the provider its tools list under.
   */
  async agentInventory(
    userId: UserId,
    visible: (pluginId: string, provider: string | null) => boolean,
    filter: PluginsInstalledFilter = {},
  ) {
    const query = filter.query?.toLocaleLowerCase();
    const rows = (await this.#options.registry.inventory(userId)).filter(
      (row) =>
        (filter.hasPage === undefined || row.hasPage === filter.hasPage) &&
        (!query || row.name.toLocaleLowerCase().includes(query)),
    );
    const servers = await this.#serverSummaries(
      userId,
      rows.filter((row) => row.server !== null),
    );
    return rows.flatMap((row) => {
      const server = servers.get(row.id);
      const provider = server?.provider ?? null;
      if (!visible(row.id, provider)) return [];
      return [
        {
          id: row.id,
          name: row.name,
          namespace: row.namespace,
          sandbox: row.sandbox,
          version: row.version ?? null,
          hasPage: row.hasPage,
          provider,
          server: server
            ? {
                computerId: server.computerId,
                state: server.state,
                ...(server.localUrl ? { localUrl: server.localUrl } : {}),
              }
            : null,
        },
      ];
    });
  }

  /** The engine's version ID of a plugin's numbered version, when the engine runs it. */
  async engineVersion(userId: UserId, pluginId: string, version: number) {
    return this.#options.registry.engineVersion(userId, pluginId, version);
  }

  /** One plugin's kept versions as an agent reads them, newest first. */
  async agentVersions(userId: UserId, pluginId: string) {
    return (await this.#options.registry.versions(userId, pluginId)).map((row) => ({
      version: row.version,
      active: row.active,
    }));
  }

  /** Where each plugin's server part runs and whether it is running. */
  async #serverSummaries(
    userId: UserId,
    rows: readonly { id: string }[],
  ): Promise<Map<string, PluginServerSummaryView & { localUrl?: string; provider?: string }>> {
    const result = new Map<
      string,
      PluginServerSummaryView & { localUrl?: string; provider?: string }
    >();
    const runtime = this.#options.published;
    if (!runtime || rows.length === 0) return result;
    const parts = await Promise.all(
      rows.map(async ({ id }) => [id, await this.#serverPart(userId, id)] as const),
    );
    const apps = parts.some(([, part]) => part?.kind === "app")
      ? new Map(
          (await runtime.apps.list({ kind: "person", ownerId: userId })).map((app) => [
            app.appId as string,
            app,
          ]),
        )
      : new Map<string, App>();
    for (const [id, part] of parts) {
      if (part?.kind === "app") {
        const app = apps.get(part.legacyId);
        if (app?.server)
          result.set(id, {
            computerId: app.computerId,
            state: app.state,
            ...(app.localUrl ? { localUrl: app.localUrl } : {}),
          });
      } else if (part?.kind === "local-server") {
        const server = await runtime.servers.serverSecrets(
          IntegrationServerIdSchema.parse(part.legacyId),
        );
        result.set(id, {
          ...localServerSummary(server.server),
          provider: `app_server_${part.legacyId}`,
        });
      }
    }
    return result;
  }

  /** The backing that runs a plugin's server part, when it has one this Host manages. */
  async #serverPart(userId: UserId, pluginId: string) {
    const runtime = this.#options.published;
    if (!runtime) return undefined;
    const backend =
      (await runtime.registry.serverBackend?.(userId, pluginId)) ??
      (await runtime.registry.backend(userId, pluginId));
    return backend?.kind === "app" || backend?.kind === "local-server" ? backend : undefined;
  }

  #warm(userId: UserId) {
    if (this.#warming || this.#options.service.state().status === "unavailable") return;
    this.#warming = this.#options.service
      .installed({}, owner)
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        this.#warming = undefined;
        this.#options.changed(userId);
      });
  }

  /**
   * One plugin with everything its screen shows: its accounts, tools and background work when the
   * engine runs it, its server part, who it is shared with and its cloud copy. Outside the
   * owner's plugins it reads as not found.
   */
  /**
   * A plugin's page as its tab shows it, from the one page check: `off` while the person has a
   * plugin with a page Off, none when its active version has no page; open unless a server serves
   * the page and is not running.
   */
  async pageState(userId: UserId, pluginId: string) {
    const [[row], activation] = await Promise.all([
      this.#options.registry.inventory(userId, pluginId),
      this.#options.registry.pageActivation(userId, pluginId),
    ]);
    if (!row) return null;
    if (!activation) {
      if (!row.hasPage) return null;
      const settings = await this.#options.settings.settings(userId);
      return settings.some((entry) => entry.pluginId === pluginId && entry.access === "off")
        ? { name: row.name, state: "off" as const }
        : null;
    }
    // Static pages and a sandbox's page are always open; a server's page follows the server.
    if (row.pageSource === null || row.pageSource === "pages" || row.pageSource === "sandbox")
      return { name: row.name, state: "open" as const };
    const server = await this.#serverView(userId, pluginId, row.server);
    const state = server?.state ?? "failed";
    return { name: row.name, state: state === "running" ? ("open" as const) : state };
  }

  async detail(userId: UserId, pluginId: string, signal?: AbortSignal) {
    const [row] = await this.#options.registry.inventory(userId, pluginId);
    if (!row) throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const [server, published, versions] = await Promise.all([
      this.#serverView(userId, pluginId, row.server),
      this.#publishedApp(userId, pluginId),
      this.#versionPage(userId, pluginId, { max: pluginDetailPreview.versions }),
    ]);
    const extra = {
      version: row.version ?? null,
      hasPage: row.hasPage,
      taskId: row.threadId,
      server: server && { computerId: server.computerId, state: server.state },
      updatedAt: row.updatedAt.toISOString(),
    };
    const parts = {
      versions: versions.items,
      versionCount: versions.count,
      server,
      share: row.hasPage && published ? published.access : null,
      hosted: published?.hosted ?? null,
    };
    if (!row.sandbox) {
      const settings = await this.#settings(userId);
      const settingsRow = settings.find((entry) => entry.pluginId === pluginId);
      const local = row.server
        ? await this.#localServerTools(userId, pluginId)
        : { tools: null, toolCount: 0 };
      return pluginReads["plugins.get"].output.parse({
        plugin: { ...registrySummary(row, settingsRow), ...extra },
        requirements: [],
        tools: local.tools,
        toolCount: local.toolCount,
        skills: null,
        skillCount: 0,
        schedules: [],
        workflows: null,
        webhooks: [],
        webhookUnavailable: null,
        backgroundUnavailable: null,
        page: row.hasPage ? this.#pageView(pluginId, settingsRow) : null,
        ...parts,
      } satisfies InstalledPluginView);
    }
    return this.#engineDetail(userId, pluginId, extra, parts, signal);
  }

  async #engineDetail(
    userId: UserId,
    pluginId: string,
    extra: Pick<PluginSummaryView, "version" | "hasPage" | "taskId" | "server" | "updatedAt">,
    parts: Pick<InstalledPluginView, "versions" | "versionCount" | "server" | "share" | "hosted">,
    signal?: AbortSignal,
  ) {
    const service = this.#options.service;
    const [detail, accounts] = await Promise.all([
      this.#call(service.detail({ plugin: pluginId }, owner, signal)),
      this.#call(service.accounts({}, owner, signal)),
    ]);
    const [settings, hasPage] = await Promise.all([
      this.#settings(userId, [
        { pluginId, version: detail.plugin.activeVersion },
        ...z
          .array(z.object({ id: z.string() }))
          .parse(detail.versions)
          .map(({ id }) => ({ pluginId, version: id })),
      ]),
      detail.plugin.activeVersion
        ? this.#options.registry?.enginePage(userId, pluginId, detail.plugin.activeVersion)
        : undefined,
    ]);
    const row = settings.find((entry) => entry.pluginId === pluginId);
    const plugin = detail.plugin;
    const requirementViews: PluginRequirementView[] = requirements(plugin)
      .slice(0, 50)
      .map(([name, r]) => {
        const readiness = detail.readiness[name]!;
        return {
          name,
          scope: r.scope,
          provider: r.provider,
          providerName: r.definition.name.slice(0, 240),
          cardinality: r.cardinality,
          readiness: readiness.state,
          consent: readiness.consent,
          links: detail.links
            .filter((link) => link.requirement === name && link.scope === r.scope)
            .slice(0, 50)
            .map((link) => {
              const account = accounts.find((entry) => entry.id === link.account);
              return {
                account: {
                  id: link.account,
                  provider: r.provider,
                  label: (account?.label || link.account).slice(0, 240),
                },
                current: link.current,
              };
            }),
        };
      });
    const { tools, skills } = sections(detail);
    const view: InstalledPluginView = {
      plugin: { ...summary(plugin, detail, row), ...extra },
      requirements: requirementViews,
      ...(detail.importWarnings ? { importWarnings: detail.importWarnings } : {}),
      tools:
        tools && keysetPage(tools, nameKey, { scope: "", max: pluginDetailPreview.tools }).items,
      toolCount: detail.toolCount,
      skills:
        skills && keysetPage(skills, nameKey, { scope: "", max: pluginDetailPreview.skills }).items,
      skillCount: detail.skillCount,
      ...parts,
      schedules: detail.schedules.slice(0, 50).map((schedule) => ({
        name: schedule.name.slice(0, 240),
        tool: schedule.tool.slice(0, 240),
        timing:
          schedule.timing.kind === "interval"
            ? schedule.timing
            : {
                kind: "cron" as const,
                expression: schedule.timing.calendar.expression.slice(0, 200),
                timezone: schedule.timing.calendar.timezone.slice(0, 100),
              },
        settings: schedule.settings
          ? {
              id: schedule.settings.id,
              enabled: schedule.settings.enabled,
              nextAt: iso(schedule.settings.nextAt),
              running: schedule.settings.activeRun !== null,
              accountRequired: schedule.settings.accountRequired?.slice(0, 240) ?? null,
            }
          : null,
      })),
      workflows:
        detail.workflows === null
          ? null
          : detail.workflows.slice(0, 50).map((workflow) => ({
              name: workflow.name.slice(0, 240),
              description: workflow.description?.slice(0, 2_000) ?? null,
              inputSchema: workflow.inputSchema,
            })),
      webhooks: detail.webhooks.slice(0, 50).map(webhookView),
      backgroundUnavailable:
        row?.access === "off"
          ? "This plugin is off. Its schedules, webhooks and workflows cannot run."
          : row?.access === "read-only"
            ? "This plugin is read-only. Its schedules, webhooks and workflows cannot run."
            : requirementViews.some(({ readiness }) => readiness === "consent-needs-review")
              ? "Review and link the changed account declaration before this plugin can run."
              : null,
      webhookUnavailable: await this.#webhookIssue(
        detail.webhooks.map((webhook) => webhook.callbackUrl),
      ),
      page: (hasPage ?? detail.hasPage) ? this.#pageView(pluginId, row) : null,
    };
    return pluginReads["plugins.get"].output.parse(view);
  }

  #pageView(pluginId: string, row: Settings | undefined) {
    return {
      reference: { kind: "plugin" as const, pluginId },
      unavailable:
        row?.access === "off"
          ? "Turn this plugin on to open its page."
          : this.pages
            ? null
            : "Plugin pages are unavailable on this Host.",
    };
  }

  /** The person's read of the app that backs a page or server plugin: its sharing and cloud copy. */
  async #publishedApp(userId: UserId, pluginId: string) {
    const runtime = this.#options.published;
    const backend = await runtime?.registry.backend(userId, pluginId);
    if (!runtime || backend?.kind !== "app") return undefined;
    return runtime.apps.read(userId, backend.legacyId, { refreshCloud: true });
  }

  /** A plugin's server part as its screen shows it; null when it has none this Host runs. */
  async #serverView(
    userId: UserId,
    pluginId: string,
    kind: "http" | "stdio" | "attach" | null,
  ): Promise<PluginServerView | null> {
    if (!kind) return null;
    const runtime = this.#options.published;
    const part = await this.#serverPart(userId, pluginId);
    if (!runtime || !part) return null;
    if (part.kind === "app") {
      const app = await runtime.apps.read(userId, part.legacyId);
      if (!app.server) return null;
      return {
        kind: "http",
        computerId: app.computerId,
        state: app.state,
        desiredState: app.server.desiredState,
        lastError: app.server.lastError,
        secretCount: 0,
      };
    }
    const { server, secrets } = await runtime.servers.serverSecrets(
      IntegrationServerIdSchema.parse(part.legacyId),
    );
    return {
      ...localServerSummary(server),
      kind: server.launch.type === "stdio" ? "stdio" : "attach",
      desiredState: server.runtimeRequested ? "running" : "stopped",
      lastError: server.statusDetail?.slice(0, 2_000) ?? null,
      secretCount: secrets.length,
    };
  }

  /** A local server plugin's tools, as agents reach them. */
  async #localServerTools(userId: UserId, pluginId: string) {
    const part = await this.#serverPart(userId, pluginId);
    if (part?.kind !== "local-server") return { tools: null, toolCount: 0 };
    const [provider] =
      (await this.#options.localTools?.(userId, `app_server_${part.legacyId}`)) ?? [];
    const tools = provider?.tools ?? [];
    return {
      tools: tools
        .slice(0, pluginDetailPreview.tools)
        .map(({ name, readOnly }) => ({ name, description: "", readOnly })),
      toolCount: tools.length,
    };
  }

  /** A page of a plugin's kept versions, newest first, from the registry. */
  async #versionPage(
    userId: UserId,
    pluginId: string,
    page: { readonly max: number; readonly cursor?: string },
  ) {
    const rows = await this.#options.registry.versions(userId, pluginId);
    const named = rows.flatMap(({ deploymentId }) =>
      deploymentId ? [{ pluginId, version: deploymentId }] : [],
    );
    const settings = (await this.#settings(userId, named)).find(
      (entry) => entry.pluginId === pluginId,
    );
    const versions: PluginVersionView[] = rows.map((row) => ({
      version: row.version,
      id: row.deploymentId ?? String(row.version),
      createdAt: row.createdAt.toISOString(),
      active: row.active,
      author: row.deploymentId
        ? authorOf(settings, row.deploymentId)
        : row.createdByRun
          ? "agent"
          : (settings?.author ?? "agent"),
    }));
    const result = keysetPage(versions, versionKey, {
      scope: `versions/${pluginId}`,
      ...(page.cursor ? { cursor: page.cursor } : {}),
      max: page.max,
      descending: true,
    });
    return { items: result.items, cursor: result.cursor, count: versions.length };
  }

  async review(
    input: { pluginId: string; requirement: string; scope: "app" | "user" },
    userId: UserId,
    signal?: AbortSignal,
  ) {
    const service = this.#options.service;
    const target = { plugin: input.pluginId, requirement: input.requirement, scope: input.scope };
    const [[detail], accounts] = await Promise.all([
      this.#call(service.installed({ plugins: [input.pluginId] }, owner, signal)),
      this.#call(service.accounts({}, owner, signal)),
    ]);
    const requirement =
      detail &&
      requirements(detail.plugin).find(
        ([name, r]) => name === input.requirement && r.scope === input.scope,
      )?.[1];
    if (!detail || !requirement)
      throw new OpensteerError({
        code: "conflict",
        reason: "plugin-consent-changed",
        message: "This plugin no longer asks for that account.",
      });
    const consent =
      detail.readiness[input.requirement]?.consent ??
      (await this.#call(service.reviewAccountLink(target, owner, signal)));
    const settings = await this.#settings(userId, [
      { pluginId: input.pluginId, version: detail.plugin.activeVersion },
    ]);
    const fieldSchema = z.object({
      type: z.enum(["string", "number", "integer", "boolean"]),
      title: z.string().optional(),
      description: z.string().optional(),
      enum: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    });
    const nullable = z.object({
      anyOf: z.array(z.unknown()),
      title: z.string().optional(),
      description: z.string().optional(),
    });
    const methods = Object.entries(
      z.record(z.string(), z.unknown()).catch({}).parse(requirement.definition.auth),
    )
      .flatMap(([method, value]) => {
        const declared = z
          .object({
            type: z.literal("secrets"),
            label: z.string(),
            fields: z.object({
              properties: z.record(z.string(), z.unknown()),
              required: z.array(z.string()).optional(),
            }),
            plain: z.array(z.string()).optional(),
          })
          .safeParse(value);
        if (!declared.success) return [];
        const fields = Object.entries(declared.data.fields.properties).flatMap(([name, raw]) => {
          let field = fieldSchema.safeParse(raw).data;
          if (!field) {
            const wrapped = nullable.safeParse(raw).data;
            const inner = wrapped?.anyOf
              .map((option) => fieldSchema.safeParse(option).data)
              .find((option) => option !== undefined);
            if (inner && wrapped)
              field = {
                ...inner,
                ...(wrapped.title ? { title: wrapped.title } : {}),
                ...(wrapped.description ? { description: wrapped.description } : {}),
              };
          }
          if (!field) return [];
          return [
            {
              name: name.slice(0, 240),
              title: (field.title ?? name).slice(0, 240),
              description: field.description?.slice(0, 1_000) ?? null,
              type: field.type,
              choices: field.enum?.slice(0, 100) ?? null,
              required: declared.data.fields.required?.includes(name) ?? false,
              plain: declared.data.plain?.includes(name) ?? false,
            },
          ];
        });
        return [{ method, label: declared.data.label.slice(0, 240) || method, fields }];
      })
      .slice(0, 8);
    const row = settings.find((entry) => entry.pluginId === input.pluginId);
    return pluginReads["plugins.account.review"].output.parse({
      plugin: {
        id: detail.plugin.id,
        name: detail.plugin.name.slice(0, 240),
        author: authorOf(row, detail.plugin.activeVersion),
      },
      requirement: {
        name: input.requirement,
        scope: input.scope,
        provider: requirement.provider,
        providerName: requirement.definition.name.slice(0, 240),
        cardinality: requirement.cardinality,
      },
      consent,
      methods,
      signIn: Object.values(
        z.record(z.string(), z.unknown()).catch({}).parse(requirement.definition.auth),
      ).some((value) => z.object({ type: z.literal("oauth2") }).safeParse(value).success),
      accounts: accounts
        .filter((account) => account.provider === requirement.provider)
        .slice(0, 100)
        .map((account) => ({
          id: account.id,
          provider: account.provider,
          label: account.label.slice(0, 240),
        })),
      linked: each(
        detail.links,
        z.object({ requirement: z.string(), scope: z.string(), account: z.string() }),
        500,
      )
        .filter((link) => link.requirement === input.requirement && link.scope === input.scope)
        .map((link) => link.account)
        .slice(0, 50),
    });
  }

  /** The reads, registered on a personal Host only. */
  reads(): Pick<HostApiHandlers, keyof typeof pluginReads> {
    const service = this.#options.service;
    return {
      "plugins.call": async (input, context) => {
        const session = await this.#owner(context);
        if (!this.#options.call)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        return rpcSuccess(await this.#options.call(session.user.id, input, context.signal));
      },
      "plugins.page.view": async (input, context) => {
        const session = await this.#owner(context);
        this.#gateway?.requireAppAddress();
        // One page path for every plugin, whatever part serves its page.
        if (!this.pages)
          throw new OpensteerError({ code: "not_found", message: "Plugin pages are unavailable" });
        const view = await this.pages.view(session.user.id, input.pluginId, input.theme);
        const plugin = await this.#options.registry.activeVersion?.(
          session.user.id,
          input.pluginId,
        );
        const entryUrl = this.#gateway?.entryUrl(
          input.pluginId,
          session,
          input.theme,
          context.headers,
        );
        return rpcSuccess({
          ...view,
          ...(plugin ? { title: plugin.name } : {}),
          ...(entryUrl ? { entryUrl } : {}),
        });
      },
      "plugins.installed.list": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.installed(session.user.id, input, context.signal));
      },
      "plugins.installed.page": async ({ cursor, ...filter }, context) => {
        const session = await this.#owner(context);
        const plugins = await this.#summaries(session.user.id, filter, context.signal);
        const page = keysetPage(plugins.items, installedKey, {
          scope: installedScope(filter),
          cursor,
          max: pluginsInstalledPageMax,
        });
        return rpcSuccess({ plugins: page.items, cursor: page.cursor });
      },
      "devices.data-tools.get": async (input, context) => {
        const session = await this.#owner(context);
        const [local, settings] = await Promise.all([
          input.id.startsWith("app_device_")
            ? (this.#options.localTools?.(session.user.id, input.id) ?? [])
            : [],
          this.#settings(session.user.id),
        ]);
        const tool = local.find((entry) => entry.id === input.id && entry.kind === "device-app");
        if (!tool)
          throw new OpensteerError({
            code: "not_found",
            message:
              "This isn't available to agents anymore. It may have been removed on its device.",
          });
        const tools = tool.tools.slice(0, pluginToolsMax);
        return rpcSuccess({
          ...tool,
          tools,
          toolCount: tool.tools.length,
          readOnlyToolCount: tool.tools.filter(({ readOnly }) => readOnly).length,
          access: settings.find((row) => row.pluginId === tool.id)?.access ?? "all",
        });
      },
      "plugins.hosted.logs": async (input, context) => {
        const session = await this.#owner(context);
        const runtime = this.#options.published;
        const backend = await runtime?.registry.backend(session.user.id, input.pluginId);
        if (!runtime || backend?.kind !== "app")
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        const { appId: _appId, ...logs } = await runtime.apps.hostedLogs(
          session.user.id,
          backend.legacyId,
        );
        return rpcSuccess({ pluginId: input.pluginId, ...logs });
      },
      "plugins.server.secrets.list": async (input, context) => {
        const session = await this.#owner(context);
        const runtime = this.#options.published;
        const part = await this.#serverPart(session.user.id, input.pluginId);
        if (!runtime || !part)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        if (part.kind === "app") return rpcSuccess({ secrets: [] });
        const { secrets } = await runtime.servers.serverSecrets(
          IntegrationServerIdSchema.parse(part.legacyId),
        );
        return rpcSuccess({ secrets });
      },
      "plugins.get": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.detail(session.user.id, input.pluginId));
      },
      "plugins.tools.list": async (input, context) => {
        await this.#owner(context);
        const page = await this.#call(
          service.detailSection(
            {
              plugin: input.pluginId,
              section: "tools",
              ...(input.cursor ? { cursor: input.cursor } : {}),
            },
            owner,
          ),
        );
        return rpcSuccess({
          tools: z
            .array(z.object({ name: z.string(), description: z.string(), readOnly: z.boolean() }))
            .parse(page.items),
          cursor: page.cursor,
        });
      },
      "plugins.skills.list": async (input, context) => {
        await this.#owner(context);
        const page = await this.#call(
          service.detailSection(
            {
              plugin: input.pluginId,
              section: "skills",
              ...(input.cursor ? { cursor: input.cursor } : {}),
            },
            owner,
          ),
        );
        return rpcSuccess({
          skills: z
            .array(z.object({ name: z.string(), description: z.string() }))
            .parse(page.items),
          cursor: page.cursor,
        });
      },
      "plugins.versions.list": async (input, context) => {
        const session = await this.#owner(context);
        const [row] = await this.#options.registry.inventory(session.user.id, input.pluginId);
        if (!row)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        const page = await this.#versionPage(session.user.id, input.pluginId, {
          max: pluginDetailPageMax,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        });
        return rpcSuccess({ versions: page.items, cursor: page.cursor });
      },
      "plugins.catalog.list": async (input, context) => {
        await this.#owner(context);
        const page = await this.#call(
          service.catalogList(
            {
              ...(input.search?.trim() ? { search: input.search.trim() } : {}),
              ...(input.cursor ? { cursor: input.cursor } : {}),
              limit: input.limit ?? 30,
            },
            owner,
          ),
        );
        return rpcSuccess({
          items: page.items.map(catalogEntry),
          cursor: page.cursor && page.cursor.length <= 2_048 ? page.cursor : null,
          // The engine lists an unread feed as empty; the person must not read that as no plugins.
          catalog: page.feed.status === "listed" ? ("listed" as const) : ("unavailable" as const),
        });
      },
      "plugins.catalog.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(
          catalogEntry(await this.#call(service.catalogDetail({ id: input.catalogId }, owner))),
        );
      },
      "plugins.icons.get": async (input, context) => {
        await this.#owner(context);
        return rpcSuccess(await this.#call(service.icons({ refs: input.refs }, owner)));
      },
      "plugins.accounts.list": async (_input, context) => {
        await this.#owner(context);
        const [accounts, installed] = await Promise.all([
          this.#call(service.accounts({}, owner)),
          this.#call(service.installed({}, owner)),
        ]);
        const providerNames = new Map<string, string>();
        const linked = new Map<string, Map<string, string>>();
        for (const { plugin, links } of installed) {
          for (const [, requirement] of requirements(plugin))
            providerNames.set(requirement.provider, requirement.definition.name);
          for (const { account } of links)
            linked.set(
              account,
              (linked.get(account) ?? new Map()).set(plugin.id, plugin.name.slice(0, 240)),
            );
        }
        return rpcSuccess({
          accounts: accounts
            .slice(0, 500)
            .map((account) => ({
              id: account.id,
              provider: account.provider,
              providerName: (
                providerNames.get(account.provider) ?? providerTitle(account.provider)
              ).slice(0, 240),
              label: account.label.slice(0, 240),
              links: [...(linked.get(account.id) ?? [])]
                .map(([pluginId, pluginName]) => ({ pluginId, pluginName }))
                .sort((a, b) => a.pluginName.localeCompare(b.pluginName))
                .slice(0, 50),
            }))
            .sort(
              (a, b) =>
                a.providerName.localeCompare(b.providerName) || a.label.localeCompare(b.label),
            ),
        });
      },
      "plugins.account.review": async (input, context) => {
        const session = await this.#owner(context);
        return rpcSuccess(await this.review(input, session.user.id));
      },
      "plugins.schedule.runs": async (input, context) => {
        await this.#owner(context);
        const [pending, history] = await Promise.all([
          this.#call(
            service.scheduleApprovals(
              {
                plugin: input.pluginId,
                ...(input.cursor ? { cursor: input.cursor } : {}),
              },
              owner,
            ),
          ),
          input.cursor
            ? []
            : this.#call(
                service.manage(
                  {
                    operation: "schedules.runs",
                    input: {
                      app: input.pluginId,
                      limit: pluginRunsMax,
                      ...(input.pending ? { pending: true } : {}),
                    },
                  },
                  owner,
                ),
              ),
        ]);
        const recent = z.array(EngineScheduledRunSchema).parse(history).slice(0, pluginRunsMax);
        const invocations = new Map(
          await Promise.all(
            pending.runs.map(async ({ id }) => {
              const raw = await this.#call(
                service
                  .manage(
                    {
                      operation: "schedules.approval",
                      input: { run: id },
                    },
                    owner,
                  )
                  .catch((error: unknown) => {
                    if (error instanceof PluginServiceError && error.tag === "ScheduleNotFound")
                      return null;
                    throw error;
                  }),
              );
              if (raw === null) return [id, null] as const;
              const { invocation } = EngineScheduledApprovalSchema.parse(raw);
              return [id, { tool: invocation.tool, arguments: invocation.input }] as const;
            }),
          ),
        );
        const view = (run: z.infer<typeof EngineScheduledRunSchema>) => ({
          id: run.id,
          schedule: run.name.slice(0, 240) || run.id,
          status: run.status,
          scheduledAt: iso(run.scheduledAt),
          expiresAt: iso(run.expiresAt),
          failure: run.failure?.slice(0, 1_000) ?? null,
          approval: invocations.get(run.id) ?? null,
        });
        return rpcSuccess({
          cursor: pending.next,
          pending: pending.runs.filter(({ id }) => invocations.get(id)).map(view),
          runs: recent.map(view),
        });
      },
      "plugins.workflow.runs": async (input, context) => {
        const session = await this.#owner(context);
        // Workflows run only in a sandbox: a plugin without one truthfully has none.
        const [row] = await this.#options.registry.inventory(session.user.id, input.pluginId);
        if (!row)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        if (!row.sandbox) return rpcSuccess({ runs: [], cursor: null });
        const page = EngineWorkflowRunPageSchema.parse(
          await this.#call(
            service.manage(
              {
                operation: "workflowRuns.list",
                input: {
                  app: input.pluginId,
                  limit: String(pluginRunsMax),
                  live: true,
                  ...(input.workflow ? { workflow: input.workflow } : {}),
                  ...(input.runIds ? { runIds: input.runIds } : {}),
                  ...(input.cursor ? { cursor: input.cursor } : {}),
                },
              },
              owner,
            ),
          ),
        );
        return rpcSuccess({
          runs: page.items.slice(0, pluginRunsMax).map((run) => ({
            id: run.id,
            workflow: run.workflow.slice(0, 240),
            status: run.status,
            createdAt: run.createdAt.slice(0, 64),
            failure:
              (run.status === "errored" ? (run.failure?.message ?? run.error) : null)?.slice(
                0,
                1_000,
              ) ?? null,
          })),
          cursor: page.next && page.next.length <= 512 ? page.next : null,
        });
      },
      "plugins.webhook.setup.get": async (input, context) => {
        await this.#owner(context);
        const setup = EngineWebhookSetupSchema.parse(
          await this.#call(
            service.manage(
              {
                operation: "webhookSetup.read",
                input: { app: input.pluginId, subscription: input.webhookId },
              },
              owner,
            ),
          ),
        );
        return rpcSuccess({
          unavailable: await this.#webhookIssue([setup.subscription.callbackUrl]),
          step: setup.step,
          webhook: webhookView(setup.subscription),
          callbackUrl: setup.subscription.callbackUrl.slice(0, 2_048),
          instructions: setup.step !== "done" ? setup.instructions.slice(0, 8_000) : null,
          revision: setup.step === "configure" ? setup.revision.slice(0, 200) : null,
          stateSchema: setup.step === "configure" ? setup.stateSchema : null,
          signingSecret:
            setup.step === "configure" && "value" in setup.signingSecret
              ? setup.signingSecret.value.slice(0, 1_000)
              : null,
        });
      },
    };
  }

  /** `commands.dispatch` for plugin commands; the caller has already parsed the command. */
  async command(command: PluginCommand, context: HostApiServerContext, proposal?: CommandProposal) {
    const session = await this.#owner(context);
    const key = `${session.user.id}:${command.type}:${command.idempotencyKey}`;
    const existing = this.#recent.get(key);
    if (existing) return existing;
    const run = () => this.#run(command, session.user.id, session.id, proposal);
    const versioned =
      command.type === "plugins.publish" ||
      command.type === "plugins.connection.set" ||
      command.type === "plugins.version.activate" ||
      command.type === "plugins.server.start" ||
      command.type === "plugins.server.stop" ||
      command.type === "plugins.server.place" ||
      command.type === "plugins.hosted.deploy" ||
      command.type === "plugins.hosted.cancel" ||
      command.type === "plugins.hosted.remove" ||
      command.type === "plugins.share.grant" ||
      command.type === "plugins.share.revoke" ||
      command.type === "plugins.rename" ||
      command.type === "plugins.server.secrets.set" ||
      command.type === "plugins.remove";
    const queueKey =
      versioned &&
      (command.pluginId ??
        (command.type === "plugins.publish" && publicationKey(command, session.user.id)));
    const result = queueKey ? this.#versions.run(queueKey, run) : run();
    this.#recent.set(key, result);
    result.catch(() => this.#recent.delete(key));
    if (this.#recent.size > 200) this.#recent.delete(this.#recent.keys().next().value!);
    return result;
  }

  /**
   * An agent's plugin command, after the door admitted it: as the subject the door admitted. A
   * command with its own authority on the effect (a publish, a placement, a connection) hands it
   * on; any other acts as the owner, its attempt recorded by the door under that admission.
   */
  async agentCommand(command: PluginCommand, authority: CommandAuthority) {
    const userId = authority.caller.userId;
    const run = async (): Promise<PluginCommandResult> => {
      if (command.type === "plugins.publish") return this.#publish(command, userId, authority);
      if (command.type === "plugins.remove")
        return this.#remove(
          command,
          userId,
          JSON.stringify([authority.caller.key, command.type, command.idempotencyKey]),
          authority,
        );
      if (command.type === "plugins.version.activate") {
        await this.#readmit(userId, authority, command);
        return this.#activate(command, userId);
      }
      if (command.type === "plugins.share.grant" || command.type === "plugins.share.revoke")
        return this.#share(command, userId, authority);
      if (command.type === "plugins.schedule.configure")
        return this.#configureSchedule(
          command,
          authority.subject,
          JSON.stringify([authority.caller.key, command.idempotencyKey]),
          userId,
        );
      if (command.type === "plugins.connection.set")
        return this.#setConnection(userId, command, authority.subject, authority.identity);
      if (command.type === "plugins.server.place") return this.#place(command, userId, authority);
      if (
        command.type === "plugins.hosted.deploy" ||
        command.type === "plugins.hosted.cancel" ||
        command.type === "plugins.hosted.remove"
      )
        return this.#hosted(command, userId, authority);
      if (command.type === "plugins.server.start" || command.type === "plugins.server.stop")
        return this.#serverState(userId, command, authority);
      return this.#run(command, userId, null);
    };
    const queueKey =
      ("pluginId" in command && command.pluginId) ||
      (command.type === "plugins.publish" && publicationKey(command, userId, authority));
    return queueKey ? this.#versions.run(queueKey, run) : run();
  }

  /** A plugin's cloud copy: only a plugin an app backs has one. */
  async #hosted(
    command: HostedCommand,
    userId: UserId,
    authority?: CommandAuthority,
  ): Promise<PluginCommandResult> {
    const runtime = this.#options.published;
    const backend = await runtime?.registry.backend(userId, command.pluginId);
    if (!runtime || backend?.kind !== "app")
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    const actor = authority
      ? ({ kind: "agent", authority } as const)
      : ({ kind: "person", ownerId: userId } as const);
    const target = { ...command, pluginId: backend.legacyId };
    let result: PluginCommandResult;
    if (target.type === "plugins.hosted.deploy") {
      const deployed = await runtime.apps.deployHosted(actor, target);
      result = { type: target.type, version: deployed.version, operationId: deployed.operationId };
    } else if (target.type === "plugins.hosted.cancel") {
      await runtime.apps.cancelHosted(actor, target);
      result = { type: target.type };
    } else {
      await runtime.apps.removeHosted(actor, target);
      result = { type: target.type };
    }
    this.#options.changed(userId);
    return result;
  }

  /** Who other than the person may open a plugin's page: only a page an app backs is shared. */
  async #share(
    command: ShareCommand,
    userId: UserId,
    authority?: CommandAuthority,
  ): Promise<PluginCommandResult> {
    const runtime = this.#options.published;
    const backend = await runtime?.registry.backend(userId, command.pluginId);
    // A link opens an app's page: a plugin shares exactly when its detail shows `share`.
    const [row] = runtime ? await this.#options.registry.inventory(userId, command.pluginId) : [];
    if (!runtime || backend?.kind !== "app" || !row?.hasPage)
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    const actor = authority
      ? ({ kind: "agent", authority } as const)
      : ({ kind: "person", ownerId: userId } as const);
    const target = { ...command, pluginId: backend.legacyId };
    let result: PluginCommandResult;
    if (target.type === "plugins.share.grant") {
      const { appId: _appId, ...grant } = await runtime.apps.grantAccess(actor, target);
      result = {
        type: target.type,
        pluginId: command.pluginId,
        shared: true,
        next: appShareNext,
        ...grant,
      };
    } else {
      const { revoked } = await runtime.apps.revokeAccess(actor, target);
      result = { type: target.type, revoked };
    }
    this.#options.changed(userId, { pluginIds: [command.pluginId] });
    return result;
  }

  async #setConnection(
    userId: UserId,
    command: ConnectionCommand,
    subject: AuthoritySubject,
    identity: CommandIdentity,
  ) {
    if (!this.#options.connections)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    await this.#options.connections.bindPlugin({
      userId,
      pluginId: command.pluginId,
      subject,
      connection: command.connection,
      identity,
    });
    this.#options.bindingChanged?.(userId);
    this.#options.changed(userId);
    return { type: command.type } as const;
  }

  async #serverState(userId: UserId, command: ServerCommand, authority?: CommandAuthority) {
    const runtime = this.#options.published;
    const backend =
      (await runtime?.registry.serverBackend?.(userId, command.pluginId)) ??
      (await runtime?.registry.backend(userId, command.pluginId));
    const starting = command.type === "plugins.server.start";
    // An app's store announces its own start and stop; a server's is announced here.
    if (runtime && backend?.kind === "app") {
      await runtime.apps[starting ? "start" : "stop"](
        authority ? { kind: "command", authority, command } : { kind: "person", ownerId: userId },
        backend.legacyId,
      );
    } else if (runtime && backend?.kind === "local-server") {
      await runtime.servers.requestState(
        userId,
        IntegrationServerIdSchema.parse(backend.legacyId),
        starting,
        ...(authority ? ([{ authority, command }] as const) : []),
      );
      this.#options.changed(userId, pageChange(command.pluginId));
    } else {
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    }
    return { type: command.type } as const;
  }

  async #publish(
    command: PublishCommand,
    userId: UserId,
    authority?: CommandAuthority,
    proposal?: CommandProposal,
  ) {
    const runtime = this.#options.published;
    if (!runtime)
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    const subject = authority?.subject ?? proposal?.subject ?? ({ kind: "person" } as const);
    const prepared = await this.#options.connections
      ?.preparePluginBinding({
        userId,
        pluginId: command.pluginId,
        subject,
        connection: command.connection,
      })
      .catch((error: unknown) => {
        throw error instanceof Error ? raisedBeforeEffect(error) : error;
      });
    const origin = prepared?.originConnectionId ?? undefined;
    const { sandbox } = command.parts;
    const binding = prepared
      ? ({
          userId,
          pluginId: command.pluginId,
          originConnectionId: prepared.originConnectionId,
          subject,
          connection: prepared.connection,
        } satisfies PluginBindingRequest)
      : undefined;
    const result = sandbox
      ? await this.#publishSandbox(
          command,
          userId,
          runtime,
          sandbox.path,
          authority,
          origin,
          proposal,
          binding,
        )
      : await this.#publishServerOrPages(
          command,
          userId,
          runtime,
          authority,
          undefined,
          origin,
          proposal,
          binding,
        );
    this.#options.bindingChanged?.(userId);
    const { pagePublished } = this.#options;
    // Counting is never part of the publication: a failed read only goes uncounted.
    if (pagePublished)
      void this.#options.registry
        .inventory(userId, result.pluginId)
        .then(([row]) => row?.hasPage && pagePublished())
        .catch(() => {});
    return result;
  }

  async #publishServerOrPages(
    command: PublishCommand,
    userId: UserId,
    runtime: NonNullable<PluginOwnerApiOptions["published"]>,
    authority?: CommandAuthority,
    component?: ServerComponent,
    originConnectionId?: string,
    proposal?: CommandProposal,
    binding?: PluginBindingRequest,
  ) {
    const { server } = command.parts;
    const pages = component ? undefined : command.parts.pages;
    const selectedPage = component
      ? undefined
      : selectPageSource(command.pageSource, [
          ...(pages ? ["pages" as const] : []),
          ...(server?.kind === "start" && server.page ? ["server" as const] : []),
        ]);
    if (server?.kind === "launch" || server?.kind === "attach") {
      const existing =
        command.pluginId && !component
          ? await runtime.registry.backend(userId, command.pluginId)
          : undefined;
      if (
        command.pluginId &&
        !component &&
        (existing?.kind !== "local-server" || !existing.packageId)
      )
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "not_found",
            message: "That item is unavailable.",
          }),
        );
      const page =
        pages &&
        (await (async () => {
          await runtime.registry.admitPublication(
            userId,
            authority?.subject ?? { kind: "person" },
            command,
          );
          return this.#prepareStaticPages(runtime.apps, pages);
        })().catch((error: unknown) => {
          throw error instanceof Error ? raisedBeforeEffect(error) : error;
        }));
      const registration = await runtime.packages.add(
        { userId },
        {
          name: component ? `server-${component.backendId.slice(4)}` : command.name,
          computerId: server.targetDeviceId,
          ...(server.kind === "launch"
            ? { launch: server.launch, folder: server.source }
            : { url: server.url }),
        },
        authority
          ? JSON.stringify([authority.caller.key, command.idempotencyKey])
          : command.idempotencyKey,
        undefined,
        {
          authority,
          command,
          ...(proposal?.subject && proposal.readmit
            ? { approval: { subject: proposal.subject, readmit: proposal.readmit } }
            : {}),
          pages: page,
          binding,
          expectedPackageId: existing?.packageId ?? undefined,
          componentPackageId: component?.backendId,
          ...(component ? {} : { title: command.name }),
        },
      );
      const plugin = await runtime.registry.packageServer(userId, registration.server.pluginId);
      if (!plugin?.activeVersion)
        throw new OpensteerError({
          code: "conflict",
          message: "The published server version is unavailable.",
        });
      this.#options.changed(userId, pageChange(plugin.id));
      return { type: command.type, pluginId: plugin.id, version: plugin.activeVersion };
    }
    if (server && !server.page && !server.mcpPath)
      throw invalidPublication("The HTTP server must serve pages, declare an MCP path, or both.");
    if (!pages && !server) throw invalidPublication("Choose a part to publish.");
    const target = server && (await runtime.deviceRunner(server.targetDeviceId));
    if (server && !target)
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    const result = await runtime.apps.publish(
      authority
        ? { kind: "command", authority, command }
        : {
            kind: "person",
            ownerId: userId,
            originConnectionId,
            proposalSubject: proposal?.subject,
            readmit: proposal?.readmit,
          },
      command.idempotencyKey,
      {
        appId: component ? undefined : command.pluginId,
        name: command.name,
        ...(server ? { path: server.source, start: server.start } : { path: pages!.path }),
      },
      target
        ? {
            targetRunnerId: target,
            ...(component ? { componentId: component.backendId, stageServer: true } : {}),
            ...(server?.sourceOnTarget ? { sourceOnTarget: true } : {}),
            ...(server?.kind === "start" && server.prepare ? { prepare: server.prepare } : {}),
            ...(server?.kind === "start" && server.mcpPath ? { mcpPath: server.mcpPath } : {}),
            ...(server?.page === false ? { serverPage: false } : {}),
            ...(pages ? { pages } : {}),
            ...(selectedPage === "pages" ? { staticPageSelected: true } : {}),
            ...(binding ? { pluginBinding: binding } : {}),
          }
        : binding
          ? { pluginBinding: binding }
          : {},
    );
    // The app's store announces its own publication.
    return { type: command.type, pluginId: result.appId, version: result.version };
  }

  async #publishSandbox(
    command: PublishCommand,
    userId: UserId,
    runtime: NonNullable<PluginOwnerApiOptions["published"]>,
    path: string,
    authority?: CommandAuthority,
    originConnectionId?: string,
    proposal?: CommandProposal,
    binding?: PluginBindingRequest,
  ) {
    const { registry, apps } = runtime;
    if (command.pluginId && (await registry.backend(userId, command.pluginId))?.kind !== "engine")
      throw raisedBeforeEffect(
        new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
      );
    const source = await (async () => {
      await registry.admitPublication(userId, authority?.subject ?? { kind: "person" }, command);
      const key = publicationKey(command, userId, authority);
      const replay = await registry.sandboxPublication?.(userId, key);
      return replay ? { key, replay } : { key, source: await this.#folder(path) };
    })().catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
    if (source.replay) return { type: command.type, ...source.replay };
    const sandboxPage = source.source.files.some(({ path }) => path === "ui/index.html");
    const pageSource = selectPageSource(command.pageSource, [
      ...(sandboxPage ? ["sandbox" as const] : []),
      ...(command.parts.pages ? ["pages" as const] : []),
      ...(command.parts.server?.kind === "start" && command.parts.server.page
        ? ["server" as const]
        : []),
    ]);
    const pages =
      command.parts.pages && (await this.#prepareStaticPages(apps, command.parts.pages));
    const lineage =
      originConnectionId ?? (authority && callerLineage(authority.caller)?.agentConnectionId);
    const { key } = source;
    const part = command.parts.server;
    const previousServer =
      command.pluginId && registry.serverBackend
        ? await registry.serverBackend(userId, command.pluginId)
        : undefined;
    let component: ServerComponent | undefined;
    const result = await (async () => {
      let server:
        | { componentId: string; version: number; pendingKey: string; toolNames: string[] }
        | undefined;
      if (previousServer) await this.#stopBackend(runtime, userId, previousServer);
      if (part) {
        if (!registry.reserveServerComponent || !registry.serverToolNames)
          throw invalidPublication("Server publication is unavailable.");
        const hash = createHash("sha256").update(key).digest("hex");
        const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
        const backendId = `${part.kind === "start" ? "app" : "iin"}_${uuid}`;
        component = await registry
          .reserveServerComponent(
            userId,
            command.pluginId,
            backendId,
            part.kind === "start" ? "app" : "local-server",
            key,
          )
          .catch((error: unknown) => {
            throw error instanceof Error ? raisedBeforeEffect(error) : error;
          });
        const published = await this.#publishServerOrPages(
          command,
          userId,
          runtime,
          authority,
          component,
          originConnectionId,
          proposal,
        );
        server = {
          componentId: component.pluginId,
          version: published.version,
          pendingKey: key,
          toolNames: await registry.serverToolNames(userId, component.pluginId),
        };
      }
      const installed = await this.#call(
        this.#options.service.install(
          {
            ...source.source,
            ...(command.pluginId ? { plugin: command.pluginId } : {}),
            name: command.name,
            key,
            publication: {
              sandboxPage,
              pageSource: pageSource ?? null,
              ...(pages ? { pages } : {}),
              ...(server ? { server } : {}),
              ...(lineage && !command.pluginId ? { originConnectionId: lineage } : {}),
              ...(binding
                ? {
                    binding: {
                      userId: binding.userId,
                      originConnectionId: binding.originConnectionId,
                      subject: binding.subject,
                      connection: binding.connection,
                    },
                  }
                : {}),
            },
          },
          owner,
          undefined,
          authority || proposal?.readmit
            ? async () => {
                if (authority) await registry.admitPublication(userId, authority.subject, command);
                else if (this.#options.database) await proposal?.readmit?.(this.#options.database);
              }
            : undefined,
        ),
      );
      if (installed.status !== "installed") {
        const message = z.object({ message: z.string() }).safeParse(installed.error).data?.message;
        throw invalidPublication((message ?? "The sandbox did not build.").slice(0, 1_800));
      }
      return installed;
    })().catch(async (error: unknown) => {
      if (!component) throw error;
      let discarded: boolean;
      try {
        discarded = await this.#discardComponent(runtime, component);
      } catch {
        if (component.parentPluginId)
          await registry.recordInterruptedSandboxPublication?.(
            userId,
            component.parentPluginId,
            key,
          );
        throw new OpensteerError({
          code: "conflict",
          reason: "outcome_unknown",
          message: "The unpublished server could not be confirmed stopped.",
        });
      }
      if (discarded && error instanceof OpensteerError && error.reason !== "outcome_unknown")
        throw confirmedCommandFailure(error);
      throw error;
    });
    const version = await registry.enginePublishedVersion(
      userId,
      result.plugin.id,
      result.version.id,
    );
    if (!version)
      throw new OpensteerError({
        code: "conflict",
        message:
          "The plug-in engine committed the sandbox but its registry version is unavailable.",
      });
    this.#options.changed(userId, pageChange(result.plugin.id));
    return { type: command.type, pluginId: result.plugin.id, version: version.version };
  }

  recoverServerPublications() {
    return this.settleServerPublications();
  }

  settleServerPublications() {
    const runtime = this.#options.published;
    if (!runtime?.registry.pendingServerComponents) return Promise.resolve();
    this.#rerunPublicationRecovery = true;
    return (this.#recoveringPublications ??= this.#recoverPendingPublications(runtime));
  }

  async #recoverPendingPublications(runtime: NonNullable<PluginOwnerApiOptions["published"]>) {
    try {
      while (this.#rerunPublicationRecovery) {
        this.#rerunPublicationRecovery = false;
        for (const component of (await runtime.registry.pendingServerComponents?.()) ?? []) {
          if (component.pendingKey === null) continue;
          await this.#versions
            .run(component.parentPluginId ?? component.pendingKey, () =>
              this.#discardComponent(runtime, component, true),
            )
            .catch(() => undefined); // The durable reservation is retried on reconnect.
        }
      }
    } finally {
      this.#recoveringPublications = undefined;
    }
  }

  async #discardComponent(
    runtime: NonNullable<PluginOwnerApiOptions["published"]>,
    expected: ServerComponent,
    interrupted = false,
  ): Promise<boolean> {
    const { registry } = runtime;
    const component = (await registry.pendingServerComponents?.())?.find(
      (entry) => entry.pluginId === expected.pluginId && entry.pendingKey === expected.pendingKey,
    );
    if (!component?.pendingKey) return false;
    if (interrupted && component.parentPluginId)
      await registry.recordInterruptedSandboxPublication?.(
        component.ownerId,
        component.parentPluginId,
        component.pendingKey,
      );
    const backend = await registry.componentBackend?.(component.ownerId, component.pluginId);
    if (backend)
      await this.#removeBackend(
        runtime,
        component.ownerId,
        backend,
        `${component.pendingKey}:abandon`,
      );
    await registry.abandonServerComponent?.(component);
    return true;
  }

  async #stopBackend(
    runtime: NonNullable<PluginOwnerApiOptions["published"]>,
    ownerId: UserId,
    backend: { kind: string; legacyId: string },
  ) {
    if (backend.kind === "app")
      await runtime.apps.stop({ kind: "person", ownerId }, backend.legacyId, { requireStop: true });
    if (backend.kind === "local-server")
      await runtime.servers.requestState(
        ownerId,
        IntegrationServerIdSchema.parse(backend.legacyId),
        false,
      );
  }

  /**
   * Makes a Runner backing's numbered version the active one; false for the engine's and a
   * package's, which have no Runner version of their own. An app rolls back through its own
   * store, which announces itself; a server's version swap is announced here.
   */
  async #activateBackend(
    runtime: NonNullable<PluginOwnerApiOptions["published"]>,
    ownerId: UserId,
    pluginId: string,
    backend: { kind: string; legacyId: string; activeVersion: number | null },
    version: number,
  ): Promise<boolean> {
    if (backend.kind === "app") {
      await runtime.apps.rollback(ownerId, backend.legacyId, version);
      return true;
    }
    if (backend.kind !== "local-server" || !backend.activeVersion) return false;
    await runtime.servers.activateVersion(
      ownerId,
      IntegrationServerIdSchema.parse(backend.legacyId),
      backend.activeVersion,
      version,
    );
    this.#options.changed(ownerId, pageChange(pluginId));
    return true;
  }

  /** Every backing's numbered version: an app's, a server's or the engine's. */
  async #activate(command: ActivateCommand, userId: UserId): Promise<PluginCommandResult> {
    const runtime = this.#options.published;
    const previous = await runtime?.registry.serverBackend?.(userId, command.pluginId);
    const backend = await runtime?.registry.backend(userId, command.pluginId);
    if (
      runtime &&
      backend &&
      (await this.#activateBackend(runtime, userId, command.pluginId, backend, command.version))
    )
      return { type: command.type };
    const versionId = await this.#options.registry.engineVersion(
      userId,
      command.pluginId,
      command.version,
    );
    if (!versionId)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    if (runtime && previous) await this.#stopBackend(runtime, userId, previous);
    await this.#call(
      this.#options.service.activate({ plugin: command.pluginId, version: versionId }, owner),
    );
    this.#options.changed(userId, pageChange(command.pluginId));
    return { type: command.type };
  }

  /** An agent's command, admitted again just before its effect: what it held may have narrowed. */
  async #readmit(
    userId: UserId,
    authority: CommandAuthority,
    command: RemoveCommand | ActivateCommand,
  ) {
    if (!this.#options.database)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    await admitPluginServerCommand(this.#options.database, userId, authority.subject, command);
  }

  /**
   * Removes a plugin, whatever backs it, with its server components. An agent's removal comes
   * through the command door; each backing is admitted again as that agent where it is written.
   */
  async #remove(
    command: RemoveCommand,
    userId: UserId,
    key: string,
    authority?: CommandAuthority,
  ): Promise<PluginCommandResult> {
    const runtime = this.#options.published;
    const actor = authority
      ? ({ kind: "command", authority, command } as const)
      : ({ kind: "person", ownerId: userId } as const);
    const readmit = authority ? () => this.#readmit(userId, authority, command) : undefined;
    const changed = () => this.#options.changed(userId, pageChange(command.pluginId));
    if (runtime) {
      const backend = await runtime.registry.backend(userId, command.pluginId);
      if (backend?.kind === "engine") {
        const active = await runtime.registry.serverBackend?.(userId, command.pluginId);
        if (active && !active.retired) {
          await readmit?.();
          await this.#stopBackend(runtime, userId, active);
        }
      }
      if (backend?.kind === "app" || backend?.kind === "local-server") {
        await this.#removeBackend(runtime, userId, backend, key, actor, readmit);
        // An app's store announces its own removal.
        if (backend.kind === "local-server") changed();
        return { type: command.type };
      }
      if (backend?.kind === "package" && backend.packageId) {
        await runtime.packages.removePlugin({ userId }, backend.packageId, key, undefined, readmit);
        changed();
        return { type: command.type };
      }
    }
    await readmit?.();
    await this.#call(this.#options.service.remove({ plugin: command.pluginId }, owner));
    await this.#options.cancelPlugin?.(userId, command.pluginId);
    this.pages?.forget(command.pluginId);
    changed();
    return { type: command.type };
  }

  /** Removes a Runner backing: an app through its store, a server through its package. */
  async #removeBackend(
    runtime: NonNullable<PluginOwnerApiOptions["published"]>,
    userId: UserId,
    backend: { kind: string; legacyId: string; packageId: string | null },
    key: string,
    actor: Parameters<NonNullable<PluginOwnerApiOptions["published"]>["apps"]["delete"]>[0] = {
      kind: "person",
      ownerId: userId,
    },
    readmit?: () => Promise<unknown>,
  ) {
    if (backend.kind === "app") await runtime.apps.delete(actor, backend.legacyId);
    if (backend.kind !== "local-server") return;
    await readmit?.();
    await runtime.packages.removePublishedServer(
      { userId },
      {
        packageId: backend.packageId,
        serverId: IntegrationServerIdSchema.parse(backend.legacyId),
      },
      key,
    );
  }

  async #prepareStaticPages(
    apps: NonNullable<PluginOwnerApiOptions["published"]>["apps"],
    input: NonNullable<PublishCommand["parts"]["pages"]>,
  ) {
    const page = await apps.preparePages(input, {});
    return "html" in page
      ? page.html
      : {
          bundle: page.bundle.manifest,
          sizeBytes: page.bundle.totalBytes,
        };
  }

  async #place(command: PlaceCommand, userId: UserId, authority?: CommandAuthority) {
    const { runtime, backend, runnerId, link } = await (async () => {
      const runtime = this.#options.published;
      const link = await runtime?.registry.serverBackend?.(userId, command.pluginId);
      const backend = link ?? (await runtime?.registry.backend(userId, command.pluginId));
      if (
        !runtime ||
        !backend?.activeVersion ||
        (backend.kind !== "app" && backend.kind !== "local-server")
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      if (backend.activeVersion !== command.version)
        throw new OpensteerError({ code: "conflict", message: "The server's version changed." });
      const runnerId = await runtime.deviceRunner(command.targetDeviceId);
      if (!runnerId)
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      return { runtime, backend, runnerId, link };
    })().catch((error: unknown) => {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    });
    const current = link?.runtimeVersion ?? command.version;
    let version: number | null | undefined;
    if (backend.kind === "app") {
      version = await runtime.apps.place(
        authority ? { kind: "command", authority, command } : { kind: "person", ownerId: userId },
        backend.legacyId,
        current,
        runnerId,
        command.idempotencyKey,
        link?.hasSandbox === true,
      );
    } else {
      await runtime.servers.place(
        userId,
        IntegrationServerIdSchema.parse(backend.legacyId),
        current,
        runnerId,
        ...(authority ? ([{ authority, command }] as const) : []),
      );
      version = (await runtime.registry.backend(userId, command.pluginId))?.activeVersion;
    }
    if (!version)
      throw new OpensteerError({ code: "conflict", message: "The new placement is unavailable." });
    this.#options.changed(userId);
    return { type: command.type, version };
  }

  async #configureSchedule(
    command: Command<"plugins.schedule.configure">,
    subject: AuthoritySubject,
    key: string,
    userId: UserId,
  ) {
    await this.#call(
      this.#options.service.manage(
        {
          operation: "schedules.configure",
          input: {
            app: command.pluginId,
            name: command.schedule,
            enabled: command.enabled,
            enabler: { ...subject },
            key,
          },
        },
        owner,
      ),
    );
    this.#options.changed(userId, { pluginIds: [command.pluginId], categories: ["schedules"] });
    return { type: command.type } as const;
  }

  async #run(
    command: PluginCommand,
    userId: UserId,
    /** The person's session; null for an agent the door admitted, which links no account. */
    sessionId: string | null,
    proposal?: CommandProposal,
  ): Promise<PluginCommandResult> {
    const { service, settings } = this.#options;
    const creationKey = JSON.stringify([userId, command.type, command.idempotencyKey]);
    const changed = () => this.#options.changed(userId);
    const resourceChanged = (pluginId: string, ...categories: PluginResourceCategory[]) =>
      this.#options.changed(userId, { pluginIds: [pluginId], categories });
    const manage = async (operation: keyof typeof ownerManagementResults, input: object) =>
      ownerManagementResults[operation].parse(
        await this.#call(
          service.manage({ operation, input: input as Record<string, PluginJson> }, owner),
        ),
      );
    switch (command.type) {
      case "plugins.publish":
        return this.#publish(command, userId, undefined, proposal);
      case "plugins.connection.set":
        return this.#setConnection(userId, command, proposal?.subject ?? { kind: "person" }, {
          type: command.type,
          requestedBy: userId,
          idempotencyKey: command.idempotencyKey,
          request: { pluginId: command.pluginId, connection: command.connection },
          authoritySource: { kind: "person" },
          ...(proposal?.readmit ? { admit: proposal.readmit } : {}),
        });
      case "plugins.install": {
        const source = command.source;
        const result = await this.#call(
          service.install(
            source.kind === "catalog"
              ? { kind: "catalog", id: source.catalogId, key: creationKey }
              : { kind: source.kind, url: source.url, name: source.name, key: creationKey },
            owner,
          ),
        );
        if (result.status === "build-error") {
          const stage = z
            .enum(["source", "dependencies", "compile", "declaration", "retain", "migrate"])
            .safeParse(result.error.stage).data;
          const imported = result.error.code === "invalid-openapi";
          // The detailed diagnostic can quote source text. Keep it in the approved receipt,
          // and log only the engine's known stage and a fixed sentence.
          console.warn("Plugin install failed", {
            stage: imported ? "openapi-import" : (stage ?? "build"),
            message: imported
              ? "The OpenAPI document did not compile."
              : "The plugin did not build.",
          });
          const message = z.object({ message: z.string() }).safeParse(result.error).data?.message;
          return {
            type: command.type,
            result: {
              status: "build-error",
              message: (message ?? "The plugin did not build.").slice(0, 4_000),
            },
          };
        }
        // Its author was recorded when it became active: catalog code is reviewed upstream, and a
        // URL wrapper is generated code nobody reviewed.
        changed();
        return {
          type: command.type,
          result: {
            status: "installed",
            pluginId: result.plugin.id,
            ...(result.warnings ? { warnings: result.warnings } : {}),
          },
        };
      }
      case "plugins.version.activate":
        return this.#activate(command, userId);
      case "plugins.remove":
        return this.#remove(command, userId, creationKey);
      case "plugins.rename": {
        const runtime = this.#options.published;
        const backend = await runtime?.registry.backend(userId, command.pluginId);
        if (!runtime || !backend)
          throw raisedBeforeEffect(
            new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
          );
        // A name is the canonical record's, whatever backs the plugin; an app also retitles its tab.
        if (backend.kind === "app")
          await runtime.apps.rename(userId, backend.legacyId, command.name);
        else await runtime.registry.rename(userId, command.pluginId, command.name);
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return { type: command.type };
      }
      case "plugins.share.grant":
      case "plugins.share.revoke":
        return this.#share(command, userId);
      case "plugins.server.secrets.set": {
        const runtime = this.#options.published;
        const part = await this.#serverPart(userId, command.pluginId);
        if (!runtime || part?.kind !== "local-server")
          throw raisedBeforeEffect(
            new OpensteerError({ code: "not_found", message: "That item is unavailable." }),
          );
        await runtime.servers.setServerSecrets({
          actorUserId: userId,
          secrets: command.secrets,
          serverId: IntegrationServerIdSchema.parse(part.legacyId),
        });
        this.#options.changed(userId, { pluginIds: [command.pluginId] });
        return { type: command.type };
      }
      case "plugins.server.start":
      case "plugins.server.stop":
        return this.#serverState(userId, command);
      case "plugins.server.place":
        return this.#place(command, userId);
      case "plugins.hosted.deploy":
      case "plugins.hosted.cancel":
      case "plugins.hosted.remove":
        return this.#hosted(command, userId);
      case "plugins.access.set": {
        const pluginId =
          command.pluginId.startsWith("app_server_") && this.#options.database
            ? await new PluginRegistryStore(this.#options.database).localServerId(
                command.pluginId.slice("app_server_".length),
              )
            : command.pluginId;
        if (!pluginId)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        await settings.setAccess(userId, pluginId, command.access);
        if (command.access === "off") await this.#options.cancelPlugin?.(userId, pluginId);
        // Off takes the page away, and On brings it back.
        this.#options.changed(userId, pageChange(pluginId));
        return { type: command.type, access: command.access };
      }
      case "plugins.account.create": {
        const account = await this.#call(
          service.createApiKeyAccount(
            {
              provider: command.provider,
              method: command.method,
              fields: command.fields,
              key: creationKey,
              ...(command.label ? { label: command.label } : {}),
            },
            owner,
          ),
        );
        if (command.link)
          await this.#link(
            { ...command.link, accountId: account.id },
            userId,
            personSession(sessionId),
          );
        changed();
        return {
          type: command.type,
          account: {
            id: account.id,
            provider: account.provider,
            label: account.label.slice(0, 240),
          },
        };
      }
      case "plugins.account.remove": {
        const { affectedPlugins } = await this.#call(
          service.removeAccount({ account: command.accountId }, owner),
        );
        await Promise.all(
          affectedPlugins.map((plugin) => this.#options.cancelPlugin?.(userId, plugin)),
        );
        changed();
        return { type: command.type };
      }
      case "plugins.account.link":
        await this.#link(command, userId, personSession(sessionId));
        changed();
        return { type: command.type };
      case "plugins.account.unlink":
        await this.#call(
          service.unlinkAccount(
            {
              plugin: command.pluginId,
              requirement: command.requirement,
              scope: command.scope,
              account: command.accountId,
            },
            owner,
          ),
        );
        await this.#options.cancelPlugin?.(userId, command.pluginId);
        changed();
        return { type: command.type };
      case "plugins.schedule.configure":
        return this.#configureSchedule(
          command,
          proposal?.subject ?? { kind: "person" },
          creationKey,
          userId,
        );
      case "plugins.schedule.run":
        // The engine's own record of this key: the same run again is the same run, never another.
        await this.#call(
          service.resourcesUpdate(
            {
              pluginId: command.pluginId,
              change: {
                action: "schedule.run",
                schedule: command.schedule,
                scheduleId: command.scheduleId,
              },
              key: createHash("sha256").update(creationKey).digest("hex"),
            },
            owner,
          ),
        );
        resourceChanged(command.pluginId, "schedules", "scheduledRuns");
        return { type: command.type };
      case "plugins.workflow.start": {
        const run = EngineWorkflowRunSchema.parse(
          await manage("workflowRuns.start", {
            app: command.pluginId,
            workflow: command.workflow,
            input: command.input,
            key: createHash("sha256").update(creationKey).digest("hex"),
          }),
        );
        resourceChanged(command.pluginId, "workflowRuns");
        return { type: command.type, runId: run.id };
      }
      case "plugins.workflow.stop":
        await manage("workflowRuns.stop", { app: command.pluginId, run: command.runId });
        resourceChanged(command.pluginId, "workflowRuns");
        return { type: command.type };
      case "plugins.webhook.remove":
      case "plugins.webhook.removal.confirm":
        await manage(
          command.type === "plugins.webhook.remove" ? "webhooks.remove" : "webhooks.confirmRemoval",
          { app: command.pluginId, subscription: command.webhookId },
        );
        resourceChanged(command.pluginId, "webhooks");
        return { type: command.type };
      case "plugins.webhook.setup.complete":
        await manage("webhookSetup.complete", {
          app: command.pluginId,
          subscription: command.webhookId,
          revision: command.revision,
          state: command.state,
          ...(command.secret ? { secret: command.secret } : {}),
        });
        resourceChanged(command.pluginId, "webhooks");
        return { type: command.type };
    }
  }

  async #link(
    input: {
      pluginId: string;
      requirement: string;
      scope: "app" | "user";
      accountId: string;
      consent: PluginConsent;
    },
    userId: UserId,
    sessionId: string,
  ) {
    const consent = await this.#call(
      this.#options.service.linkAccount(
        {
          plugin: input.pluginId,
          requirement: input.requirement,
          scope: input.scope,
          account: input.accountId,
          consent: input.consent,
        },
        owner,
      ),
    );
    await this.#options.accountLinked({
      owner: userId,
      plugin: input.pluginId,
      requirement: input.requirement,
      scope: input.scope,
      consent: ConsentSchema.parse(consent),
      settlementSessionId: sessionId,
    });
  }
}

/**
 * The plugin commands whose effect admits an agent again where it is written (a publish, a
 * placement, a connection, a share): every other agent's plugin command acts as the owner, its
 * attempt recorded by the door under the last admission.
 */
export const pluginCommandsAdmittedAtEffect: ReadonlySet<string> = new Set([
  "plugins.publish",
  "plugins.remove",
  "plugins.version.activate",
  "plugins.share.grant",
  "plugins.share.revoke",
  "plugins.schedule.configure",
  "plugins.connection.set",
  "plugins.server.place",
  "plugins.hosted.deploy",
  "plugins.hosted.cancel",
  "plugins.hosted.remove",
  "plugins.server.start",
  "plugins.server.stop",
]);

/** Linking an account is the person's own consent: only their session gives it. */
function personSession(sessionId: string | null): string {
  if (sessionId === null)
    throw new OpensteerError({ code: "internal", message: "Linking an account needs the person" });
  return sessionId;
}

export function isPluginCommand(command: { type: string }): command is PluginCommand {
  return command.type.startsWith("plugins.");
}

function catalogEntry(entry: {
  id: string;
  name: string;
  description: string;
  category?: string | undefined;
  icons: unknown;
  auth: unknown[];
}) {
  return {
    id: entry.id.slice(0, 240),
    name: entry.name.slice(0, 240),
    description: clip(entry.description, 1_000),
    icon: null,
    iconRef: pluginIconRefOf(entry.icons, "catalog"),
    auth: each(
      entry.auth,
      z.object({
        method: z.string().min(1),
        kind: z.enum(["secrets", "oauth2"]),
        label: z.string().optional(),
      }),
      8,
    ).map((auth) => ({
      method: auth.method.slice(0, 240),
      kind: auth.kind,
      label: (auth.label || (auth.kind === "secrets" ? "API key" : "Sign in")).slice(0, 240),
    })),
  };
}
