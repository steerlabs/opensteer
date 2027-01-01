import { serverProvider } from "../../plugins/server-provider.js";
import type { AccessAsk } from "../../access/access-ask.js";
import { pluginAccessTarget } from "../../plugins/plugin-permission.js";
import {
  grantHolds,
  pluginGrantTarget,
  pluginAccountLimits,
} from "../../plugins/plugin-authority.js";
import { parseToolPath } from "@opensteer/plugin-engine-mcp";
import {
  asksWhenCalled,
  pluginAsksFirst,
  pluginDecision,
  programAsksFirst,
} from "../../plugins/plugin-permission.js";
import {
  pluginListedOnceAllowed,
  pluginNotListed,
  pluginTargetBlocked,
} from "../../plugins/target-blocked.js";
import { pluginAccountResult } from "../request-result.js";
import type { PluginCaller, PluginHostProvider } from "../../plugins/engine-protocol.js";
import {
  givenResources,
  hiddenTarget,
  agentOperationHoldMs,
  AgentOperationTargetSchema,
  OpensteerError,
  type ThreadAccessMode,
  requestOperationCallsMaxLength,
  threadAccessModeAtMost,
  ToolBlockedError,
  type Blocked,
  type UserId,
} from "@opensteer/core";
import { PluginWebhookViewSchema, type PluginChange } from "@opensteer/protocol";
import {
  commandNotFoundMessage,
  coveredPluginServers,
  PluginStore,
  type OpensteerStore,
  type PluginAgentStore,
} from "@opensteer/database";
import type { AgentToolHandlers, ToolCall } from "./types.js";
import { opensteer_command, type AccessAskOf } from "@opensteer/agent-tools/tools";
import { requireRun } from "../operations.js";
import { callerLineage, type AgentCaller, type ConnectionCaller } from "../agent-caller.js";
import type { PluginCatalog } from "../../plugins/plugin-catalog.js";
import type { PluginService } from "../../plugins/plugin-service.js";
import type { PluginAuthority } from "../../plugins/plugin-authority.js";
import type { PluginOwnerApi } from "../../plugins/plugin-owner-api.js";
import {
  directPluginOperation,
  pluginInputNext,
  type PluginExecutions,
} from "../../plugins/plugin-executions.js";
import type { HostProviders } from "../../plugins/host-providers.js";
import {
  type PluginConsent,
  type PluginInput,
  type PluginOutput,
  type SandboxFiles,
} from "../../plugins/engine-protocol.js";
import { keysetPage } from "../../plugins/keyset-page.js";
import {
  deviceFeatureProvider,
  isLocalProviderId,
  localNamespace,
  localToolPath,
  localToolsVersion,
  localToolVersion,
} from "../../plugins/provider-names.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { delay } from "@opensteer/shared/delay";
import { directResult, requireDirectWork } from "./direct.js";
import type { AgentWorkService, DirectOperation } from "../../agent-work/agent-work-service.js";
import { forgetLent } from "../lent-now.js";

/** A device app's provider id, before the approval it is. */

const owner = { caller: "personal", mode: "automatic" } as const;

/** The catalog's feed could not be read; a later call may list it. */
export const catalogUnavailable: Blocked = {
  code: "catalog_unavailable",
  message: "The plugin catalog can't be reached right now.",
  next: "Installed plugins still work. A later call may list the catalog.",
};

/** What asks first is there: the call that uses it asks. */
const statusOf = (blocked: Blocked | undefined) =>
  !blocked || asksWhenCalled(blocked) ? ("active" as const) : ("unavailable" as const);
const assertCallsLength = (text: string) => {
  if (text.length > requestOperationCallsMaxLength)
    throw new OpensteerError({
      code: "bad_request",
      message: `Use at most ${requestOperationCallsMaxLength.toLocaleString("en-US")} characters per connected plugin operation.`,
    });
};
const assertPluginPaths = (paths: readonly string[]) => {
  const namespaces = new Set<string>();
  for (const path of paths) {
    const parsed = parseToolPath(path);
    if (parsed.malformed)
      throw new OpensteerError({
        code: "bad_request",
        message: "Invalid plugin tool path. Pass an exact path from discover.",
      });
    if (parsed.namespace !== null) namespaces.add(parsed.namespace);
  }
  if (namespaces.size > 1)
    throw new OpensteerError({
      code: "bad_request",
      message: "Call one plugin per operation.",
    });
};

/** Why a plugin the caller was given has no tools in a listing. */
const unlistedReasons = [pluginNotListed, pluginListedOnceAllowed];

