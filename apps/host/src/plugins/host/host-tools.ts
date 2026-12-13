import { createHash } from "node:crypto";
import { OpensteerError, type UserId, type Blocked } from "@opensteer/core";
import {
  pluginOwnerId,
  type PluginCaller,
  type PluginInput,
  type PluginOutput,
  type EngineAccountMetadata,
} from "../engine-protocol.js";
import {
  canonical,
  defaultSearchLimits,
  encodeToolName,
  nearest,
  parseToolPath,
  toolTypes,
} from "@opensteer/plugin-engine-mcp";
import {
  PluginStore,
  type PluginHostToolListing,
  type PluginHostStore,
  type PluginHostCode,
} from "@opensteer/database";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { description, type Description } from "@opensteer/plugin-host/protocol";
import { sql, type NotNull } from "kysely";
import { z } from "zod";
import type { PluginAuthority } from "../plugin-authority.js";
import type { PluginService } from "../plugin-service.js";
import type { HostProviders } from "../host-providers.js";
import { localToolPath } from "../provider-names.js";
import { pluginTargetBlocked, pluginToolReason } from "../target-blocked.js";
import type { PluginHostClient } from "./host-client.js";
import type { PluginHostProcess } from "./host-process.js";
import type { HostBuildFiles } from "./host-builds.js";
import type { HostGrants } from "./host-grants.js";
import { hostMcp, listPages, type McpOptions } from "./host-mcp.js";
import { mergedSearch, type Listed, type Search } from "./host-search.js";
import { hostRoute } from "./host-program.js";

const ownerContext = { caller: pluginOwnerId, mode: "automatic" } as const;
const object = z.record(z.string(), z.unknown());
const listedTool = z.object({
  name: z.string().min(1).max(256),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: object,
  outputSchema: object.optional(),
  annotations: object.optional(),
  _meta: object.optional(),
});
export const toolPage = z.object({
  tools: z.array(listedTool),
  nextCursor: z.string().min(1).optional(),
});
const day = 24 * 60 * 60_000;

export interface HostPlugin {
  id: string;
  name: string;
  namespace: string;
  version: number;
  generation: number;
  host: PluginHostCode;
  ownerId: UserId;
  slots: Description["accounts"];
  mcp: boolean;
}

export interface HostTool extends Listed {
  app: HostPlugin;
  readOnly: boolean;
  revision?: string | undefined;
  selection: string;
}

export function hostVersion(app: HostPlugin) {
  return `${app.version}:${app.generation}:${app.host.build}`;
}

function listing(tool: z.infer<typeof listedTool>): PluginHostToolListing {
  const meta = tool._meta ?? {};
  return {
    name: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? {},
    meta,
    blocked: meta["com.opensteer/unavailable"]
      ? { message: tool.description || "Part of this plugin is unavailable." }
      : null,
  };
}

export const hostPath = (app: HostPlugin, name: string) =>
  localToolPath(app.namespace, encodeToolName(name));
const unavailable = (reason: string): Blocked => ({
  code: "unavailable",
  message: reason.slice(0, 2000),
  next: "Continue with other plugins and check this plugin's setup in Plugins.",
});
const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message.slice(0, 2000) : "The plugin host is unavailable.";
export const changed = () =>
  new OpensteerError({
    code: "conflict",
    message:
      "Plugin context changed. Check the active version, accounts and arguments before making a new call.",
    reason: "context-changed",
  });

export interface HostToolsOptions {
  store: PluginHostStore;
  service: PluginService;
  client: PluginHostClient;
  process: Pick<PluginHostProcess, "state">;
  grants: Pick<HostGrants, "issue">;
  builds: HostBuildFiles;
  authority: PluginAuthority;
  localProviders?: Pick<HostProviders, "providers">;
  onError: (error: unknown) => void;
}

export class HostTools {
  readonly options: HostToolsOptions;
  readonly #refreshes = new Map<string, Promise<void>>();
  readonly #listed = new Map<string, { selection: string; at: number }>();
  readonly #details = new Map<string, Map<string, PluginHostToolListing>>();
  readonly #failures = new Map<string, string>();

  constructor(options: HostToolsOptions) {
    this.options = options;
  }

