import { appPermissions } from "./app-permissions.js";
import { serverProvider } from "./server-provider.js";
import { createHash } from "node:crypto";
import {
  allTools,
  hiddenTarget,
  OpensteerError,
  type AccessDecision,
  type UserId,
} from "@opensteer/core";
import {
  companyProvides,
  decideInstallation,
  defaultPluginRules,
  effectivePluginRule,
  pluginListLimit,
  type PluginAgentStore,
  type PluginInventoryItem,
  type PluginPlacement,
  type PluginRecord,
  type PluginStore,
} from "@opensteer/database";
import {
  pluginDetailPreview,
  pluginReads,
  pluginsInstalledPageMax,
  type AccessPluginView,
  type InstalledPluginView,
  type PluginInstallationView,
  type PluginServerView,
  type PluginSummaryView,
  type PluginVersionView,
  type PluginsInstalledFilter,
} from "@opensteer/protocol";
import { z } from "zod";
import type { pluginAccountRecords } from "./engine-storage.js";
import { keysetPage } from "./keyset-page.js";
import { sandboxScreen } from "./parts/sandbox-screens.js";
import type { ServerPart } from "./parts/server-part.js";
import type { PluginHosting } from "./plugin-hosting.js";
import type { PluginService } from "./plugin-service.js";
import type { CatalogStanding, PluginUpdater } from "./plugin-updater.js";

export interface PluginCatalogueOptions {
  readonly plugins: Pick<PluginStore, "database" | "inventoryPage" | "get" | "versions">;
  /** What each computer last said about its servers; memory only, no query per row. */
  readonly server: Pick<ServerPart, "online" | "observed" | "refusal">;
  readonly hosting: Pick<PluginHosting, "detail">;
  /** How each plugin from the catalog stands there, from what the Home last read of it. */
  readonly catalog?: Pick<PluginUpdater, "standing">;
  /** The person's rules, and what each plugin asks for, both read from the Home's own record. */
  readonly settings: Pick<PluginAgentStore, "settings">;
  readonly accounts: (pluginIds: string[]) => ReturnType<typeof pluginAccountRecords>;
}
type Settings = Awaited<ReturnType<PluginAgentStore["settings"]>>;

/** One plugin as every list shows it, with the parts its active version has. */
export interface CatalogueRow {
  readonly summary: PluginSummaryView;
  readonly namespace: string | null;
  readonly sandbox: boolean;
  /** What agents grant and call a server's tools under. */
  readonly provider: string | null;
  readonly providers?: readonly {
    alias: string;
    installation: PluginRecord["installations"][number];
  }[];
  /** Where the server's own computer reaches it. */
  readonly localUrl: string | null;
}

/** One activation of a plugin's page: a new version or a rollback is another. */
export interface PluginPage {
  /** Only an isolated, private task preview has a single viewing session and no app API. */
  readonly previewSession?: string;
  readonly name: string;
  readonly version: number;
  readonly generation: number;
  /** `screens`: not a plugin's, the active phone interface's own screens (`UiBuildService`). */
  readonly source: NonNullable<PluginInventoryItem["pageSource"]> | "screens";
  readonly state: PluginInstallationView["state"];
}

type PluginPageView =
  | { readonly kind: "page"; readonly page: PluginPage }
  /** `refused`: why the company keeps it from running, where the person did not turn it off. */
  | { readonly kind: "off"; readonly name: string; readonly refused: string | null }
  | { readonly kind: "no-page" };

function tabState(resolved: PluginPageView) {
  if (resolved.kind === "no-page") return null;
  if (resolved.kind === "off") return { name: resolved.name, state: "off" as const };
  return {
    name: resolved.page.name,
    state: resolved.page.state === "running" ? ("open" as const) : resolved.page.state,
  };
}

const cursorSchema = z.object({ scope: z.string(), name: z.string(), id: z.string() });
const versionKey = (version: PluginVersionView) => String(version.version).padStart(16, "0");

