import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import type {
  PluginAgentStore,
  PluginInventoryItem,
  PluginPlacement,
  PluginRecord,
  PluginStore,
} from "@opensteer/database";
import { localMcpLaunchSecrets } from "@opensteer/integration-core";
import {
  pluginDetailPreview,
  pluginLocalToolsMax,
  pluginReads,
  pluginToolsMax,
  pluginsInstalledPageMax,
  type InstalledPluginView,
  type PluginLocalToolView,
  type PluginServerSummaryView,
  type PluginServerView,
  type PluginSummaryView,
  type PluginVersionView,
  type PluginsInstalledFilter,
} from "@opensteer/protocol";
import { z } from "zod";
import { PluginServiceError, type PluginCaller } from "./engine-protocol.js";
import { keysetPage } from "./keyset-page.js";
import { hostError } from "./parts/sandbox-part.js";
import {
  hostScreen,
  pluginSettings,
  sandboxScreen,
  sandboxSummary,
  unlistedHostCode,
  type HostCodeView,
} from "./parts/sandbox-screens.js";
import type { ServerPart } from "./parts/server-part.js";
import type { PluginHosting } from "./plugin-hosting.js";
import type { PluginService } from "./plugin-service.js";

export interface PluginCatalogueOptions {
  readonly hostUnavailable?: () => boolean;
  readonly plugins: Pick<PluginStore, "inventoryPage" | "get" | "versions">;
  /** What each computer last said about its servers; memory only, no query per row. */
  readonly server: Pick<ServerPart, "online" | "observed">;
  readonly hosting: Pick<PluginHosting, "detail">;
}

/** One plugin as every list shows it, with the parts its active version has. */
export interface CatalogueRow {
  readonly summary: PluginSummaryView;
  readonly namespace: string | null;
  /** Whether the plugin engine holds the active version (its code, or a host plugin's accounts). */
  readonly sandbox: boolean;
  /** Whether the active version's code runs on the plugin host. */
  readonly host: boolean;
  /** What agents grant and call a server's tools under. */
  readonly provider: string | null;
  /** Where the server's own computer reaches it. */
  readonly localUrl: string | null;
}

/** One activation of a plugin's page: a new version or a rollback is another. */
export interface PluginPage {
  readonly name: string;
  readonly version: number;
  readonly generation: number;
  /** `screens`: not a plugin's, the active phone interface's own screens (`UiBuildService`). */
  readonly source: NonNullable<PluginInventoryItem["pageSource"]> | "screens";
  readonly state: PluginServerSummaryView["state"];
}

const cursorSchema = z.object({ scope: z.string(), name: z.string(), id: z.string() });
const versionKey = (version: PluginVersionView) => String(version.version).padStart(16, "0");

/**
 * What the Home knows about a person's plugins, for every reader: the person's lists and screens,
 * an agent's plugin list, and a page's list of the apps beside it. One query reads a page of the
 * inventory with each plugin's parts, placement, access and cloud copy; a server's live state is
 * what its computer last reported. The engine's account status is not read here: a list never
 * waits for the engine and never wakes it. The person's screens lay it over a page below.
 */
export class PluginCatalogue {
  readonly #options: PluginCatalogueOptions;
  constructor(options: PluginCatalogueOptions) {
    this.#options = options;
  }