  async plugins(owner: UserId) {
    const rows = await this.options.store.database
      .selectFrom("plugins as p")
      .innerJoin("pluginVersions as v", (join) =>
        join.onRef("v.pluginId", "=", "p.id").onRef("v.version", "=", "p.activeVersion"),
      )
      .leftJoin("pluginHostBuilds as b", (join) =>
        join.on(sql<boolean>`b.digest = v.host->>'build'`),
      )
      .select([
        "p.id",
        "p.ownerId",
        "p.name",
        "p.namespace",
        "v.version",
        "p.activationGeneration",
        "v.host",
        "b.description",
      ])
      .where("p.ownerId", "=", owner)
      .where("p.deleting", "=", false)
      .where("v.host", "is not", null)
      .$narrowType<{ host: NotNull }>()
      .orderBy("p.id")
      .execute();
    return rows.map((row): HostPlugin => {
      const record = description.safeParse(row.description).data;
      return {
        id: row.id,
        ownerId: owner,
        name: row.name,
        namespace: row.namespace ?? row.id,
        version: row.version,
        generation: Number(row.activationGeneration),
        host: row.host,
        slots: record?.accounts ?? [],
        mcp: record?.mcp !== null,
      };
    });
  }

  async routes(owner: UserId, input: { paths: readonly string[] } | { code: string }) {
    return hostRoute(new Set((await this.plugins(owner)).map((app) => app.namespace)), input);
  }

  async check(app: HostPlugin, personal = false) {
    const store = new PluginStore(this.options.store.database);
    const active = personal
      ? await store.get(app.ownerId, app.id).then(
          (row) =>
            row?.version?.host && {
              version: row.activeVersion,
              host: row.version.host,
              activationGeneration: row.activationGeneration,
            },
        )
      : await store.activeHost(app.ownerId, app.id);
    if (
      !active ||
      active.version !== app.version ||
      active.host.build !== app.host.build ||
      Number(active.activationGeneration) !== app.generation
    )
      throw changed();
  }

  async selection(app: HostPlugin) {
    const settings = await this.options.store.settings(app.id);
    const links = app.slots.length
      ? (
          await sql<{
            account: string;
            requirement: string;
            scope: string;
            consent: string;
            label: string;
            generation: number;
          }>`
      select l.account,l.requirement,l.scope,l.consent,a.label,a.credential_generation as generation
      from plugin_engine.opensteer_account_links l join plugin_engine.plugin_engine_accounts a on a.id=l.account
      where l.app=${app.id} order by l.requirement,l.created_at,l.account`.execute(
            this.options.store.database,
          )
        ).rows
      : [];
    return {
      digest: createHash("sha256")
        .update(canonicalJson([hostVersion(app), links, settings]))
        .digest("hex"),
      links,
      hasSettings: settings.length > 0,
    };
  }

  async grant(app: HostPlugin, authorize: () => Promise<void>, signal?: AbortSignal) {
    await authorize();
    const detail = app.slots.length
      ? (await this.options.service.installed({ plugins: [app.id] }, ownerContext, signal)).find(
          (d) => d.plugin.id === app.id,
        )
      : undefined;
    if (app.slots.length && !detail) throw changed();
    return {
      ownerId: app.ownerId,
      plugin: app.id,
      build: app.host.build,
      slots: app.slots,
      links: detail?.links ?? [],
      authorize,
    };
  }

  async mcp(
    app: HostPlugin,
    method: string,
    params: Record<string, unknown>,
    options: McpOptions = {},
    authorize: () => Promise<void> = () => this.check(app),
  ) {
    const grant = await this.grant(app, authorize, options.signal);
    return hostMcp(this.options.client, this.options.grants, grant, method, params, {
      ...options,
      ...(method === "tools/list"
        ? {}
        : { onToolsChanged: () => this.changed(app.ownerId, app.id) }),
    });
  }

  /** Drops what this Home remembers of a removed plugin's listing; its rows go with the plugin. */
  forget(plugin: string) {
    this.#listed.delete(plugin);
    this.#details.delete(plugin);
    this.#failures.delete(plugin);
  }

  changed(owner: UserId, plugin: string) {
    void this.refresh(owner, plugin).catch(this.options.onError);
  }