/**
 * What the Home knows about a person's plugins, for every reader: the person's lists and screens,
 * an agent's plugin list, and a page's list of the apps beside it. One query reads a page of the
 * inventory with each plugin's parts, placement, access and cloud copy; a server's live state is
 * what its computer last reported. The accounts a plugin asks for come from the Home's record of
 * them: a list never waits for the engine and never wakes it.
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
          filter.deviceId ?? null,
        ]),
      )
      .digest("base64url")
      .slice(0, 22);
    const after = cursor === undefined ? undefined : readCursor(cursor, scope);
    const page = await this.#options.plugins.inventoryPage(owner, {
      ...(filter.hasPage === undefined ? {} : { hasPage: filter.hasPage }),
      ...(filter.query ? { query: filter.query } : {}),
      ...(filter.pluginId === undefined ? {} : { pluginIds: [filter.pluginId] }),
      ...(filter.deviceId === undefined ? {} : { deviceId: filter.deviceId }),
      ...(after ? { cursor: after } : {}),
      limit,
    });
    return {
      items: await this.#rows(owner, page.items),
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
    return (await this.#rows(owner, items))[0] ?? null;
  }

  async #rows(owner: UserId, items: readonly PluginInventoryItem[]): Promise<CatalogueRow[]> {
    if (!items.length) return [];
    const [standing, settings, accounts] = await Promise.all([
      this.#options.catalog?.standing(),
      this.#options.settings.settings(owner),
      this.#options.accounts(items.flatMap(({ id, sandbox }) => (sandbox ? [id] : []))),
    ]);
    return items.map((item) =>
      this.#row(
        item,
        settings.find(({ pluginId }) => pluginId === item.id),
        accounts.get(item.id),
        standing?.(item),
      ),
    );
  }

  /**
   * Resolves a plugin's page in one statement: either its servable `PluginPage`, or why it cannot
   * be served (`off` when turned off, `no-page` when missing or its active version has no page).
   */
  async pageView(
    owner: UserId,
    pluginId: string,
    database?: PluginStore["database"],
  ): Promise<PluginPageView> {
    const { items } = await this.#options.plugins.inventoryPage(
      owner,
      { pluginIds: [pluginId], limit: 1 },
      database,
    );
    return this.#pageView(items[0]);
  }

  #pageView(item: PluginInventoryItem | undefined): PluginPageView {
    if (!item || item.pageSource === null) return { kind: "no-page" };
    if (item.access === "off")
      return { kind: "off", name: item.name, refused: item.company.refused };
    return {
      kind: "page",
      page: {
        name: item.name,
        version: item.version,
        generation: item.activationGeneration,
        source: item.pageSource,
        // Static pages and a sandbox's page are always open; a server's page follows the server.
        state:
          item.pageSource === "server" ? this.#state(item.placement, item.serverKind) : "running",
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
    return tabState(await this.pageView(owner, pluginId, database));
  }

  /**
   * `pageState` of every plugin asked about, null included. One statement for as many plugins as
   * the inventory answers at once; tabs can name more, their plugins may be gone.
   */
  async pageStates(
    owner: UserId,
    pluginIds: readonly string[],
    database?: PluginStore["database"],
  ) {
    const states = new Map<string, ReturnType<typeof tabState>>(pluginIds.map((id) => [id, null]));
    const ids = [...states.keys()];
    for (let at = 0; at < ids.length; at += pluginListLimit) {
      const asked = ids.slice(at, at + pluginListLimit);
      const { items } = await this.#options.plugins.inventoryPage(
        owner,
        { pluginIds: asked, limit: asked.length },
        database,
      );
      for (const item of items) states.set(item.id, tabState(this.#pageView(item)));
    }
    return states;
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
        "versions" | "versionCount" | "share" | "hosted"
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
        {
          company: plugin.company,
          id: plugin.id,
          hosted: plugin.hosted,
          pageSource: plugin.version.pageSource,
        },
        options,
      ),
    ]);
    return {
      row,
      plugin,
      versions: versions.items,
      versionCount: versions.count,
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
    const working =
      plugin?.activeVersion &&
      workingVersion(plugin.activeVersion, plugin.version?.server?.kind, plugin.installations);
    const versions = rows
      .filter((row) => row.prunedAt === null)
      .map((row): PluginVersionView => ({
        version: row.version,
        id: row.sandbox?.deploymentId ?? String(row.version),
        createdAt: row.createdAt.toISOString(),
        active: row.version === working,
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

  #row(
    item: PluginInventoryItem,
    settings: Settings[number] | undefined,
    declared: { accounts: PluginSummaryView["accounts"]; iconRef: string | null } | undefined,
    catalog: CatalogStanding | undefined,
  ): CatalogueRow {
    const { placement } = item;
    const { managed, refused, required } = item.company;
    const provided = companyProvides(this.#options.plugins.database, item.source);
    return {
      summary: {
        id: item.id,
        name: item.name.slice(0, 240),
        slug: pluginSlug(item),
        description: item.description?.slice(0, 1_000) || null,
        // A sandbox declares its own.
        iconRef: item.sandbox ? (declared?.iconRef ?? null) : (catalog?.iconRef ?? null),
        origin: originView(item.source),
        author: item.author,
        ...(managed ? { company: { required } } : {}),
        ...(refused === null ? {} : { refused }),
        version: workingVersion(item.version, item.serverKind, item.installations),
        chosenVersion: item.version,
        decision: oneDecision(item, settings),
        accounts: declared?.accounts.filter(({ requirement }) => !provided(requirement)) ?? [],
        server: this.#server(item),
        update: catalog?.update ?? null,
        hasPage: item.pageSource !== null,
        shared: item.shared,
        taskId: item.threadId,
        updatedAt: item.updatedAt.toISOString(),
      },
      namespace: item.namespace,
      sandbox: item.sandbox,
      providers: item.installations.map((installation) => ({
        alias: serverProvider(item, installation.installationId),
        installation,
      })),
      provider: item.server ? serverProvider(item, placement?.installationId) : null,
      localUrl: placement?.port ? `http://127.0.0.1:${placement.port}` : null,
    };
  }

  #server(item: PluginInventoryItem): PluginServerView | null {
    const { serverKind: kind } = item;
    if (!kind) return null;
    return {
      kind,
      app: item.serverApp && {
        bundleId: item.serverApp.bundleId,
        name: item.serverApp.name.slice(0, 120),
      },
      platforms: item.serverPlatforms && [...item.serverPlatforms],
      multiple: kind === "app" || (!item.sandbox && kind !== "start"),
      installations: item.installations.flatMap((row) =>
        row.deviceId && row.deviceName && row.version !== null
          ? [
              {
                deviceId: row.deviceId,
                name: row.deviceName.slice(0, 240),
                version: row.version,
                state: item.company.refused === null ? this.#state(row, kind) : "stopped",
                desiredState: row.desiredState,
                lastError: (item.company.refused ?? row.lastError)?.slice(0, 2_000) ?? null,
                refusal: this.#refusal(item, row),
                permissions: appPermissions(row, this.#options.server.online(row.computerId)),
                channel: row.channel,
              },
            ]
          : [],
      ),
      secretCount: item.serverSecrets,
    };
  }

  /** What this computer said of the version chosen now; what it said of another one is over. */
  #refusal({ version }: PluginInventoryItem, { installationId }: PluginPlacement) {
    const refusal = this.#options.server.refusal(installationId);
    return refusal?.version === version ? refusal : null;
  }

  /** A withdrawn running intent reads stopped. Otherwise use the computer's last word. */
  #state(
    placement: PluginPlacement | null,
    kind: PluginInventoryItem["serverKind"],
  ): PluginInstallationView["state"] {
    if (!placement || placement.desiredState === "stopped") return "stopped";
    if (!this.#options.server.online(placement.computerId)) return "offline";
    // On wherever it is installed, whether or not a call has its app open now.
    if (kind === "app") return placement.lastError ? "failed" : "running";
    const observed = this.#options.server.observed(
      placement.installationId,
      Number(placement.generation),
    );
    if (observed) return observed === "starting" ? "stopped" : observed;
    return placement.lastError ? "failed" : "stopped";
  }
}

/**
 * The version that works. Each Mac takes a version of an app over once it has it, so until one did,
 * and where all refused it, that is still the one before.
 */
function workingVersion(
  active: number,
  kind: PluginInventoryItem["serverKind"] | undefined,
  installations: readonly Pick<PluginPlacement, "version">[],
): number {
  const placed = installations.flatMap(({ version }) => version ?? []);
  return kind !== "app" || !placed.length || placed.includes(active) ? active : Math.max(...placed);
}

/** What agents type after `tools.`, or its name while nothing of it has built. */
export function pluginSlug({ name, namespace }: Pick<PluginInventoryItem, "name" | "namespace">) {
  return (namespace ?? name).slice(0, 240);
}

export function originView(source: PluginInventoryItem["source"]): PluginSummaryView["origin"] {
  switch (source.origin) {
    case "catalog":
      return { kind: "catalog", catalogId: source.id.slice(0, 240) };
    // Apps know no such kind: `company` says whose it is.
    case "company":
    case "agent":
      return { kind: "agent" };
    default: {
      const url = "url" in source && typeof source.url === "string" ? source.url : null;
      return { kind: source.origin, url: url?.slice(0, 2_048) ?? null };
    }
  }
}

/** What agents may do with it now, where every computer or account it works through agrees. */
function oneDecision(
  item: PluginInventoryItem,
  settings: Settings[number] | undefined,
): AccessDecision | null {
  const rules = settings ?? defaultPluginRules;
  const decisions = new Set<AccessDecision>([
    ...item.installations.map(
      (installation) => decideInstallation(rules, installation, { given: allTools }).answer,
    ),
    ...(settings?.linkedAccounts ?? []).map(
      (account) => effectivePluginRule(rules, account).decision,
    ),
  ]);
  if (!decisions.size) return rules.decision;
  return decisions.size === 1 ? [...decisions][0]! : null;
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

/** What a plugin's own screen reads beside the inventory. */
export interface PluginScreenSources {
  readonly database: PluginStore["database"];
  readonly service: Pick<PluginService, "detail" | "accounts">;
  readonly catalogue: Pick<PluginCatalogue, "detail">;
  readonly settings: Pick<PluginAgentStore, "settings" | "versionAuthors">;
  /** The plugin's rules, where it works, and the tools they can name. */
  readonly access: (owner: UserId, pluginId: string) => Promise<AccessPluginView | undefined>;
  readonly webhooks?: { readonly origin: () => Promise<string | undefined> };
  /** Present when this Host serves plugin pages. */
  readonly pages?: object;
}

const notFound = () => hiddenTarget("That item is unavailable.", "not_found");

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
    const providers = row.providers ?? [];
    if (!visible(plugin.id) && (row.sandbox || !providers.some((p) => visible(p.alias)))) return [];
    return [
      {
        id: plugin.id,
        name: plugin.name,
        namespace: row.namespace,
        sandbox: row.sandbox,
        version: plugin.version,
        hasPage: plugin.hasPage,
        ...(plugin.update ? { update: plugin.update } : {}),
        provider,
        providers,
        server: plugin.server && {
          ...plugin.server,
          installations: plugin.server.installations.map((installation) => ({
            ...installation,
            providerId: providers.find((p) => p.installation.deviceId === installation.deviceId)
              ?.alias,
          })),
          ...(row.localUrl ? { localUrl: row.localUrl } : {}),
        },
      },
    ];
  });
}