export class PluginToolHandlers {
  readonly options: {
    access?: () => AccessAsk;
    service: PluginService;
    /** Device data apps and local servers, which list beside plugins. */
    localProviders?: Pick<HostProviders, "providers">;
    authority: PluginAuthority;
    executions: PluginExecutions;
    command?: NonNullable<AgentToolHandlers["opensteer_command"]>;
    agentWork?: () => AgentWorkService;
    store: OpensteerStore;
    settings: PluginAgentStore;
    /** Every plugin's registry inventory and versions, and removal of what the engine does not run. */
    owner: () => Pick<PluginOwnerApi, "agentInventory" | "engineVersion">;
    exportFiles: (
      caller: AgentCaller,
      directory: string,
      files: SandboxFiles,
      authorize: () => Promise<void>,
      signal?: AbortSignal,
    ) => Promise<void>;
    /** Tells the owner's clients their plugins changed. */
    changed?: (owner: UserId, change?: PluginChange) => void;
    removed?: (plugin: string) => void;
    catalog: Pick<PluginCatalog, "list">;
  };
  constructor(options: PluginToolHandlers["options"]) {
    this.options = options;
  }
  /**
   * What an agent sees of its plugins, small enough for its context with many installed: every
   * plugin the registry holds (the engine's with their accounts, pages and servers with where
   * they run) and device data tools (counted; plugin_search finds their tools) in one list a page
   * at a time, and one plugin with every kept version when it asks by id. A local server waiting
   * for its first approved launch has no tools yet; this list is where it appears, blocked with why.
   */
  async list(c: ToolCall<"opensteer_plugin_list">) {
    const caller = c.caller;
    const context = this.options.authority.admit(caller);
    const settings = await this.options.settings.settings(caller.userId);
    const grant = await this.options.authority.listingGrant(caller);
    const listsInstalled =
      !grant ||
      givenResources(grant).some(
        (resource) => resource.kind === "plugin" && resource.target.kind === "installed",
      );
    const pluginsUnavailable =
      listsInstalled &&
      c.discoveryInput !== undefined &&
      c.discoveryInput.id === undefined &&
      this.options.service.state().status === "unavailable";
    const filter = {
      ...(c.input.hasPage === undefined ? {} : { hasPage: c.input.hasPage }),
      ...(c.input.query ? { query: c.input.query } : {}),
    };
    const providersNow = async () => (await this.options.localProviders?.providers(context)) ?? [];
    const [listed, inventory] = await Promise.all([
      c.input.pluginId || c.input.hasPage === true ? [] : providersNow(),
      // Outside the caller's grant a plugin reads as not there at all.
      this.options
        .owner()
        .agentInventory(caller.userId, (id) => !grant || grantHolds(grant, id, false), filter),
    ]);
    const aliases: {
      id: string;
      alias: string;
      installation?: import("@opensteer/database").PluginInstallation;
    }[] = inventory.flatMap(({ id, provider, providers }) =>
      providers?.length
        ? providers.map((p) => ({ id, ...p }))
        : provider
          ? [{ id, alias: provider }]
          : [],
    );
    if (grant)
      for (const { pluginId, transportId } of coveredPluginServers(grant))
        aliases.push({ id: pluginId, alias: `app_server_${transportId}` });
    const limits = pluginAccountLimits(settings, grant, aliases);
    const { accountAccess } = limits;
    const toolsOf = (provider: PluginHostProvider) =>
      provider.tools.filter(
        (tool) =>
          pluginDecision(
            {
              allowed: true,
              ...limits,
              ...(grant && !grantHolds(grant, provider.id, true)
                ? { readOnlyGrant: [provider.id] }
                : {}),
            },
            provider.id,
            { name: tool.name, readOnly: tool.readOnly === true },
          ).answer !== "refuse",
      );
    // On a computer turned off for agents a plugin stays listed, with what its call would say.
    const deviceOff = new Set(
      aliases.flatMap(({ id, alias, installation }) =>
        installation?.accessPolicy?.use === false &&
        installation.accessRule !== "refuse" &&
        limits.rules?.[id]?.decision !== "refuse"
          ? [alias]
          : [],
      ),
    );
    const answer = (id: string) => pluginDecision({ allowed: true, ...limits }, id).answer;
    // Asked first is there to be used: its call asks the person, as its listing says.
    const asks = (id: string) => (answer(id) === "ask" ? pluginAsksFirst : undefined);
    const keptBy = (provider: PluginHostProvider) =>
      asks(provider.id) ?? provider.blocked ?? provider.needs;
    const access = (id: string) => {
      const setting = limits.rules?.[id];
      const configured =
        !deviceOff.has(id) && answer(id) === "refuse"
          ? "off"
          : limits.installedTools?.[id]?.kind === "readOnly" ||
              (setting?.tools.kind === "readOnly" &&
                !accountAccess?.[id]?.some((row) => row.access === "read-write"))
            ? "read-only"
            : "all";
      if (configured === "off") return configured;
      if (!grant) return configured;
      return grantHolds(grant, id, true)
        ? configured
        : grantHolds(grant, id, false)
          ? "read-only"
          : "off";
    };
    const rows = new Map(inventory.map((row) => [row.id, row]));
    const visible = inventory.filter((row) => {
      if (row.sandbox || !row.provider) return access(row.id) !== "off";
      return row.providers?.length
        ? row.providers.some((p) => access(p.alias) !== "off")
        : access(row.provider) !== "off";
    });
    /** A plugin that is only a server gives what its copies do, each by its own computer's rule. */
    const levelOf = ({ id, sandbox, providers }: (typeof inventory)[number]) => {
      const own = access(id);
      const served = (providers ?? []).map(({ alias }) => access(alias));
      if (!served.some((level) => level !== "off") || (sandbox && own !== "off")) return own;
      return served.includes("all") ? "all" : "read-only";
    };
    /** Where the caller reaches a plugin's server. Nothing it is told may say there are others. */
    const placesOf = (row: (typeof inventory)[number]) =>
      row.server?.installations.filter((i) => i.providerId && access(i.providerId) !== "off") ?? [];
    // The versions of one plugin need no provider, but its copies are told apart by theirs.
    const local = visible.some((row) => row.id === c.input.pluginId && placesOf(row).length > 1)
      ? await providersNow()
      : listed;
    const providers = new Set(
      visible.flatMap(({ provider, providers }) =>
        providers?.length ? providers.map((p) => p.alias) : provider ? [provider] : [],
      ),
    );
    const query = c.input.query?.toLocaleLowerCase();
    const entries = [
      ...visible.map(({ id }) => ({ kind: "plugin" as const, id })),
      ...local
        .filter(
          ({ id, name }) =>
            access(id) !== "off" &&
            !providers.has(id) &&
            (!query || name.toLocaleLowerCase().includes(query)),
        )
        .map(({ id }) => ({ kind: "local" as const, id })),
    ];
    const page = c.input.pluginId
      ? { items: entries.filter(({ id }) => id === c.input.pluginId), cursor: null }
      : // By id, which never changes: a device renamed between pages moves its slug, not its place.
        keysetPage(entries, (entry) => entry.id, {
          scope: `agent-plugins/id/${c.input.hasPage ?? ""}/${c.input.query ?? ""}`,
          cursor: c.input.cursor,
          max: 25,
        });
    const pagePlugins = page.items.filter(({ kind }) => kind === "plugin").map(({ id }) => id);
    const sandboxes = pagePlugins.filter((id) => rows.get(id)?.sandbox);
    const [installed, summaries] = await Promise.all([
      sandboxes.length
        ? this.options.service.installedIfReady({ plugins: sandboxes }, owner, c.signal)
        : [],
      pagePlugins.length
        ? new PluginStore(this.options.store.database).versionSummaries(
            caller.userId,
            pagePlugins,
            c.input.pluginId ? 10_000 : 10,
          )
        : [],
    ]);
    const versionsByPlugin = new Map<
      string,
      {
        items: { version: number; active: boolean }[];
        count: number;
      }
    >();
    for (const { pluginId, version, active, count } of summaries) {
      const versions = versionsByPlugin.get(pluginId);
      if (versions) versions.items.push({ version, active });
      else versionsByPlugin.set(pluginId, { items: [{ version, active }], count });
    }
    let versionCursor: string | null = null;
    const versionsOf = (id: string) => {
      const { items, count } = versionsByPlugin.get(id) ?? { items: [], count: 0 };
      if (!c.input.pluginId) return { items, count };
      const versionPage = keysetPage(items, ({ version }) => String(version).padStart(12, "0"), {
        scope: `agent-plugin-versions/${id}`,
        cursor: c.input.cursor,
        max: 200,
        descending: true,
      });
      versionCursor = versionPage.cursor;
      return { items: versionPage.items, count };
    };
    const items = pagePlugins.map((id) => {
      const row = rows.get(id)!;
      const places = placesOf(row);
      const several = places.length > 1;
      const only = several ? undefined : (places[0]?.providerId ?? row.provider);
      const provider = local.find((entry) => entry.id === only);
      const slug = row.namespace ?? provider?.slug ?? null;
      // A copy that is not called as the plugin itself says how it is, and what keeps it there.
      const installations = places.map((place) => {
        const copy = local.find((entry) => entry.id === place.providerId);
        const blocked = copy && keptBy(copy);
        return {
          ...place,
          ...(grant ? { lastError: null } : {}),
          ...(copy && copy.slug !== slug
            ? {
                slug: copy.slug,
                access: access(copy.id) as "all" | "read-only",
                ...(blocked ? { blocked } : {}),
              }
            : {}),
        };
      });
      const versions = versionsOf(id);
      const allowed = accountAccess?.[id];
      const base = {
        id,
        name: row.name,
        slug,
        version: row.version ?? null,
        hasPage: row.hasPage ?? false,
        server: row.server
          ? grant
            ? { kind: row.server.kind, multiple: row.server.multiple, installations }
            : { ...row.server, installations }
          : null,
        ...(row.update ? { update: row.update } : {}),
        versions: versions.items,
        versionCount: versions.count,
        access: levelOf(row) as "all" | "read-only",
      };
      const detail = installed.find(({ plugin }) => plugin.id === id);
      if (!detail) {
        const blocked =
          several && !row.sandbox
            ? undefined
            : (asks(row.sandbox ? id : (only ?? id)) ?? provider?.blocked ?? provider?.needs);
        if (row.sandbox)
          return { ...base, details: "load on use" as const, ...(blocked ? { blocked } : {}) };
        return {
          ...base,
          ...(blocked ? { blocked } : {}),
          requirements: {},
          links: [],
          ...(provider ? { toolCount: toolsOf(provider).length } : {}),
          status:
            several && installations.every((copy) => statusOf(copy.blocked) === "unavailable")
              ? "unavailable"
              : statusOf(blocked),
        };
      }
      const { plugin } = detail;
      const asking = limits.askAccounts?.[id];
      const levels = new Map(
        [...(allowed ?? []), ...(asking ?? [])]
          .filter((row) => row.tools?.length !== 0)
          .map((row) => [row.accountId, row.access]),
      );
      const asksFor = (account: string) =>
        levels.has(account) && asking?.some((row) => row.accountId === account);
      const links = detail.links.filter((link) => {
        if (link.scope === "app") return true;
        const requirement = plugin.requirements.accounts[link.requirement];
        if (requirement?.scope !== "user" || !link.current) return false;
        return !allowed || levels.has(link.account);
      });
      const visibleLinks = links.filter(
        ({ scope, account }) => scope === "app" || !asksFor(account),
      );
      const needsAccount = Object.values(detail.readiness).some(({ state }) => state !== "usable");
      const restricted =
        allowed &&
        Object.entries(plugin.requirements.accounts).some(
          ([name, req]) =>
            req.scope === "user" &&
            req.cardinality === "one" &&
            detail.readiness[name]?.state === "usable" &&
            !visibleLinks.some((link) => link.scope === "user" && link.requirement === name),
        );
      const blocked = !plugin.activeVersion
        ? {
            code: "unavailable",
            message: `${plugin.name} has no active version.`,
            next: "The person can choose an active version in Plugins; continue without it until then.",
          }
        : asks(id)
          ? pluginAsksFirst
          : restricted
            ? links.length > visibleLinks.length
              ? pluginAsksFirst
              : {
                  code: "access_denied" as const,
                  message: "No linked account is shared for this plugin.",
                  next: "Ask the person to change account access in Plugins.",
                }
            : needsAccount
              ? pluginTargetBlocked({
                  id: plugin.id,
                  name: plugin.name,
                  reason: `${plugin.name} needs account setup.`,
                  requirements: plugin.requirements.accounts,
                  readiness: detail.readiness,
                  canRequestAccount: access(plugin.id) === "all",
                  connection: c.caller.kind === "connection" || !!grant,
                })
              : undefined;
      return {
        ...(blocked ? { blocked } : {}),
        ...base,
        name: plugin.name,
        slug: plugin.slug,
        requirements: Object.fromEntries(
          Object.entries(detail.plugin.requirements.accounts).map(([name, r]) => [
            name,
            { scope: r.scope, provider: r.provider },
          ]),
        ),
        links: links
          .slice(0, 100)
          .map(({ requirement, scope, account, label, identity, description }) => {
            const asks = scope === "user" && asksFor(account);
            const writable =
              scope === "user" && base.access !== "read-only" && levels.get(account) !== "read";
            return {
              requirement,
              scope,
              // A selected agent can refer to an effective, writable user link
              // by its opaque ID, and one that asks first by naming it. It never gets the
              // account's Home-wide identity.
              ...(!grant || writable || asks ? { account } : {}),
              ...(scope === "user"
                ? {
                    ...(!grant ? { label, identity, description } : {}),
                    access: writable ? ("read-write" as const) : ("read" as const),
                  }
                : {}),
              ...(asks
                ? {
                    blocked:
                      limits.listedAccounts?.[id] || allowed?.length
                        ? pluginAsksFirst
                        : pluginListedOnceAllowed,
                  }
                : {}),
            };
          }),
        status: statusOf(blocked),
      };
    });
    return {
      // An agent sees one list: device data tools are addressed as tools.<slug> like plugins.
      local: page.items.flatMap(({ kind, id }) => {
        const provider = kind === "local" ? local.find((entry) => entry.id === id) : undefined;
        if (!provider) return [];
        const tools = toolsOf(provider);
        const blocked = keptBy(provider);
        return [
          {
            id: provider.id,
            name: provider.name,
            slug: provider.slug,
            access: access(provider.id) as "all" | "read-only",
            status: statusOf(blocked),
            ...(blocked ? { blocked } : {}),
            toolCount: tools.length,
            readOnlyToolCount: tools.filter(({ readOnly }) => readOnly === true).length,
          },
        ];
      }),
      plugins: items,
      cursor: c.input.pluginId ? versionCursor : page.cursor,
      ...(pluginsUnavailable ? { pluginsUnavailable: true as const } : {}),
    };
  }
  async discoveryResult<
    T extends {
      unavailableApps?:
        | readonly { app: string; name: string; reason: string; blocked?: Blocked | undefined }[]
        | undefined;
    },
  >(context: PluginCaller, found: T) {
    // Under a connection's grant, what the grant does not hold (`access_required`: a write it
    // holds for reading only, an app it does not reach) is not there: plugin_call reads it as
    // absent, and so does every listing.
    const caller = this.options.authority.caller(context.caller);
    const result =
      caller && callerLineage(caller) && "items" in found && Array.isArray(found.items)
        ? {
            ...found,
            items: (found.items as { blocked?: Blocked }[]).filter(
              ({ blocked }) => blocked?.code !== "access_required",
            ),
          }
        : found;
    const unavailable = result.unavailableApps;
    if (!unavailable?.length) return result;
    const grant = caller && (await this.options.authority.listingGrant(caller));
    const remoteIds = [...new Set(unavailable.filter((e) => !e.blocked).map((e) => e.app))];
    const installed = remoteIds.length
      ? await this.options.service.installed({ plugins: remoteIds }, owner).catch(() => [])
      : [];
    return {
      ...result,
      unavailableApps: unavailable.map((entry) => {
        if (entry.blocked) return entry;
        const unlisted = unlistedReasons.find(({ message }) => entry.reason.includes(message));
        if (unlisted) return { ...entry, reason: unlisted.message, blocked: unlisted };
        const detail = installed.find(({ plugin }) => plugin.id === entry.app);
        return {
          ...entry,
          blocked: pluginTargetBlocked({
            id: entry.app,
            name: entry.name,
            reason: entry.reason,
            canRequestAccount: !!caller && (!grant || grantHolds(grant, entry.app, true)),
            connection: caller?.kind === "connection" || !!grant,
            requirements: detail?.plugin.requirements.accounts ?? {},
            readiness: detail?.readiness ?? {},
          }),
        };
      }),
    };
  }
  /**
   * The tool each path names. Where one names nothing because its plugin is not listed yet, that
   * is said. A listing the Home finished between the two reads is read again.
   */
  async #resolve(caller: AgentCaller, paths: string[], signal?: AbortSignal) {
    const resolve = () =>
      this.options.service.resolveTools({ paths }, this.options.authority.admit(caller), signal);
    const resolved = await resolve();
    const unknown = resolved.findIndex((entry) => !entry);
    if (unknown < 0) return resolved;
    await this.#assertListed(caller, paths[unknown], signal);
    return resolve();
  }
  /** A path that names nothing, of a plugin the caller was given whose tools are not listed yet. */
  async #assertListed(caller: AgentCaller, path: string | undefined, signal?: AbortSignal) {
    const namespace = path && parseToolPath(path).namespace;
    if (!namespace) return;
    const context = this.options.authority.admit(caller);
    // A search that names a plugin says why it lists nothing of it.
    const { unavailableApps } = await this.discoveryResult(
      context,
      await this.options.service.search({ namespace, limit: 1 }, context, signal),
    );
    const unlisted = unlistedReasons.find((reason) =>
      unavailableApps?.some(({ blocked }) => blocked === reason),
    );
    if (unlisted) throw new ToolBlockedError(unlisted);
  }
  /** Which of these plugins a program's namespace names, if the caller was given it. */
  async #pluginAt(caller: ConnectionCaller, namespace: string, ids: readonly string[]) {
    if (!ids.length) return undefined;
    const rows = await this.options
      .owner()
      .agentInventory(
        caller.userId,
        (id) => ids.includes(id) && grantHolds(caller.grant, id, false),
      );
    return rows.find((row) => row.namespace && localToolPath(row.namespace) === namespace)?.id;
  }
  /** Resolve the whole batch before asking for access. Check the grant again at dispatch. */
  async #call(call: ToolCall<"plugin_call">) {
    const o = this.options;
    const access = o.access?.();
    let ready: PluginOutput<"resolveTools"> | undefined;
    const items = Array.isArray(call.input.calls) ? call.input.calls : [call.input.calls];
    const paths = items.map((i) => i.path);
    if (call.caller.kind === "connection") {
      assertCallsLength(canonicalJson({ calls: call.input.calls }));
      assertPluginPaths(paths);
    }
    if (access) {
      const grant = callerLineage(call.caller)?.grant;
      // Each call of the person's own task that names nothing says why by itself, as it is made.
      const resolved = grant
        ? await this.#resolve(call.caller, paths, call.signal)
        : await o.service.resolveTools({ paths }, o.authority.admit(call.caller), call.signal);
      // The catalog can still resolve a path the caller guessed. Do not turn that
      // private installation id into access facts. The ordinary unknown-path
      // check below answers it exactly like a path that never existed.
      const visible = resolved.map((r) =>
        r &&
        (!grant ||
          (grantHolds(grant, r.plugin, !r.readOnly) && r.blocked?.code !== "access_required"))
          ? r
          : null,
      );
      // Before requesting access, a missing or ungranted path must have the same result.
      if (grant && (visible.length !== paths.length || visible.some((item) => !item)))
        throw hiddenTarget("Plugin tool is unavailable to this caller.", "forbidden");
      const plugins = new Set(visible.flatMap((r) => (r ? [r.plugin] : [])));
      if (call.caller.kind === "connection" && plugins.size > 1)
        throw new OpensteerError({
          code: "bad_request",
          message: "Call one plugin per operation.",
        });
      ready = resolved;
      let settings: Awaited<ReturnType<PluginAgentStore["settings"]>> | undefined;
      for (const [index, entry] of visible.entries()) {
        if (!entry) continue;
        const tool = { name: entry.tool, readOnly: entry.readOnly };
        // An available app can serve a call with no user account. Do not prompt
        // for optional accounts the engine would leave out of that call.
        const input = items[index]?.input;
        if (!entry.blocked && !(input && typeof input === "object" && "accountId" in input))
          continue;
        if (!deviceFeatureProvider(entry.plugin))
          settings ??= await o.settings.settings(call.caller.userId);
        const links = settings?.find((r) => r.pluginId === entry.plugin)?.linkedAccounts;
        const target = await pluginAccessTarget(
          access,
          call.caller,
          entry.plugin,
          tool,
          input,
          links,
        );
        if (!target) {
          // An account can be allowed between resolving the tools and reading its decision.
          // Let dispatch resolve the batch again if the listing still says to ask.
          if (call.caller.kind === "connection" && asksWhenCalled(entry.blocked)) ready = undefined;
          continue;
        }
        ready = undefined;
        const wait = await access.ask(call.caller, target, {
          callKey: call.operationKey,
          reason: call.input.reason,
          tool,
          // That it asks first is no reason of a refusal: this account may be refused.
          blocked: asksWhenCalled(entry.blocked) ? undefined : entry.blocked,
          signal: call.signal,
          hold: call.hold !== false,
        });
        if (wait) {
          const receipt =
            call.caller.kind === "connection"
              ? await access.direct(call.caller, wait, "plugin_call", call)
              : wait;
          return {
            ...receipt,
            phase: "access",
            replayed: wait.replayed,
            next: "No plugin calls ran. " + receipt.next,
          };
        }
      }
      if (!ready) await call.checkLive?.();
    }
    return call.caller.kind === "connection"
      ? this.#directExecution(call.caller, call, ready)
      : o.executions.execute(call.caller, "call", call.input, call.signal);
  }

  async #directExecution(
    caller: ConnectionCaller,
    call: ToolCall<"plugin_call"> | ToolCall<"plugin_execute"> | ToolCall<"plugin_resume">,
    ready?: PluginOutput<"resolveTools">,
  ) {
    const o = this.options;
    const work = requireDirectWork(o.agentWork?.());
    const context = o.authority.admit(caller);
    const unavailable = () =>
      hiddenTarget("Plugin tool is unavailable to this caller.", "forbidden");
    const { reason } = call.input;
    const signal = call.signal;
    // What this connection's grant lets it do in an app: a tool it does not hold reads as absent.
    // The person's own setting for an app the grant holds is said, as its listing says it
    // (pluginToolReason).
    const holds = async (plugin: string, write: boolean) => grantHolds(caller.grant, plugin, write);
    let target: {
      plugin: string;
      name: string;
      version: string;
      readOnly: boolean;
      /** Of a local plugin: the tools this is about, each as it is now. */
      tools?: Record<string, string>;
    };
    let tool: "plugin_call" | "plugin_execute" | "plugin_resume";
    let input: { calls: PluginInput<"call">["calls"] } | { code: string } | { executionId: string };
    let calls: string;
    const providers = async (localOnly = false) => {
      const [installed, local] = await Promise.all([
        localOnly ? [] : o.service.list({}, context, signal),
        o.localProviders?.providers(context) ?? [],
      ]);
      return [
        ...installed.map((item) => ({ ...item, version: item.activeVersion })),
        ...local.map((item) => ({
          ...item,
          slug: item.componentOf ? item.slug : localNamespace(item.slug, item.id),
        })),
      ];
    };
    let continuationApproval: DirectOperation<unknown>["continuationApproval"];
    let continuationMode: ThreadAccessMode | null = null;
    let continuation: Awaited<ReturnType<PluginExecutions["agentExecution"]>> | undefined;
    if ("calls" in call.input) {
      tool = "plugin_call";
      input = { calls: call.input.calls };
      calls = canonicalJson(input);
      const paths = (Array.isArray(input.calls) ? input.calls : [input.calls]).map(
        ({ path }) => path,
      );
      // The shared catalog resolves each path with its own parser and escaping; a
      // tool that is there but blocked comes with its reason.
      const resolved = ready ?? (await this.#resolve(caller, paths, signal));
      // A blocked tool this call's own grant holds (its level, the person's plugin setting, read
      // against write, for the tool the engine named) says why: never that it does not exist,
      // and never a Request for what cannot run. One it does not hold, or one the grant does not
      // reach (`access_required`), reads exactly as absent, as anything outside a grant.
      for (const entry of resolved)
        if (
          entry?.blocked &&
          entry.blocked.code !== "access_required" &&
          (await holds(entry.plugin, !entry.readOnly))
        )
          throw new ToolBlockedError(entry.blocked);
      const first = resolved[0];
      if (
        !first ||
        resolved.length !== paths.length ||
        resolved.some((entry) => !entry || entry.blocked)
      )
        throw unavailable();
      if (resolved.some((entry) => entry?.plugin !== first.plugin))
        throw new OpensteerError({
          code: "bad_request",
          message: "Call one plugin per operation.",
        });
      target = { ...first, readOnly: resolved.every((entry) => entry?.readOnly) };
      if (isLocalProviderId(first.plugin))
        target.tools = Object.fromEntries(
          resolved.flatMap((entry) => (entry ? [[entry.tool, entry.version]] : [])),
        );
    } else if ("code" in call.input) {
      // A program is not refused before it runs for a blocked tool inside it: its Request, when
      // the mode asks one, is for running the program, whose calls are known only as it runs. A
      // blocked tool it calls fails with its own reason, from the same function as plugin_call's,
      // without reaching the device.
      tool = "plugin_execute";
      input = { code: call.input.code };
      calls = input.code;
      const namespace = call.input.namespace;
      if (!namespace)
        throw new OpensteerError({
          code: "bad_request",
          message: "Supply the one plugin namespace from discover.",
        });
      assertCallsLength(calls);
      const find = async () => {
        const matches = (await providers()).filter(
          (item) => localToolPath(item.slug) === namespace,
        );
        const visible = matches.filter(
          (item) =>
            !("componentOf" in item) ||
            !item.componentOf ||
            !matches.some((candidate) => candidate.id === item.componentOf),
        );
        return { matched: matches.length > 0, provider: visible.length === 1 ? visible[0] : null };
      };
      const access = o.access?.();
      // Read settings first so that an Allow between the reads is visible in the listing.
      let settings = access ? await o.settings.settings(caller.userId) : [];
      let { matched, provider } = await find();
      // The engine lists no plugin that asks first as a whole.
      const asking = () =>
        this.#pluginAt(
          caller,
          namespace,
          settings.flatMap((s) => (s.decision === "ask" && s.access === "off" ? [s.pluginId] : [])),
        );
      let asksAsWhole = matched ? undefined : await asking();
      if (!matched && !asksAsWhole && access) {
        // The person can also change Allow to Ask between the reads.
        settings = await o.settings.settings(caller.userId);
        asksAsWhole = await asking();
      }
      const pluginId = provider?.id ?? asksAsWhole;
      if (!pluginId) {
        const refused = matched ? undefined : await o.authority.refusedTool(context, namespace);
        throw refused ? new ToolBlockedError(refused.blocked) : unavailable();
      }
      if (!(await holds(pluginId, true))) throw unavailable();
      if (access) {
        const links = settings.find((s) => s.pluginId === pluginId)?.linkedAccounts;
        let subject = await pluginAccessTarget(
          access,
          caller,
          pluginId,
          undefined,
          null,
          links,
        ).catch((error: unknown) => {
          // Several accounts ask first. Which of them a program uses is known only as it runs.
          if (error instanceof OpensteerError && error.code === "bad_request") return null;
          throw error;
        });
        if (!subject && asksAsWhole) {
          // The person may have allowed an account since the first listing.
          ({ matched, provider } = await find());
          if (!matched) {
            subject = { kind: "plugin", pluginId, source: { kind: "plugin" } };
            // A grant of some accounts is no reason to ask for all of them.
            if ((await access.decision(caller, subject)).answer === "refuse")
              throw new ToolBlockedError(programAsksFirst);
          }
        }
        if (subject) {
          const answer = await access.ask(caller, subject, {
            reason,
            callKey: call.operationKey,
            signal,
            hold: call.hold !== false,
          });
          if (answer) {
            const receipt = await access.direct(caller, answer, "plugin_execute", call);
            return {
              ...receipt,
              phase: "access",
              replayed: answer.replayed,
              next: "The program did not run. " + receipt.next,
            };
          }
          if (!provider) ({ provider } = await find());
        }
      }
      if (!provider?.version || provider.id !== pluginId) throw unavailable();
      target = {
        plugin: provider.id,
        name: provider.name,
        version: provider.version,
        readOnly: false,
      };
      if (isLocalProviderId(provider.id) && "tools" in provider)
        target.tools = Object.fromEntries(
          provider.tools.map((tool) => [tool.name, localToolVersion(provider, tool)]),
        );
    } else {
      tool = "plugin_resume";
      input = { executionId: call.input.executionId };
      calls = canonicalJson(input);
      assertCallsLength(calls);
      const row = await o.executions.agentExecution(caller, input.executionId);
      const origin = directPluginOperation(row.caller);
      if (!origin) throw unavailable();
      const receipt = await o.store.database
        .selectFrom("agentOperations")
        .select(["targetGeneration", "target", "effect", "decision", "generation", "grantRevision"])
        .where("id", "=", origin)
        .where("connectionId", "=", row.originatingConnectionId)
        .where("state", "=", "completed")
        .executeTakeFirst();
      if (!receipt?.targetGeneration) throw unavailable();
      const receiptTarget = receipt.target.grant;
      if (receiptTarget.kind !== "plugin" && receiptTarget.kind !== "device-thing")
        throw unavailable();
      const originTarget = canonicalJson(receiptTarget);
      // A server's tools are called under its provider name: its transport's, else the plugin's.
      const [pinned] = receipt.target.serverId
        ? (
            await new PluginStore(o.store.database).inventoryPage(caller.userId, {
              pluginIds: receiptTarget.kind === "plugin" ? [receiptTarget.target.pluginId] : [],
              limit: 1,
            })
          ).items
        : [];
      const pinnedServerId =
        pinned?.server &&
        pinned.installations.some((i) => i.installationId === receipt.target.serverId)
          ? serverProvider(pinned, receipt.target.serverId)
          : undefined;
      const local = !!receipt.target.serverId || receiptTarget.kind === "device-thing";
      const provider = (await providers(local)).find((item) =>
        receipt.target.serverId
          ? item.id === pinnedServerId
          : canonicalJson(pluginGrantTarget(item.id)) === originTarget,
      );
      // What is read of a local plugin's run is checked against each tool it called.
      if (!provider || (!local && provider.version !== receipt.targetGeneration))
        throw unavailable();
      continuation = row;
      continuationApproval = receipt;
      continuationMode = row.admittedAccessMode;
      target = {
        plugin: provider.id,
        name: provider.name,
        version: receipt.targetGeneration,
        readOnly: receipt.effect === "read",
      };
    }
    // Another version of the plugin with the same tools is the same target.
    if (target.tools) target.version = localToolsVersion(target.tools);
    if (!(await holds(target.plugin, !target.readOnly))) throw unavailable();
    const serverId = target.plugin.startsWith("app_server_")
      ? target.plugin.slice("app_server_".length)
      : undefined;
    const matchedServer = serverId
      ? (
          await new PluginStore(o.store.database).inventoryPage(caller.userId, {
            serverProviderId: serverId,
            limit: 1,
          })
        ).items[0]
      : undefined;
    const pluginId = serverId ? matchedServer?.id : target.plugin;
    if (!pluginId) throw unavailable();
    const installation = matchedServer?.installations.find(
      (i) => serverProvider(matchedServer, i.installationId) === target.plugin,
    );
    const installationId = installation?.installationId;
    if (serverId && !installationId) throw unavailable();
    const grant = installation
      ? ({
          kind: "plugin",
          target: {
            kind: "installed",
            pluginId,
            ...(installation.deviceId ? { deviceId: installation.deviceId } : {}),
          },
        } as const)
      : pluginGrantTarget(pluginId);
    if (continuation) {
      let row = continuation;
      // Sandbox code that asked not to be held reads its pending receipt at once.
      const deadline = Date.now() + (call.hold === false ? 0 : agentOperationHoldMs);
      while ((row.state === "waiting" || row.state === "answered") && row.requestId) {
        signal?.throwIfAborted();
        const request = await o.store.requests.get(row.requestId);
        if (request?.status !== "pending") break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const live = await o.store.admitExecution({
            ownerUserId: caller.userId,
            subject: { kind: "connection", agentConnectionId: caller.connectionId },
            allowWhileHomeHeld: true,
          });
          if (
            live.agentConnection?.grantRevision !== caller.grantRevision ||
            (continuationMode && !threadAccessModeAtMost(continuationMode, live.mode))
          )
            throw unavailable();
          return {
            status: "pending",
            executionId: row.id,
            phase: "input",
            requestId: row.requestId,
            next: pluginInputNext(row.id),
          };
        }
        await delay(Math.min(remaining, 500), signal);
        row = await o.executions.agentExecution(caller, row.id);
      }
    }
    const outcome = await work.run({
      ownerUserId: caller.userId,
      agentConnectionId: caller.connectionId,
      reason,
      operationKey: call.operationKey,
      ...(call.hold === false ? { hold: call.hold } : {}),
      tool,
      input: call.input,
      target: AgentOperationTargetSchema.parse({
        grant,
        ...(installationId ? { serverId: installationId } : {}),
        name: target.name.slice(0, 255),
        device: null,
      }),
      targetGeneration: target.version,
      effect: target.readOnly ? "read" : "write",
      ...(continuationApproval ? { continuationApproval } : {}),
      calls,
      execute: async (operation) => {
        await operation.recheck();
        // It waited for the person: what is lent is read again, not kept from before the wait, and
        // an app that is no longer there reads as one that never was (rule 5), before anything runs.
        if (operation.requestId) {
          forgetLent(caller);
          if (
            !(await providers(isLocalProviderId(target.plugin))).some(
              (item) =>
                item.id === target.plugin &&
                (isLocalProviderId(target.plugin) || item.version === target.version),
            )
          ) {
            const refusal = await o.authority.refusal(context, target.plugin);
            throw refusal ? new ToolBlockedError(refusal) : unavailable();
          }
        }
        if (continuationMode && !threadAccessModeAtMost(continuationMode, operation.mode))
          throw unavailable();
        if ("executionId" in input)
          return o.executions.resumeAgentExecution(caller, input.executionId, operation.signal);
        return o.authority.scoped(
          caller,
          () =>
            o.executions.execute(
              caller,
              "calls" in input ? "call" : "execute",
              input,
              operation.signal,
            ),
          {
            operation,
            plugin: target.plugin,
            version: target.version,
            tools: target.tools,
            write: !target.readOnly,
            program: "code" in input,
          },
        );
      },
      summarize: (result) => ({ executionId: result.executionId, status: result.status }),
      replay: async (row, authority) => {
        if (
          row.grantRevision !== caller.grantRevision ||
          row.targetGeneration !== target.version ||
          !threadAccessModeAtMost(row.mode, authority.mode)
        )
          throw unavailable();
        if (continuationMode && !threadAccessModeAtMost(continuationMode, authority.mode))
          throw unavailable();
        const id = row.resultSummary?.executionId;
        if (typeof id !== "string") return undefined;
        const saved = await o.executions.agentExecution(caller, id);
        return o.executions.terminalResult(caller, saved, signal);
      },
    });
    const result = directResult(outcome);
    if (outcome.status === "pending")
      return {
        ...result,
        phase: "approval",
        next: `Waiting for the person's approval in the task. Call ${tool} again with the same arguments and the returned operationId to wait up to ${agentOperationHoldMs / 1_000} seconds. Avoid polling in a tight loop.`,
      };
    if (outcome.status === "completed" && outcome.result) {
      const { status, executionId } = outcome.result;
      const { operationId, ...execution } = result;
      return {
        ...execution,
        ...(tool === "plugin_resume" && status === "pending" ? {} : { operationId }),
        status,
        ...(status === "pending" && outcome.result.phase === "input"
          ? { next: pluginInputNext(executionId) }
          : {}),
      };
    }
    return result;
  }
  async export(c: ToolCall<"opensteer_plugin_export">) {
    const context = this.options.authority.admit(c.caller);
    const version =
      c.input.version === undefined
        ? undefined
        : await this.#engineVersion(c.caller.userId, c.input.pluginId, c.input.version);
    const files = await this.options.service.export(
      { plugin: c.input.pluginId, ...(version ? { version } : {}) },
      context,
      c.signal,
    );
    await this.options.exportFiles(
      c.caller,
      c.input.directory,
      { kind: "files", files },
      async () => {
        await c.checkLive?.();
        await this.options.authority.assert(context, "export", c.input.pluginId);
      },
      c.signal,
    );
    return {
      directory: c.input.directory,
      files: files.length,
      next: "Sandbox source exported. Separate page and server parts were excluded.",
    };
  }
  /** A Home change, as the same command through the one door (rule 2). */
  #door(c: Parameters<NonNullable<PluginToolHandlers["options"]["command"]>>[0]) {
    if (!this.options.command) throw hiddenTarget(commandNotFoundMessage, "not_found");
    return this.options.command(c);
  }
  /** The engine's version ID of a numbered version; one it does not run reads as not there. */
  async #engineVersion(userId: UserId, pluginId: string, version: number) {
    const id = await this.options.owner().engineVersion(userId, pluginId, version);
    if (!id) throw hiddenTarget("That item is unavailable.", "not_found");
    return id;
  }
  async #installedPlugin(userId: UserId, pluginId: string) {
    const settings = await this.options.settings.settings(userId);
    if (settings.some((s) => s.pluginId === pluginId && s.access === "off")) return;
    const [detail] = await this.options.service.installed({ plugins: [pluginId] }, owner);
    return detail;
  }

  async webhookStatuses(userId: UserId, pluginId: string) {
    if (!(await this.#installedPlugin(userId, pluginId))) return [];
    const hooks = await this.options.service.resourcesRead(
      { pluginId, resource: "webhooks", outputs: false },
      owner,
    );
    return PluginWebhookViewSchema.pick({ id: true, status: true }).array().parse(hooks);
  }

  /** Only the latest current person-reviewed link proves a link request. In
   * particular a usable requirement can have no linked account at all. */
  async accountLinks(userId: UserId, pluginId: string) {
    const detail = await this.#installedPlugin(userId, pluginId);
    if (!detail) return [];
    if (
      !detail.plugin.activeVersion ||
      Object.keys(detail.plugin.requirements.accounts).some(
        (name) => !detail.readiness[name]?.consent,
      )
    )
      throw new OpensteerError({
        code: "conflict",
        reason: "plugin-account-not-ready",
        message:
          "The plugin cannot show its current account permissions yet. Try again when the plugin is ready.",
      });
    return Object.entries(detail.plugin.requirements.accounts).flatMap(
      ([requirement, { scope }]) => {
        const latest = detail.links
          .filter(
            (link) => link.requirement === requirement && link.scope === scope && link.current,
          )
          .reduce((at, link) => Math.max(at, link.linkedAt ?? 0), 0);
        return [{ requirement, scope, linkedAt: latest || null }];
      },
    );
  }

  /** The task tool keeps its public receipt. Both entry points admit, dedupe
   * and settle the same proposal, and only the person chooses the account. */
  async requestAccount(c: ToolCall<"access_request">, ask: AccessAskOf<"plugin-account">) {
    if (c.caller.kind === "connection") requireRun(c.caller);
    await c.checkLive?.();
    const { pluginId, requirement, scope } = ask;
    const proposed = opensteer_command.output.parse(
      await this.#door({
        ...c,
        input: {
          command: { type: "plugins.account.link", pluginId, requirement, scope },
          reason: c.input.reason,
        },
      }),
    );
    // A link is always reviewed, even when another account is already linked.
    if (proposed.status === "done") throw new Error("Account review did not return a Request");
    const request = await this.options.store.requests.get(proposed.requestId);
    if (!request) throw hiddenTarget("This request is no longer available.", "not_found");
    return {
      pluginId,
      ...pluginAccountResult(
        request,
        proposed.status === "pending" && proposed.onPending === "return",
      ),
    };
  }

  /** Called after a person-reviewed link commits, including an OAuth completion. */
  async accountLinked(input: {
    owner: UserId;
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    consent: PluginConsent;
    settlementSessionId?: string;
  }) {
    const [detail] = await this.options.service.installed({ plugins: [input.plugin] }, owner);
    const current = detail?.readiness[input.requirement]?.consent;
    if (
      current?.digest !== input.consent.digest ||
      detail?.plugin.requirements.accounts[input.requirement]?.scope !== input.scope
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Plugin consent changed; review the account link again.",
      });
    const reviewedAt = detail.links
      .filter(
        (link) =>
          link.requirement === input.requirement && link.scope === input.scope && link.current,
      )
      .reduce((latest, link) => Math.max(latest, link.linkedAt ?? 0), 0);
    if (!reviewedAt) return;
    this.options.changed?.(input.owner);
    const account = detail.links.find(
      (link) => link.requirement === input.requirement && link.linkedAt === reviewedAt,
    );
    // Who the account is, asked once it is linked and never waited for: it only names the account.
    if (account && !account.identity)
      void this.options.service
        .identifyAccount({ plugin: input.plugin, account: account.account }, owner)
        .then(() => this.options.changed?.(input.owner))
        .catch(() => undefined);
    const pending = await this.options.store.database
      .selectFrom("requests")
      .select("id")
      .where("kind", "=", "plugin.account")
      .where("status", "=", "pending")
      .where("requestedBy", "=", input.owner)
      .execute();
    for (const row of pending) {
      const request = await this.options.store.requests.get(row.id);
      const p = request?.payload;
      if (
        !request ||
        p?.kind !== "plugin.account" ||
        p.plugin !== input.plugin ||
        p.requirement !== input.requirement ||
        p.scope !== input.scope ||
        new Date(request.createdAt).getTime() >= reviewedAt
      )
        continue;
      try {
        await this.options.store.requests.settlePluginRequest({
          requestId: row.id,
          resolvedBy: input.owner,
          decision: "fulfilled",
          ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
        });
      } catch (error) {
        // A concurrent dismissal of one Request cannot undo a committed link.
        if (!(error instanceof OpensteerError && error.code === "conflict")) throw error;
      }
    }
  }
  handlers(): Partial<AgentToolHandlers> {
    const o = this.options;
    const handlers: Partial<AgentToolHandlers> = {
      opensteer_plugin_catalog: async (c) => {
        const page = await o.catalog.list({ ...c.input, limit: c.input.limit ?? 20 });
        // An unread feed is not "no such plugin".
        if (page.catalog !== "listed" && page.items.length === 0)
          throw new ToolBlockedError(catalogUnavailable);
        // What is installed is the person's: under a selected grant only the public catalog shows.
        const installed = (await o.authority.listingGrant(c.caller))
          ? undefined
          : new Map(
              (await new PluginStore(o.store.database).fromCatalog(c.caller.userId)).map(
                ({ id, source }) => [source.id, id],
              ),
            );
        return {
          items: page.items.map(({ id, name, description, auth, runsOn }) => ({
            id,
            name: name.slice(0, 120),
            description: description.split("\n")[0]!.slice(0, 300),
            accounts: auth.map(({ label }) => label.slice(0, 80)),
            ...(runsOn
              ? {
                  runsOn: {
                    platforms: runsOn.platforms,
                    minimumOS: runsOn.minimumOS,
                    permissions: runsOn.permissions,
                  },
                }
              : {}),
            ...(installed ? { pluginId: installed.get(id) ?? null } : {}),
          })),
          cursor: page.cursor,
          ...(page.catalog === "listed"
            ? {}
            : { next: "The catalog feed was unavailable. Only built-in matches are shown." }),
        };
      },
      plugin_skills: (c) => o.service.skills(c.input, o.authority.admit(c.caller), c.signal),
      plugin_resources: async (c) => {
        const page = await o.service.resourcesRead(
          { ...c.input, outputs: c.caller.kind !== "connection" },
          o.authority.admit(c.caller),
          c.signal,
        );
        // MCP structured content is an object. The engine returns this list as an array.
        return c.input.resource === "webhooks" ? { webhooks: page } : page;
      },
      // Background work changes the Home: each change is its command, through the one door,
      // where the task's mode decides whether it runs now or the person is asked.
      opensteer_plugin_resource_update: async (c) => {
        const change = c.input.change;
        const pluginId = c.input.pluginId;
        await c.checkLive?.();
        return this.#door({
          ...c,
          ...(change.action === "workflow.start" ? { operationKey: change.key } : {}),
          input: {
            command:
              change.action === "schedule.configure"
                ? {
                    type: "plugins.schedule.configure",
                    pluginId,
                    schedule: change.schedule,
                    enabled: change.enabled,
                  }
                : change.action === "schedule.run"
                  ? {
                      type: "plugins.schedule.run",
                      pluginId,
                      schedule: change.schedule,
                      scheduleId: change.scheduleId,
                    }
                  : change.action === "workflow.start"
                    ? {
                        type: "plugins.workflow.start",
                        pluginId,
                        workflow: change.workflow,
                        input: change.input,
                      }
                    : change.action === "workflow.stop"
                      ? { type: "plugins.workflow.stop", pluginId, runId: change.runId }
                      : { type: "plugins.webhook.remove", pluginId, webhookId: change.webhookId },
          },
        });
      },
      plugin_search: async (c) => {
        const context = o.authority.admit(c.caller);
        return this.discoveryResult(context, await o.service.search(c.input, context, c.signal));
      },
      plugin_describe: async (c) => {
        const context = o.authority.admit(c.caller);
        return this.discoveryResult(context, await o.service.describe(c.input, context, c.signal));
      },
      plugin_call: (c) => this.#call(c),
      plugin_execute: (c) =>
        c.caller.kind === "connection"
          ? this.#directExecution(c.caller, c)
          : o.executions.execute(c.caller, "execute", c.input, c.signal),
      plugin_resume: (c) =>
        c.caller.kind === "connection"
          ? this.#directExecution(c.caller, c)
          : o.executions.resume(c.caller, c.input.executionId, c.signal),
      opensteer_plugin_list: (c) => this.list(c),
      opensteer_plugin_install: async (c) => {
        await c.checkLive?.();
        return this.#door({
          ...c,
          input: { command: { type: "plugins.install", ...c.input } },
        });
      },
      opensteer_plugin_export: (c) => this.export(c),
    };
    const scope = <K extends keyof AgentToolHandlers>(name: K) => {
      const handler = handlers[name] as ((c: ToolCall<K>) => Promise<unknown>) | undefined;
      if (handler)
        handlers[name] = ((c: ToolCall<K>) =>
          o.authority.scoped(c.caller, () => handler(c))) as AgentToolHandlers[K];
    };
    for (const name of Object.keys(handlers) as (keyof AgentToolHandlers)[]) scope(name);
    return handlers;
  }
}
