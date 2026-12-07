import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import type {
  PluginInventoryItem,
  PluginPlacement,
  PluginRecord,
  PluginStore,
} from "@opensteer/database";
import { localMcpLaunchSecrets } from "@opensteer/integration-core";
import {
  pluginDetailPreview,
  pluginsInstalledPageMax,
  type InstalledPluginView,
  type PluginServerSummaryView,
  type PluginServerView,
  type PluginSummaryView,
  type PluginVersionView,
  type PluginsInstalledFilter,
} from "@opensteer/protocol";
import { z } from "zod";
import { keysetPage } from "./keyset-page.js";
import type { ServerPart } from "./parts/server-part.js";
import type { PluginHosting } from "./plugin-hosting.js";

export interface PluginCatalogueOptions {
  readonly plugins: Pick<PluginStore, "inventoryPage" | "get" | "versions">;
  /** What each computer last said about its servers; memory only, no query per row. */
  readonly server: Pick<ServerPart, "online" | "observed">;
  readonly hosting: Pick<PluginHosting, "detail">;
}

/** One plugin as every list shows it, with the parts its active version has. */
export interface CatalogueRow {
  readonly summary: PluginSummaryView;
  readonly namespace: string | null;
  readonly sandbox: boolean;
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
  readonly source: NonNullable<PluginInventoryItem["pageSource"]>;
  readonly state: PluginServerSummaryView["state"];
}

const cursorSchema = z.object({ scope: z.string(), name: z.string(), id: z.string() });
const versionKey = (version: PluginVersionView) => String(version.version).padStart(16, "0");

/**
 * What the Home knows about a person's plugins, for every reader: the person's lists and screens,
 * an agent's plugin list, and a page's list of the apps beside it. One query reads a page of the
 * inventory with each plugin's parts, placement, access and cloud copy; a server's live state is
 * what its computer last reported. The engine's account status is not read here: a list never
 * waits for the engine and never wakes it.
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
      .update(JSON.stringify([filter.hasPage ?? null, filter.query?.toLocaleLowerCase() ?? null]))
      .digest("base64url")
      .slice(0, 22);
    const after = cursor === undefined ? undefined : readCursor(cursor, scope);
    const page = await this.#options.plugins.inventoryPage(owner, {
      ...(filter.hasPage === undefined ? {} : { hasPage: filter.hasPage }),
      ...(filter.query ? { query: filter.query } : {}),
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
   * A plugin's page as the gateway serves it: which activation, which part, and whether a server
   * behind it runs. Null when the plugin is Off or its active version has no page. One statement.
   */
  async page(owner: UserId, pluginId: string): Promise<PluginPage | null> {
    const { items } = await this.#options.plugins.inventoryPage(owner, {
      pluginIds: [pluginId],
      limit: 1,
    });
    const item = items[0];
    if (!item || item.access === "off" || item.pageSource === null) return null;
    return {
      name: item.name,
      version: item.version,
      generation: item.activationGeneration,
      source: item.pageSource,
      // Static pages and a sandbox's page are always open; a server's page follows the server.
      state: item.pageSource === "server" ? this.#state(item.placement) : "running",
    };
  }

  /** A plugin's page as its tab shows it: open unless a server serves it and is not running. */
  async pageState(owner: UserId, pluginId: string) {
    const page = await this.page(owner, pluginId);
    return (
      page && {
        name: page.name,
        state: page.state === "running" ? ("open" as const) : page.state,
      }
    );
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
      .map(
        (row): PluginVersionView => ({
          version: row.version,
          id: row.sandbox?.deploymentId ?? String(row.version),
          createdAt: row.createdAt.toISOString(),
          active: row.version === plugin?.activeVersion,
          author: row.author,
        }),
      );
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
        status: "ready",
        accounts: { required: 0, linked: 0 },
        version: item.version,
        hasPage: item.pageSource !== null,
        taskId: item.threadId,
        server: item.server ? this.#summary(placement) : null,
        updatedAt: item.updatedAt.toISOString(),
      },
      namespace: item.namespace,
      sandbox: item.sandbox,
      provider: item.server ? `app_server_${item.transportId ?? item.id}` : null,
      localUrl: placement?.port ? `http://127.0.0.1:${placement.port}` : null,
    };
  }

  #summary(placement: PluginPlacement | null): PluginServerSummaryView {
    return { computerId: placement?.computerId ?? null, state: this.#state(placement) };
  }

  /** Whether a server runs, from its computer's last word; its record only says what was asked. */
  #state(placement: PluginPlacement | null): PluginServerSummaryView["state"] {
    if (!placement) return "stopped";
    if (!this.#options.server.online(placement.computerId)) return "offline";
    const observed = this.#options.server.observed(
      placement.pluginId,
      Number(placement.generation),
    );
    if (observed) return observed === "starting" ? "stopped" : observed;
    return placement.desiredState === "running" && placement.lastError ? "failed" : "stopped";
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