/**
 * One plugin with everything its screen shows: its rules, its accounts and background work when it
 * has a sandbox, where its server part runs, who it is shared with and its cloud copy. Outside the
 * owner's plugins it reads as not found.
 */
export async function pluginScreen(
  sources: PluginScreenSources,
  userId: UserId,
  pluginId: string,
  signal?: AbortSignal,
) {
  const [detail, access] = await Promise.all([
    sources.catalogue.detail(userId, pluginId, { refreshCloud: true }),
    sources.access(userId, pluginId),
  ]);
  if (!detail || !access) throw notFound();
  const { row, plugin, ...parts } = detail;
  const { refused } = plugin.company;
  const provided = companyProvides(sources.database, plugin.source);
  const sandbox = row.sandbox
    ? await sandboxScreen(
        { service: sources.service, settings: sources.settings, origin: sources.webhooks?.origin },
        userId,
        pluginId,
        signal,
      )
    : undefined;
  return pluginReads["plugins.get"].output.parse({
    plugin: row.summary,
    access,
    requirements: [],
    skills: null,
    skillCount: 0,
    schedules: [],
    workflows: null,
    webhooks: [],
    webhookUnavailable: null,
    backgroundUnavailable: null,
    ...sandbox,
    ...(sandbox
      ? {
          // One the company has not signed in yet waits for the company, not for the person.
          requirements: sandbox.requirements.filter(
            ({ name, links }) => !provided(name) || links.some(({ account }) => account.company),
          ),
        }
      : {}),
    ...(refused === null ? {} : { backgroundUnavailable: refused }),
    ...parts,
    page: row.summary.hasPage
      ? {
          reference: { kind: "plugin" as const, pluginId },
          unavailable:
            refused !== null
              ? refused
              : plugin.access === "off"
                ? "Set this plugin to Allow to open its page."
                : sources.pages
                  ? null
                  : "Plugin pages are unavailable on this Host.",
        }
      : null,
  } satisfies InstalledPluginView);
}