  async refresh(owner: UserId, plugin: string) {
    const previous = this.#refreshes.get(plugin);
    const work = (async () => {
      await previous?.catch(() => undefined);
      const app = (await this.plugins(owner)).find((p) => p.id === plugin);
      if (!app || !(await new PluginStore(this.options.store.database).activeHost(owner, plugin)))
        return;
      const { digest } = await this.selection(app);
      const tools = app.mcp
        ? await listPages(async (params) => {
            const parsed = toolPage.parse(await this.mcp(app, "tools/list", params));
            return { items: parsed.tools.map(listing), nextCursor: parsed.nextCursor };
          })
        : [];
      const paths = new Set<string>();
      for (const tool of tools) {
        const path = hostPath(app, tool.name);
        if (path.length > 256 || parseToolPath(path).malformed || paths.has(path))
          throw new Error("The plugin listed an invalid or duplicate tool path.");
        paths.add(path);
      }
      if (await this.options.store.replaceTools(plugin, app.host.build, tools)) {
        this.#listed.set(plugin, { selection: digest, at: Date.now() });
        this.#details.delete(plugin);
        this.#failures.delete(plugin);
      }
    })();
    this.#refreshes.set(plugin, work);
    try {
      await work;
    } catch (error) {
      this.#failures.set(plugin, reasonOf(error));
      throw error;
    } finally {
      if (this.#refreshes.get(plugin) === work) this.#refreshes.delete(plugin);
    }
  }

  async #full(
    app: HostPlugin,
    summary: PluginHostToolListing,
    context: PluginCaller,
    signal?: AbortSignal,
  ) {
    if (summary.meta["com.opensteer/describe"] !== "per-tool") return summary;
    const cache = this.#details.get(app.id) ?? new Map<string, PluginHostToolListing>();
    this.#details.set(app.id, cache);
    const known = cache.get(summary.name);
    if (known) return known;
    const authorize = async () => {
      await this.options.authority.assert(context, "describe", app.id);
      await this.check(app, context.caller === pluginOwnerId);
    };
    const raw = await this.mcp(
      app,
      "opensteer/describe",
      { name: summary.name },
      { signal },
      authorize,
    );
    await authorize();
    const tool = listing(listedTool.parse(raw.tool));
    if (
      tool.name !== summary.name ||
      tool.meta["com.opensteer/revision"] !== summary.meta["com.opensteer/revision"]
    )
      throw changed();
    cache.set(summary.name, tool);
    return tool;
  }

  async visible(context: PluginCaller, apps: HostPlugin[]) {
    const access = await this.options.authority.authorize({ ...context, operation: "listTools" });
    if (!access.allowed)
      throw new OpensteerError({ code: "forbidden", message: "Plugin discovery is unavailable." });
    return {
      access,
      apps: apps.filter((app) => !access.visible || access.visible.includes(app.id)),
    };
  }