  /** One page of the installed list, by name. A cursor from another filter is refused. */
  async list(
    owner: UserId,
    filter: PluginsInstalledFilter = {},
    cursor?: string,
    limit: number = pluginsInstalledPageMax,
  ): Promise<{ items: CatalogueRow[]; cursor: string | null }> {
    const scope = createHash("sha256")
      .update(
        JSON.stringify([
          filter.hasPage ?? null,
          filter.query?.toLocaleLowerCase() ?? null,
          filter.pluginId ?? null,
        ]),
      )
      .digest("base64url")
      .slice(0, 22);
    const after = cursor === undefined ? undefined : readCursor(cursor, scope);
    const page = await this.#options.plugins.inventoryPage(owner, {
      ...(filter.hasPage === undefined ? {} : { hasPage: filter.hasPage }),
      ...(filter.query ? { query: filter.query } : {}),
      ...(filter.pluginId === undefined ? {} : { pluginIds: [filter.pluginId] }),
      ...(after ? { cursor: after } : {}),
      limit,
    });
    return {
      items: page.items.map((item) => this.#row(item)),
      cursor: page.nextCursor
        ? Buffer.from(JSON.stringify({ scope, ...page.nextCursor })).toString("base64url")
        : null,
    };
  }

  async row(owner: UserId, pluginId: string): Promise<CatalogueRow | null> {
    const { items } = await this.#options.plugins.inventoryPage(owner, {
      pluginIds: [pluginId],
      limit: 1,
    });
    return items[0] ? this.#row(items[0]) : null;
  }

  /**
   * Resolves a plugin's page in one statement: either its servable `PluginPage`, or why it cannot
   * be served (`off` when turned off, `no-page` when missing or its active version has no page).
   */
  async pageView(
    owner: UserId,
    pluginId: string,
    database?: PluginStore["database"],
  ): Promise<
    | { readonly kind: "page"; readonly page: PluginPage }
    | { readonly kind: "off"; readonly name: string }
    | { readonly kind: "no-page" }
  > {
    const { items } = await this.#options.plugins.inventoryPage(
      owner,
      { pluginIds: [pluginId], limit: 1 },
      database,
    );
    const item = items[0];
    if (!item || item.pageSource === null) return { kind: "no-page" };
    if (item.access === "off") return { kind: "off", name: item.name };
    return {
      kind: "page",
      page: {
        name: item.name,
        version: item.version,
        generation: item.activationGeneration,
        source: item.pageSource,
        // Static pages and a sandbox's page are always open; a server's page follows the server.
        state: item.pageSource === "server" ? this.#state(item.placement) : "running",
      },
    };
  }

  /**
   * A plugin's page as the gateway serves it: which activation, which part, and whether a server
   * behind it runs. Null when the plugin is Off or its active version has no page. One statement.
   */
  async page(
    owner: UserId,
    pluginId: string,
    database?: PluginStore["database"],
  ): Promise<PluginPage | null> {
    const resolved = await this.pageView(owner, pluginId, database);
    return resolved.kind === "page" ? resolved.page : null;
  }

  /**
   * A plugin's page as its tab shows it: null when the plugin is missing or its active version has
   * no page; `off` when turned off; otherwise `open` or the server's non-running state. One statement.
   */
  async pageState(owner: UserId, pluginId: string, database?: PluginStore["database"]) {
    const resolved = await this.pageView(owner, pluginId, database);
    if (resolved.kind === "no-page") return null;
    if (resolved.kind === "off") return { name: resolved.name, state: "off" as const };
    return {
      name: resolved.page.name,
      state: resolved.page.state === "running" ? ("open" as const) : resolved.page.state,
    };
  }

  /**
   * One plugin with the parts of its screen the registry holds: its server, its newest versions,
   * who its page is shared with and its cloud copy. Null outside the owner's plugins.
   */
  async detail(
    owner: UserId,
    pluginId: string,
    options?: { readonly refreshCloud?: boolean },
  ): Promise<
    | ({ readonly row: CatalogueRow; readonly plugin: PluginRecord } & Pick<
        InstalledPluginView,
        "versions" | "versionCount" | "server" | "share" | "hosted"
      >)
    | null
  > {
    const [row, plugin] = await Promise.all([
      this.row(owner, pluginId),
      this.#options.plugins.get(owner, pluginId),
    ]);
    if (!row || !plugin?.version) return null;
    const [versions, hosting] = await Promise.all([
      this.versions(owner, pluginId, { max: pluginDetailPreview.versions }),
      this.#options.hosting.detail(
        owner,
        { id: plugin.id, hosted: plugin.hosted, pageSource: plugin.version.pageSource },
        options,
      ),
    ]);
    return {
      row,
      plugin,
      versions: versions.items,
      versionCount: versions.count,
      server: this.#serverView(plugin),
      ...hosting,
    };
  }

  /** A page of a plugin's kept versions, newest first. */
  async versions(
    owner: UserId,
    pluginId: string,
    page: { readonly max: number; readonly cursor?: string },
  ): Promise<{ items: PluginVersionView[]; cursor: string | null; count: number }> {
    const [plugin, rows] = await Promise.all([
      this.#options.plugins.get(owner, pluginId),
      this.#options.plugins.versions(owner, pluginId),
    ]);
    const versions = rows
      .filter((row) => row.prunedAt === null)
      .map((row): PluginVersionView => ({
        version: row.version,
        id: row.sandbox?.deploymentId ?? String(row.version),
        createdAt: row.createdAt.toISOString(),
        active: row.version === plugin?.activeVersion,
        author: row.author,
      }));
    const result = keysetPage(versions, versionKey, {
      scope: `versions/${pluginId}`,
      ...(page.cursor ? { cursor: page.cursor } : {}),
      max: page.max,
      descending: true,
    });
    return { ...result, count: versions.length };
  }

  #row(item: PluginInventoryItem): CatalogueRow {
    const { placement } = item;
    return {
      summary: {
        id: item.id,
        name: item.name.slice(0, 240),
        slug: (item.namespace ?? item.name).slice(0, 240),
        icon: null,
        iconRef: null,
        author: item.author,
        access: item.access,
        activeVersion: String(item.version),
        status: item.host && item.hostStartFailed ? "not-built" : "ready",
        ...(item.host && this.#options.hostUnavailable?.() ? { unavailable: true } : {}),
        accounts: { required: 0, linked: 0 },
        version: item.version,
        hasPage: item.pageSource !== null,
        taskId: item.threadId,
        server: item.server ? this.#summary(placement) : null,
        updatedAt: item.updatedAt.toISOString(),
      },
      namespace: item.namespace,
      sandbox: item.sandbox,
      host: item.host,
      provider: item.server ? `app_server_${item.transportId ?? item.id}` : null,
      localUrl: placement?.port ? `http://127.0.0.1:${placement.port}` : null,
    };
  }

  #summary(placement: PluginPlacement | null): PluginServerSummaryView {
    return { computerId: placement?.computerId ?? null, state: this.#state(placement) };
  }

  /** A withdrawn running intent reads stopped. Otherwise use the computer's last word. */
  #state(placement: PluginPlacement | null): PluginServerSummaryView["state"] {
    if (!placement || placement.desiredState === "stopped") return "stopped";
    if (!this.#options.server.online(placement.computerId)) return "offline";
    const observed = this.#options.server.observed(
      placement.pluginId,
      Number(placement.generation),
    );
    if (observed) return observed === "starting" ? "stopped" : observed;
    return placement.lastError ? "failed" : "stopped";
  }

  #serverView(plugin: PluginRecord): PluginServerView | null {
    const server = plugin.version?.server;
    if (!server) return null;
    const { placement } = plugin;
    return {
      ...this.#summary(placement),
      kind: server.kind,
      desiredState: placement?.desiredState ?? "stopped",
      lastError: placement?.lastError?.slice(0, 2_000) ?? null,
      secretCount: server.kind === "launch" ? localMcpLaunchSecrets(server.launch).length : 0,
    };
  }
}

function readCursor(cursor: string, scope: string) {
  const parsed = cursorSchema.safeParse(
    (() => {
      try {
        return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success || parsed.data.scope !== scope)
    throw new OpensteerError({
      code: "bad_request",
      reason: "plugin-cursor-stale",
      message: "This list changed. Open it again.",
    });
  return { name: parsed.data.name, id: parsed.data.id };
}

/** A device data app or a server's tools as the device stack lists them, before the switch. */
export type LocalTool = Omit<PluginLocalToolView, "access" | "toolCount" | "readOnlyToolCount">;

/** What the person's screens read beside the inventory: the engine, their switches, their devices. */
export interface PluginScreenSources {
  readonly service: Pick<PluginService, "state" | "installed" | "detail" | "accounts">;
  readonly catalogue: Pick<PluginCatalogue, "list" | "detail">;
  readonly settings: Pick<PluginAgentStore, "settings" | "versionAuthors">;
  /** The owner's device data apps and servers in the plugin namespace, read live. */
  readonly localTools?: (owner: UserId, id?: string) => Promise<readonly LocalTool[]>;
  readonly webhooks?: { readonly origin: () => Promise<string | undefined> };
  /** Present when this Host serves plugin pages. */
  readonly pages?: object;
  /** What a host plugin's code shows: its tools, skills, schedules and workflows. */
  readonly hostCode?: (owner: UserId, pluginId: string) => Promise<HostCodeView>;
}

const personal: PluginCaller = { caller: "personal", mode: "automatic" };
const notFound = () =>
  new OpensteerError({ code: "not_found", message: "That item is unavailable." });

/** An accounts-only app cannot override the host's identity or start failure. */
function hostIdentity({ host, summary }: CatalogueRow) {
  if (!host) return {};
  const { name, slug, status } = summary;
  return { name, slug, ...(status === "ready" ? {} : { status }) };
}

/** One page of installed plugins, with the engine's account status for this page's rows. */
export async function installedPage(
  sources: PluginScreenSources,
  userId: UserId,
  filter: PluginsInstalledFilter,
  cursor?: string,
  signal?: AbortSignal,
): Promise<{ plugins: PluginSummaryView[]; cursor: string | null }> {
  const page = await sources.catalogue.list(userId, filter, cursor);
  const sandboxed = page.items.filter((row) => row.sandbox).map((row) => row.summary.id);
  // Temporary bridge (see PluginAccounts): the engine also holds the host plugins' accounts,
  // so this one read serves both formats.
  const engine =
    sandboxed.length && sources.service.state().status === "ready"
      ? await sources.service
          .installed({ plugins: sandboxed }, personal, signal)
          .catch((error: unknown) => {
            if (error instanceof PluginServiceError && error.code === "unavailable") return [];
            return hostError(error);
          })
      : [];
  const settings = engine.length
    ? await pluginSettings(
        sources.settings,
        userId,
        engine.map(({ plugin }) => ({ pluginId: plugin.id, version: plugin.activeVersion })),
      )
    : [];
  return {
    plugins: page.items.map((row) => {
      const installed = engine.find(({ plugin }) => plugin.id === row.summary.id);
      return installed
        ? {
            ...row.summary,
            ...sandboxSummary(
              installed.plugin,
              installed,
              settings.find((entry) => entry.pluginId === row.summary.id),
            ),
            ...hostIdentity(row),
          }
        : row.summary;
    }),
    cursor: page.cursor,
  };
}

/**
 * The first screen of Plugins, or of Apps with `hasPage`: one page of the inventory by name.
 * A sandbox plugin's account status comes from the engine when the engine is running; a list
 * never waits for the engine and never starts it. Local tools come from the device stack.
 */
export async function installedList(
  sources: PluginScreenSources,
  userId: UserId,
  filter: PluginsInstalledFilter = {},
  signal?: AbortSignal,
) {
  const [page, settings, local] = await Promise.all([
    installedPage(sources, userId, filter, undefined, signal),
    pluginSettings(sources.settings, userId),
    sources.localTools?.(userId) ?? [],
  ]);
  const access = (id: string) => settings.find((row) => row.pluginId === id)?.access ?? "all";
  return {
    plugins: page.plugins,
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

/** One device data app with its tools and the person's switch, as its screen shows it. */
export async function deviceDataTool(sources: PluginScreenSources, userId: UserId, id: string) {
  const [local, settings] = await Promise.all([
    id.startsWith("app_device_") ? (sources.localTools?.(userId, id) ?? []) : [],
    pluginSettings(sources.settings, userId),
  ]);
  const tool = local.find((entry) => entry.id === id && entry.kind === "device-app");
  if (!tool)
    throw new OpensteerError({
      code: "not_found",
      message: "This isn't available to agents anymore. It may have been removed on its device.",
    });
  return {
    ...tool,
    tools: tool.tools.slice(0, pluginToolsMax),
    toolCount: tool.tools.length,
    readOnlyToolCount: tool.tools.filter(({ readOnly }) => readOnly).length,
    access: settings.find((row) => row.pluginId === tool.id)?.access ?? "all",
  };
}

/**
 * Every plugin an agent may see, as its list shows it: the inventory cut to what `visible`
 * holds, each with where its server runs. A server that serves a page carries the local URL its
 * computer calls it at, and every server the provider its tools list under.
 */
export async function agentInventory(
  catalogue: Pick<PluginCatalogue, "list">,
  userId: UserId,
  visible: (pluginId: string) => boolean,
  filter: PluginsInstalledFilter = {},
) {
  const { items } = await catalogue.list(userId, filter, undefined, 500);
  return items.flatMap((row) => {
    const { summary: plugin, provider } = row;
    if (!visible(plugin.id)) return [];
    return [
      {
        id: plugin.id,
        name: plugin.name,
        namespace: row.namespace,
        sandbox: row.sandbox,
        host: row.host,
        version: plugin.version,
        hasPage: plugin.hasPage,
        provider,
        server: plugin.server && {
          ...plugin.server,
          ...(row.localUrl ? { localUrl: row.localUrl } : {}),
        },
      },
    ];
  });
}

/**
 * One plugin with everything its screen shows: its accounts, tools and background work when it
 * has a sandbox, its server part, who it is shared with and its cloud copy. Outside the owner's
 * plugins it reads as not found.
 */
export async function pluginScreen(
  sources: PluginScreenSources,
  userId: UserId,
  pluginId: string,
  signal?: AbortSignal,
) {
  const detail = await sources.catalogue.detail(userId, pluginId, { refreshCloud: true });
  if (!detail) throw notFound();
  const { row, plugin: _plugin, ...parts } = detail;
  const page = (access: "all" | "off") =>
    row.summary.hasPage
      ? {
          reference: { kind: "plugin" as const, pluginId },
          unavailable:
            access === "off"
              ? "Turn this plugin on to open its page."
              : sources.pages
                ? null
                : "Plugin pages are unavailable on this Host.",
        }
      : null;
  if (row.host) {
    // Temporary bridge (see PluginAccounts): the engine holds the host plugin's accounts, and
    // this screen reads them as it does a sandbox plugin's.
    const host = await hostScreen(
      { service: sources.service, settings: sources.settings, origin: sources.webhooks?.origin },
      userId,
      pluginId,
      {
        accounts: row.sandbox,
        code: (await sources.hostCode?.(userId, pluginId)) ?? unlistedHostCode,
      },
      signal,
    );
    return pluginReads["plugins.get"].output.parse({
      plugin: { ...row.summary, ...host.summary, ...hostIdentity(row) },
      ...host.view,
      ...parts,
      page: page(host.access),
    } satisfies InstalledPluginView);
  }
  if (row.sandbox) {
    const sandbox = await sandboxScreen(
      { service: sources.service, settings: sources.settings, origin: sources.webhooks?.origin },
      userId,
      pluginId,
      signal,
    );
    return pluginReads["plugins.get"].output.parse({
      plugin: { ...row.summary, ...sandbox.summary },
      ...sandbox.view,
      ...parts,
      page: page(sandbox.access),
    } satisfies InstalledPluginView);
  }
  const [settings, local] = await Promise.all([
    pluginSettings(sources.settings, userId),
    row.provider ? sources.localTools?.(userId, row.provider) : undefined,
  ]);
  const tools = local?.[0]?.tools;
  return pluginReads["plugins.get"].output.parse({
    plugin: row.summary,
    requirements: [],
    tools:
      tools
        ?.slice(0, pluginDetailPreview.tools)
        .map(({ name, readOnly }) => ({ name, description: "", readOnly })) ?? null,
    toolCount: tools?.length ?? 0,
    skills: null,
    skillCount: 0,
    schedules: [],
    workflows: null,
    webhooks: [],
    webhookUnavailable: null,
    backgroundUnavailable: null,
    page: page(settings.find((entry) => entry.pluginId === pluginId)?.access ?? "all"),
    ...parts,
  } satisfies InstalledPluginView);
}