  async catalog(
    owner: UserId,
    context: PluginCaller,
    plugins: HostPlugin[],
    paths?: readonly string[],
    signal?: AbortSignal,
  ) {
    const { apps, access } = await this.visible(context, plugins);
    const tools: HostTool[] = [];
    const unavailableApps: NonNullable<PluginOutput<"search">["unavailableApps"]> = [];
    if (!apps.length) return { tools, unavailableApps };
    const saved = await this.options.store.tools(
      owner,
      apps.map((a) => a.id),
    );
    const wanted = paths && new Set(paths.map(canonical));
    for (const app of apps) {
      const setting = access.grants?.[app.id];
      const off = setting === "off";
      let blocked = pluginToolReason({ tool: "", write: false, setting, outsideGrant: false });
      const state = this.options.process.state();
      if (!off && state.status === "unavailable")
        blocked = unavailable(state.reason ?? "The plugin host is unavailable.");
      let entries = saved.filter((t) => t.pluginId === app.id && t.build === app.host.build);
      let selection = "";
      let accounts = "";
      try {
        if (!blocked) {
          const selected = await this.selection(app);
          selection = selected.digest;
          accounts = selected.links
            .map((l) => `${l.requirement}: ${l.label} (${l.account})`)
            .join("; ");
          const snapshot = this.#listed.get(app.id);
          if (
            (!snapshot && (!entries.length || app.slots.length || selected.hasSettings)) ||
            (snapshot && snapshot.selection !== selection) ||
            this.#failures.has(app.id)
          ) {
            await (this.#refreshes.get(app.id) ?? this.refresh(owner, app.id));
            entries = (await this.options.store.tools(owner, [app.id])).filter(
              (t) => t.build === app.host.build,
            );
          } else if (
            Date.now() - (snapshot?.at ?? entries[0]?.listedAt.getTime() ?? 0) > day &&
            !this.#refreshes.has(app.id)
          )
            this.changed(owner, app.id);
          if (app.slots.length) {
            const [detail] = await this.options.service.installedIfReady(
              { plugins: [app.id] },
              ownerContext,
              signal,
            );
            const readiness: EngineAccountMetadata["readiness"] =
              detail?.readiness ??
              Object.fromEntries(
                app.slots.map((slot) => [
                  slot.name,
                  {
                    state:
                      slot.many ||
                      selected.links.some(
                        (l) => l.requirement === slot.name && l.scope === slot.owner,
                      )
                        ? "usable"
                        : "required-but-missing",
                    consent: null,
                  },
                ]),
              );
            if (Object.values(readiness).some((r) => r.state !== "usable"))
              blocked = pluginTargetBlocked({
                id: app.id,
                name: app.name,
                reason: "This plugin needs account setup.",
                readiness,
                requirements: Object.fromEntries(
                  app.slots.map((s) => [s.name, { scope: s.owner }]),
                ),
                connection: access.connected === true,
              });
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        blocked = unavailable(reasonOf(error));
      }
      if (blocked)
        unavailableApps.push({ app: app.id, name: app.name, reason: blocked.message, blocked });
      const namespace = {
        path: localToolPath(app.namespace),
        app: app.name,
        ...(accounts ? { accounts } : {}),
        ...(blocked ? { blocked } : {}),
      };
      for (const entry of entries) {
        if (entry.annotations.readOnlyHint !== true && access.readOnlyGrant?.includes(app.id))
          continue;
        const path = hostPath(app, entry.name);
        let tool: PluginHostToolListing = entry;
        let reason = blocked ?? (entry.blocked ? unavailable(entry.blocked.message) : undefined);
        if (!reason && wanted?.has(canonical(path))) {
          try {
            tool = await this.#full(app, entry, context, signal);
          } catch (error) {
            signal?.throwIfAborted();
            reason = unavailable(reasonOf(error));
          }
        }
        const readOnly = tool.annotations.readOnlyHint === true;
        if (!readOnly && access.readOnlyGrant?.includes(app.id)) continue;
        reason ??= pluginToolReason({
          tool: entry.name,
          write: !readOnly,
          setting,
          outsideGrant: false,
        });
        const revision = tool.meta["com.opensteer/revision"];
        tools.push({
          app,
          tool,
          namespace,
          path,
          selection,
          readOnly,
          blocked: reason,
          revision: typeof revision === "string" ? revision : undefined,
        });
      }
    }
    return { tools, unavailableApps };
  }

  async hasOtherSources(owner: UserId, context: PluginCaller) {
    const old = await this.options.store.database
      .selectFrom("plugins as p")
      .innerJoin("pluginVersions as v", (j) =>
        j.onRef("v.pluginId", "=", "p.id").onRef("p.activeVersion", "=", "v.version"),
      )
      .select("p.id")
      .where("p.ownerId", "=", owner)
      .where("p.deleting", "=", false)
      .where("v.sandbox", "is not", null)
      .where("v.host", "is", null)
      .execute();
    const access = await this.options.authority.authorize({ ...context, operation: "search" });
    return (
      old.some((row) => !access.visible || access.visible.includes(row.id)) ||
      Boolean((await this.options.localProviders?.providers(context))?.length)
    );
  }

  async search(
    owner: UserId,
    context: PluginCaller,
    input: PluginInput<"search">,
    signal?: AbortSignal,
    onlyHost = false,
  ): Promise<Search> {
    const apps = await this.plugins(owner);
    const namespace = canonical(input.namespace ?? "").split(".")[0];
    const matched = apps.filter((a) => !namespace || a.namespace === namespace);
    if (!onlyHost && !matched.length) return this.options.service.search(input, context, signal);
    const { tools, unavailableApps } = await this.catalog(
      owner,
      context,
      matched,
      undefined,
      signal,
    );
    const engine: Search = { items: [], namespaces: [], next: null, remaining: 0, unavailableApps };
    const until = (input.offset ?? 0) + (input.limit ?? defaultSearchLimits.defaultItems);
    if (!onlyHost && !namespace && (await this.hasOtherSources(owner, context))) {
      const hostIds = new Set(apps.map((a) => a.id));
      const permission = await this.options.authority.authorize({
        ...context,
        operation: "search",
      });
      if (!permission.allowed) throw changed();
      // A read grant may remove writes anywhere in the returned order, including
      // past this page. Count only the items left after applying that grant.
      const countVisible = Boolean(permission.readOnlyGrant?.length);
      let offset = 0;
      do {
        const result = await this.options.service.search(
          { ...input, offset, limit: Math.min(100, until) },
          context,
          signal,
        );
        engine.items.push(
          ...result.items.filter((item) => item.blocked?.code !== "access_required"),
        );
        engine.namespaces.push(...result.namespaces);
        if (!offset)
          unavailableApps.push(
            ...(result.unavailableApps ?? []).filter((a) => !hostIds.has(a.app)),
          );
        engine.remaining = result.remaining;
        if (!result.items.length) break;
        offset += result.items.length;
      } while (engine.remaining && (countVisible || engine.items.length < until));
    }
    return mergedSearch(input, tools, engine);
  }

  async describe(
    owner: UserId,
    context: PluginCaller,
    input: PluginInput<"describe">,
    signal?: AbortSignal,
    onlyHost = false,
  ): Promise<PluginOutput<"describe">> {
    const apps = await this.plugins(owner);
    const match = (path: string) => apps.find((a) => a.namespace === parseToolPath(path).namespace);
    const paths = input.paths.filter((path) => !match(path));
    if (!onlyHost && paths.length === input.paths.length)
      return this.options.service.describe(input, context, signal);
    const selected = apps.filter((a) => input.paths.some((path) => match(path) === a));
    const { tools, unavailableApps } = await this.catalog(
      owner,
      context,
      selected,
      input.paths,
      signal,
    );
    const other =
      !onlyHost && paths.length
        ? await this.options.service.describe({ paths }, context, signal)
        : undefined;
    const items: PluginOutput<"describe">["items"] = [];
    const missing: PluginOutput<"describe">["missing"] = [];
    const namespaces = new Map<unknown, PluginOutput<"describe">["namespaces"][number]>();
    for (const path of input.paths) {
      const name = canonical(path);
      const remote = other?.items.find((t) => canonical(t.path) === name);
      const app = match(path);
      const found = tools.find((t) => canonical(t.path) === name);
      if (found) {
        const { tool, blocked } = found;
        items.push({
          path: found.path,
          description: tool.description ?? tool.title ?? "",
          ...(blocked
            ? { blocked }
            : { signature: toolTypes(tool.inputSchema, tool.outputSchema).signature }),
        });
        namespaces.set(found.namespace.path, found.namespace);
      } else if (remote) {
        items.push(remote);
        for (const ns of other!.namespaces)
          if (name.startsWith(canonical(String(ns.path)) + ".")) namespaces.set(ns.path, ns);
      } else {
        const candidates = tools.filter((t) => t.app === app);
        const closest = nearest(
          name,
          candidates.map((t) => canonical(t.path)),
          3,
        );
        missing.push(
          other?.missing.find((t) => t.path === path) ?? {
            path,
            matches: closest.map((p) => candidates.find((t) => canonical(t.path) === p)!.path),
          },
        );
      }
    }
    unavailableApps.push(...(other?.unavailableApps ?? []));
    return {
      items,
      missing,
      namespaces: [...namespaces.values()],
      ...(unavailableApps.length ? { unavailableApps } : {}),
    };
  }

  async resolveTools(
    owner: UserId,
    context: PluginCaller,
    paths: string[],
    signal?: AbortSignal,
  ): Promise<PluginOutput<"resolveTools">> {
    const apps = await this.plugins(owner);
    const other = paths.filter(
      (path) => !apps.some((a) => a.namespace === parseToolPath(path).namespace),
    );
    if (other.length === paths.length)
      return this.options.service.resolveTools({ paths }, context, signal);
    const { tools } = await this.catalog(
      owner,
      context,
      apps.filter((a) => paths.some((p) => parseToolPath(p).namespace === a.namespace)),
      paths,
      signal,
    );
    const remote = other.length
      ? await this.options.service.resolveTools({ paths: other }, context, signal)
      : [];
    return paths.map((path) => {
      if (other.includes(path)) return remote.shift() ?? null;
      const tool = tools.find((t) => canonical(t.path) === canonical(path));
      return tool
        ? {
            plugin: tool.app.id,
            name: tool.app.name,
            version: hostVersion(tool.app),
            readOnly: tool.readOnly,
            ...(tool.blocked ? { blocked: tool.blocked } : {}),
          }
        : null;
    });
  }
}
