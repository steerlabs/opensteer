import type { HostTry } from "../../plugins/host/host-try.js";
import { hostSkills } from "../../plugins/host/host-skills.js";
import { hostBackgroundResources } from "../../plugins/host/host-resources.js";
import { hostVersion, type HostTools } from "../../plugins/host/host-tools.js";
import { PluginAccounts } from "../../plugins/host/host-accounts.js";
import { grantHolds, pluginGrantTarget } from "../../plugins/plugin-authority.js";
import { parseToolPath } from "@opensteer/plugin-engine-mcp";
import { pluginTargetBlocked } from "../../plugins/target-blocked.js";
import { requestResult } from "../request-result.js";
import { requestPendingGuidance } from "@opensteer/shared/requestGuidance";
import type { PluginCaller } from "../../plugins/engine-protocol.js";
import {
  agentOperationHoldMs,
  OpensteerError,
  type ThreadAccessMode,
  requestOperationCallsMaxLength,
  threadAccessModeAtMost,
  ToolBlockedError,
  type Blocked,
  type UserId,
} from "@opensteer/core";
import type { PluginChange } from "@opensteer/protocol";
import {
  commandNotFoundMessage,
  PluginStore,
  type OpensteerStore,
  type PluginAgentStore,
} from "@opensteer/database";
import type { AgentToolHandlers, ToolCall } from "./types.js";
import type { AccessAskOf } from "@opensteer/agent-tools/tools";
import { requireRun } from "../operations.js";
import {
  callerLineage,
  callerThread,
  type AgentCaller,
  type ConnectionCaller,
} from "../agent-caller.js";
import type { DefaultPlugin } from "../../plugins/default-plugins.js";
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
  type SandboxFiles,
} from "../../plugins/engine-protocol.js";
import { keysetPage } from "../../plugins/keyset-page.js";
import { localNamespace, localToolPath } from "../../plugins/provider-names.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { delay } from "@opensteer/shared/delay";
import { directResult, requireDirectWork } from "./direct.js";
import type { AgentWorkService } from "../../agent-work/agent-work-service.js";
import { forgetLent } from "../lent-now.js";

const owner = { caller: "personal", mode: "automatic" } as const;

/** The catalog's feed could not be read; a later call may list it. */
export const catalogUnavailable: Blocked = {
  code: "catalog_unavailable",
  message: "The plugin catalog can't be reached right now.",
  next: "Retry opensteer_plugin_catalog in a few minutes. Installed plugins still work (opensteer_plugin_list).",
};

export class PluginToolHandlers {
  readonly options: {
    service: PluginService;
    host?: HostTools;
    tryPlugin?: HostTry;
    /** Device data apps and local servers, which list beside plugins. */
    localProviders?: Pick<HostProviders, "providers">;
    authority: PluginAuthority;
    executions: PluginExecutions;
    command?: NonNullable<AgentToolHandlers["opensteer_command"]>;
    agentWork?: () => AgentWorkService;
    store: OpensteerStore;
    settings: PluginAgentStore;
    /** Every plugin's registry inventory and versions, and removal of what the engine does not run. */
    owner: () => Pick<PluginOwnerApi, "agentInventory" | "engineVersion" | "hostSource">;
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
    /** The defaults this Home ships that the person does not have, which the catalog lists first. */
    defaultCatalog?: (owner: UserId, search?: string) => Promise<readonly DefaultPlugin[]>;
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
    const host = this.options.host;
    const caller = c.caller;
    const context = this.options.authority.admit(caller);
    const settings = await this.options.settings.settings(caller.userId);
    const grant = callerLineage(caller)?.grant;
    const listsInstalled =
      !grant ||
      grant.scope === "everything" ||
      grant.resources.some(
        (resource) => resource.kind === "plugin" && resource.target.kind === "installed",
      );
    const pluginsUnavailable =
      listsInstalled &&
      c.discoveryInput !== undefined &&
      c.discoveryInput.id === undefined &&
      this.options.service.state().status === "unavailable";
    const access = (id: string) => {
      const configured = settings.find((s) => s.pluginId === id)?.access ?? "all";
      if (caller.kind !== "connection" || configured === "off") return configured;
      return grantHolds(caller.grant, id, true)
        ? configured
        : grantHolds(caller.grant, id, false)
          ? "read-only"
          : "off";
    };
    const filter = {
      ...(c.input.hasPage === undefined ? {} : { hasPage: c.input.hasPage }),
      ...(c.input.query ? { query: c.input.query } : {}),
    };
    const [local, inventory] = await Promise.all([
      c.input.pluginId || c.input.hasPage === true
        ? []
        : (this.options.localProviders?.providers(context) ?? []),
      // Outside the caller's grant a plugin reads as not there at all.
      this.options
        .owner()
        .agentInventory(caller.userId, (id) => !grant || grantHolds(grant, id, false), filter),
    ]);
    const hosted = (await host?.plugins(caller.userId)) ?? [];
    const hostIds = new Set(hosted.map((app) => app.id));
    const rows = new Map(inventory.map((row) => [row.id, row]));
    const visible = inventory.filter(
      (row) =>
        (caller.kind !== "connection" && !row.sandbox && !hostIds.has(row.id)) ||
        (access(row.id) !== "off" &&
          (row.sandbox || !row.provider || access(row.provider) !== "off")),
    );
    const providers = new Set(visible.flatMap(({ provider }) => (provider ? [provider] : [])));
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
    const hostPage = hosted.filter((app) => pagePlugins.includes(app.id));
    const sandboxes = pagePlugins.filter((id) => rows.get(id)?.sandbox && !hostIds.has(id));
    const hostAccounts = hostPage
      .filter((app) => rows.get(app.id)?.sandbox || app.slots.length)
      .map((app) => app.id);
    const [engineDetails, hostDetails, summaries] = await Promise.all([
      sandboxes.length
        ? this.options.service.installedIfReady({ plugins: sandboxes }, owner, c.signal)
        : [],
      PluginAccounts.ready(this.options.service, hostAccounts, c.signal),
      pagePlugins.length
        ? new PluginStore(this.options.store.database).versionSummaries(
            caller.userId,
            pagePlugins,
            c.input.pluginId ? 10_000 : 10,
          )
        : [],
    ]);
    const installed = [...engineDetails, ...hostDetails];
    const catalog = hostPage.length
      ? await host?.catalog(caller.userId, context, hostPage, undefined, c.signal)
      : undefined;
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
    const registryView = (id: string) => {
      const row = rows.get(id);
      return {
        version: row?.version ?? null,
        hasPage: row?.hasPage ?? false,
        server: row?.server ?? null,
      };
    };
    const items = pagePlugins.map((id) => {
      const row = rows.get(id)!;
      const provider = row.provider ? local.find((entry) => entry.id === row.provider) : undefined;
      const versions = versionsOf(id);
      const base = {
        id,
        name: row.name,
        slug: row.namespace ?? provider?.slug ?? null,
        ...registryView(id),
        versions: versions.items,
        versionCount: versions.count,
        access: access(id) as "all" | "read-only",
      };
      const detail = installed.find(({ plugin }) => plugin.id === id);
      if (hostIds.has(id)) {
        const tools = catalog?.tools.filter((t) => t.app.id === id) ?? [];
        const blocked = catalog?.unavailableApps.find((item) => item.app === id)?.blocked;
        return {
          ...base,
          toolCount: tools.length,
          readOnlyToolCount: tools.filter((t) => t.readOnly).length,
          requirements: Object.fromEntries(
            Object.entries(detail?.plugin.requirements.accounts ?? {}).map(([key, r]) => [
              key,
              { scope: r.scope, provider: r.provider },
            ]),
          ),
          links:
            detail?.links
              .slice(0, 100)
              .map(({ requirement, scope, account }) => ({ requirement, scope, account })) ?? [],
          ...(blocked ? { blocked } : {}),
          status: blocked ? "unavailable" : "active",
        };
      }
      if (!detail) {
        if (row.sandbox) return { ...base, details: "load on use" as const };
        const blocked = provider?.blocked;
        return {
          ...base,
          ...(blocked ? { blocked } : {}),
          requirements: {},
          links: [],
          ...(provider ? { toolCount: provider.tools.length } : {}),
          status: blocked ? ("unavailable" as const) : ("active" as const),
        };
      }
      const { plugin } = detail;
      const needsAccount = Object.values(detail.readiness).some(({ state }) => state !== "usable");
      const blocked = !plugin.activeVersion
        ? {
            code: "unavailable",
            message: `${plugin.name} has no active version.`,
            next: "The person can choose an active version in Plugins; continue without it until then.",
          }
        : needsAccount
          ? pluginTargetBlocked({
              id: plugin.id,
              name: plugin.name,
              reason: `${plugin.name} needs account setup.`,
              requirements: plugin.requirements.accounts,
              readiness: detail.readiness,
              canRequestAccount: c.caller.kind === "run" || c.caller.kind === "program",
              connection: c.caller.kind === "connection",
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
        links: detail.links
          .slice(0, 100)
          .map(({ requirement, scope, account }) => ({ requirement, scope, account })),
        status: blocked ? ("unavailable" as const) : ("active" as const),
      };
    });
    return {
      // An agent sees one list: device data tools are addressed as tools.<slug> like plugins.
      local: page.items.flatMap(({ kind, id }) => {
        const provider = kind === "local" ? local.find((entry) => entry.id === id) : undefined;
        if (!provider) return [];
        return [
          {
            id: provider.id,
            name: provider.name,
            slug: provider.slug,
            access: access(provider.id) as "all" | "read-only",
            status: provider.blocked ? ("unavailable" as const) : ("active" as const),
            ...(provider.blocked ? { blocked: provider.blocked } : {}),
            toolCount: provider.tools.length,
            readOnlyToolCount: provider.tools.filter(({ readOnly }) => readOnly === true).length,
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
    const remoteIds = [...new Set(unavailable.filter((e) => !e.blocked).map((e) => e.app))];
    // Temporary bridge (see PluginAccounts): the engine also holds the host plugins' accounts,
    // so this one read serves both formats.
    const installed = remoteIds.length
      ? await this.options.service.installed({ plugins: remoteIds }, owner).catch(() => [])
      : [];
    return {
      ...result,
      unavailableApps: unavailable.map((entry) => {
        if (entry.blocked) return entry;
        const detail = installed.find(({ plugin }) => plugin.id === entry.app);
        return {
          ...entry,
          blocked: pluginTargetBlocked({
            id: entry.app,
            name: entry.name,
            reason: entry.reason,
            canRequestAccount:
              this.options.authority.caller(context.caller)?.kind === "run" ||
              this.options.authority.caller(context.caller)?.kind === "program",
            connection: this.options.authority.caller(context.caller)?.kind === "connection",
            requirements: detail?.plugin.requirements.accounts ?? {},
            readiness: detail?.readiness ?? {},
          }),
        };
      }),
    };
  }
  async #directExecution(
    caller: ConnectionCaller,
    call: ToolCall<"plugin_call"> | ToolCall<"plugin_execute"> | ToolCall<"plugin_resume">,
  ) {
    const o = this.options;
    const work = requireDirectWork(o.agentWork?.());
    const context = o.authority.admit(caller);
    const unavailable = () =>
      new OpensteerError({
        code: "forbidden",
        message: "Plugin tool is unavailable to this caller.",
      });
    const { reason } = call.input;
    const signal = call.signal;
    // What this connection's grant lets it do in an app: a tool it does not hold reads as absent.
    // The person's own setting for an app the grant holds is said, as its listing says it
    // (pluginToolReason).
    const holds = async (plugin: string, write: boolean) => grantHolds(caller.grant, plugin, write);
    let target: { plugin: string; name: string; version: string; readOnly: boolean };
    let tool: "plugin_call" | "plugin_execute" | "plugin_resume";
    let input: { calls: PluginInput<"call">["calls"] } | { code: string } | { executionId: string };
    let calls: string;
    const host = o.host;
    let hostOnly = false;
    const providers = async () => {
      const apps = host
        ? (await host.visible(context, await host.plugins(caller.userId))).apps
        : [];
      if (hostOnly)
        return apps.map((app) => ({
          id: app.id,
          slug: app.namespace,
          name: app.name,
          version: hostVersion(app),
        }));
      const [installed, local] = await Promise.all([
        o.service.list({}, context, signal),
        o.localProviders?.providers(context) ?? [],
      ]);
      return [
        ...installed
          .filter((item) => !apps.some((app) => app.id === item.id))
          .map((item) => ({ ...item, version: item.activeVersion })),
        ...local.map((item) => ({
          ...item,
          slug: item.componentOf ? item.slug : localNamespace(item.slug, item.id),
        })),
      ];
    };
    let continuationWrites = false;
    let continuationMode: ThreadAccessMode | null = null;
    let continuation: Awaited<ReturnType<PluginExecutions["agentExecution"]>> | undefined;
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
    if ("calls" in call.input) {
      tool = "plugin_call";
      input = { calls: call.input.calls };
      calls = canonicalJson(input);
      assertCallsLength(calls);
      const paths = (Array.isArray(input.calls) ? input.calls : [input.calls]).map(
        ({ path }) => path,
      );
      hostOnly = (await host?.routes(caller.userId, { paths })) ?? false;
      assertPluginPaths(paths);
      const resolved =
        hostOnly && host
          ? await host.resolveTools(caller.userId, context, paths, signal)
          : await o.service.resolveTools({ paths }, context, signal);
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
      ) {
        throw unavailable();
      }
      if (
        resolved.some((entry) => entry?.plugin !== first.plugin || entry.version !== first.version)
      )
        throw new OpensteerError({
          code: "bad_request",
          message: "Call one plugin per operation.",
        });
      target = { ...first, readOnly: resolved.every((entry) => entry?.readOnly) };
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
      hostOnly = (await host?.routes(caller.userId, input)) ?? false;
      const matches = (await providers()).filter((item) => localToolPath(item.slug) === namespace);
      const visible = matches.filter(
        (item) =>
          !("componentOf" in item) ||
          !item.componentOf ||
          !matches.some((candidate) => candidate.id === item.componentOf),
      );
      const provider = visible[0];
      if (visible.length !== 1 || !provider?.version) throw unavailable();
      target = {
        plugin: provider.id,
        name: provider.name,
        version: provider.version,
        readOnly: false,
      };
    } else {
      tool = "plugin_resume";
      input = { executionId: call.input.executionId };
      calls = canonicalJson(input);
      assertCallsLength(calls);
      const row = await o.executions.agentExecution(caller, input.executionId);
      hostOnly = row.runner === "host";
      const origin = directPluginOperation(row.caller);
      if (!origin) throw unavailable();
      const receipt = await o.store.database
        .selectFrom("agentOperations")
        .select(["targetGeneration", "target", "effect"])
        .where("id", "=", origin)
        .where("connectionId", "=", row.originatingConnectionId)
        .where("state", "=", "completed")
        .executeTakeFirst();
      if (!receipt?.targetGeneration) throw unavailable();
      const receiptTarget = receipt.target.grant;
      if (receiptTarget.kind !== "plugin") throw unavailable();
      const originTarget = canonicalJson(receiptTarget.target);
      // A server's tools are called under its provider name: its transport's, else the plugin's.
      const [pinned] = receipt.target.serverId
        ? (
            await new PluginStore(o.store.database).inventoryPage(caller.userId, {
              pluginIds: [receipt.target.serverId],
              limit: 1,
            })
          ).items
        : [];
      const pinnedServerId =
        pinned?.server && pinned.placement ? (pinned.transportId ?? pinned.id) : undefined;
      const provider = (await providers()).find((item) =>
        receipt.target.serverId
          ? item.id === `app_server_${pinnedServerId}`
          : canonicalJson(pluginGrantTarget(item.id)) === originTarget,
      );
      if (provider?.version !== receipt.targetGeneration) throw unavailable();
      continuation = row;
      continuationWrites = receipt.effect === "write";
      continuationMode = row.admittedAccessMode;
      target = {
        plugin: provider.id,
        name: provider.name,
        version: provider.version,
        readOnly: true,
      };
    }
    if (!(await holds(target.plugin, !target.readOnly || continuationWrites))) throw unavailable();
    const serverId = target.plugin.startsWith("app_server_")
      ? target.plugin.slice("app_server_".length)
      : undefined;
    const pluginId = serverId
      ? (
          await new PluginStore(o.store.database).inventoryPage(caller.userId, {
            serverProviderId: serverId,
            limit: 1,
          })
        ).items[0]?.id
      : target.plugin;
    if (!pluginId) throw unavailable();
    const grant = { kind: "plugin", target: pluginGrantTarget(pluginId) } as const;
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
      target: {
        grant,
        ...(serverId ? { serverId: pluginId } : {}),
        name: target.name.slice(0, 255),
        device: null,
      },
      targetGeneration: target.version,
      effect: target.readOnly ? "read" : "write",
      calls,
      execute: async (operation) => {
        await operation.recheck();
        // It waited for the person: what is lent is read again, not kept from before the wait, and
        // an app that is no longer there reads as one that never was (rule 5), before anything runs.
        if (operation.requestId) {
          forgetLent(caller);
          if (
            !(await providers()).some(
              (item) => item.id === target.plugin && item.version === target.version,
            )
          )
            throw unavailable();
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
        next: `Waiting for the person's approval in Needs you. Call ${tool} again with the same arguments and the returned operationId to wait up to ${agentOperationHoldMs / 1_000} seconds. Avoid polling in a tight loop.`,
      };
    if (outcome.status === "completed" && outcome.result) {
      const { status, executionId } = outcome.result;
      const { operationId, ...execution } = result;
      return {
        ...execution,
        ...(tool === "plugin_resume" && status === "pending" ? {} : { operationId }),
        status,
        ...(status === "pending" ? { next: pluginInputNext(executionId) } : {}),
      };
    }
    return result;
  }
  async export(c: ToolCall<"opensteer_plugin_export">) {
    const context = this.options.authority.admit(c.caller);
    const authorize = () => this.options.authority.assert(context, "export", c.input.pluginId);
    // A plugin whose code runs on the plugin host exports the source its version was built from;
    // the engine holds only that plugin's accounts. The engine authorizes its own exports.
    await authorize();
    const hosted = await this.options
      .owner()
      .hostSource(c.caller.userId, c.input.pluginId, c.input.version);
    const files =
      hosted ??
      (await this.options.service.export(
        {
          plugin: c.input.pluginId,
          ...(c.input.version === undefined
            ? {}
            : {
                version: await this.#engineVersion(
                  c.caller.userId,
                  c.input.pluginId,
                  c.input.version,
                ),
              }),
        },
        context,
        c.signal,
      ));
    await this.options.exportFiles(
      c.caller,
      c.input.directory,
      { kind: "files", files },
      async () => {
        await c.checkLive?.();
        await authorize();
      },
      c.signal,
    );
    return {
      directory: c.input.directory,
      files: files.length,
      next: `Edit the draft, then publish it with opensteer_plugin_publish and pluginId ${c.input.pluginId}.`,
    };
  }
  /** The engine's version ID of a numbered version; one it does not run reads as not there. */
  /** A Home change, as the same command through the one door (rule 2). */
  #door(c: Parameters<NonNullable<PluginToolHandlers["options"]["command"]>>[0]) {
    if (!this.options.command)
      throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
    return this.options.command(c);
  }
  async #engineVersion(userId: UserId, pluginId: string, version: number) {
    const id = await this.options.owner().engineVersion(userId, pluginId, version);
    if (!id) throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    return id;
  }
  /** An account for a plugin requirement, asked through `access_request`. */
  requestAccount(c: ToolCall<"access_request">, ask: AccessAskOf<"plugin-account">) {
    return this.options.authority.scoped(c.caller, () => this.#accountRequest(c, ask));
  }
  async #accountRequest(c: ToolCall<"access_request">, ask: AccessAskOf<"plugin-account">) {
    const caller = c.caller.kind === "connection" ? requireRun(c.caller) : c.caller;
    const context = this.options.authority.admit(caller);
    await this.options.authority.assert(context, "account-request", ask.pluginId);
    const target = {
      plugin: ask.pluginId,
      requirement: ask.requirement,
      scope: ask.scope,
    };
    // Temporary bridge (see PluginAccounts): the engine also holds the host plugins' accounts,
    // so this one read serves both formats.
    const [detail] = await this.options.service.installed(
      { plugins: [target.plugin] },
      owner,
      c.signal,
    );
    const consent = detail?.readiness[target.requirement]?.consent;
    if (
      !detail ||
      !consent ||
      detail.plugin.requirements.accounts[target.requirement]?.scope !== target.scope
    )
      throw new OpensteerError({
        code: "conflict",
        message: "The plugin account requirement is unavailable.",
      });
    const version = detail.plugin.activeVersion;
    const author =
      (version
        ? (
            await this.options.settings.versionAuthors(caller.userId, [
              { pluginId: target.plugin, version },
            ])
          ).get(`${target.plugin}\u0000${version}`)
        : undefined) ?? "agent";
    await this.options.authority.assert(context, "account-request", target.plugin);
    const origin =
      caller.kind === "run"
        ? ({ originatingRunId: caller.claims.runId } as const)
        : caller.program.kind === "trigger"
          ? ({ originatingOccurrenceId: caller.program.occurrenceId } as const)
          : ({ originatingWatchActivationId: caller.program.activationId } as const);
    const created = await this.options.store.requests.create({
      callId: `plugin-account:${c.operationKey}`,
      kind: "plugin.account",
      mode: "durable",
      ...origin,
      originatingThreadId: callerThread(caller).id,
      requestedBy: caller.userId,
      requiredActor: "owner",
      payload: { kind: "plugin.account", ...target, consent },
      presentation: {
        kind: "external",
        title: `Connect ${detail.plugin.name}`.slice(0, 240),
        detail: `${c.input.reason}\nLinking trusts this plugin's code. Setup runs with the account before tool approval.`,
        subject: { kind: "plugin.account", id: target.plugin },
        plugin: {
          plugin: { id: target.plugin, name: detail.plugin.name.slice(0, 240), author },
          decision: {
            kind: "account",
            requirement: target.requirement,
            scope: target.scope,
            consent,
          },
        },
      },
    });
    return requestResult(
      created.request,
      created.request.status === "pending"
        ? requestPendingGuidance
        : created.request.status === "fulfilled"
          ? "The request was fulfilled. Use plugin_search to check the plugin's current tools."
          : "The request is closed. Continue without this account.",
      created.replayed,
    );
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
    // Temporary bridge (see PluginAccounts): the engine also holds the host plugins' accounts,
    // so this one read serves both formats.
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
    if (
      !detail.links.some(
        (link) =>
          link.requirement === input.requirement && link.scope === input.scope && link.current,
      )
    )
      return;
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
        p?.kind !== "plugin.account" ||
        p.plugin !== input.plugin ||
        p.requirement !== input.requirement ||
        p.scope !== input.scope ||
        p.consent.digest !== input.consent.digest
      )
        continue;
      await this.options.store.requests.settlePluginRequest({
        requestId: row.id,
        resolvedBy: input.owner,
        decision: "fulfilled",
        ...(input.settlementSessionId ? { settlementSessionId: input.settlementSessionId } : {}),
      });
    }
    this.options.host?.changed(input.owner, input.plugin);
    this.options.changed?.(input.owner);
  }
  handlers(): Partial<AgentToolHandlers> {
    const o = this.options;
    const host = o.host;
    const handlers: Partial<AgentToolHandlers> = {
      opensteer_plugin_catalog: async (c) => {
        const page = await o.service.catalogList(
          { ...c.input, limit: c.input.limit ?? 20 },
          o.authority.admit(c.caller),
          c.signal,
        );
        // A default the person removed is listed first, from the Home itself.
        const shipped = c.input.cursor
          ? []
          : ((await o.defaultCatalog?.(c.caller.userId, c.input.search)) ?? []);
        // The engine lists an unread feed as empty, which is not "no such plugin".
        if (page.feed.status !== "listed" && shipped.length === 0)
          throw new ToolBlockedError(catalogUnavailable);
        return {
          items: [
            ...shipped.map(({ catalogId, name, description }) => ({
              id: catalogId,
              name,
              description,
              accounts: [],
            })),
            ...page.items.map((entry) => ({
              id: entry.id,
              name: entry.name.slice(0, 120),
              description: entry.description.split("\n")[0]!.slice(0, 300),
              accounts: entry.auth
                .slice(0, 8)
                .map((method) =>
                  String(method.label ?? method.method ?? method.kind ?? "Account").slice(0, 80),
                ),
            })),
          ],
          cursor: page.cursor,
        };
      },
      plugin_skills: (c) =>
        host
          ? hostSkills(host, c.caller.userId, o.authority.admit(c.caller), c.input, c.signal)
          : o.service.skills(c.input, o.authority.admit(c.caller), c.signal),
      plugin_resources: async (c) => {
        const input = { ...c.input, outputs: c.caller.kind !== "connection" };
        const context = o.authority.admit(c.caller);
        return (
          (host && (await hostBackgroundResources(host, c.caller.userId, context, input))) ??
          o.service.resourcesRead(input, context, c.signal)
        );
      },
      // Background work changes the Home: each change is its command, through the one door,
      // where the task's mode decides whether it runs now or the person is asked.
      opensteer_plugin_resource_update: async (c) => {
        const change = c.input.change;
        const pluginId = c.input.pluginId;
        await c.checkLive?.();
        const result =
          host &&
          (await hostBackgroundResources(
            host,
            c.caller.userId,
            o.authority.admit(c.caller),
            c.input,
          ));
        if (result) return result;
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
        return this.discoveryResult(
          context,
          host
            ? await host.search(c.caller.userId, context, c.input, c.signal)
            : await o.service.search(c.input, context, c.signal),
        );
      },
      plugin_describe: async (c) => {
        const context = o.authority.admit(c.caller);
        return this.discoveryResult(
          context,
          host
            ? await host.describe(c.caller.userId, context, c.input, c.signal)
            : await o.service.describe(c.input, context, c.signal),
        );
      },
      plugin_call: (c) =>
        c.caller.kind === "connection"
          ? this.#directExecution(c.caller, c)
          : o.executions.execute(c.caller, "call", c.input, c.signal),
      plugin_execute: (c) =>
        c.caller.kind === "connection"
          ? this.#directExecution(c.caller, c)
          : o.executions.execute(c.caller, "execute", c.input, c.signal),
      plugin_resume: (c) =>
        c.caller.kind === "connection"
          ? this.#directExecution(c.caller, c)
          : o.executions.resume(c.caller, c.input.executionId, c.signal),
      opensteer_plugin_list: (c) => this.list(c),
      opensteer_plugin_try: async (c) => {
        if (!o.tryPlugin)
          throw new OpensteerError({
            code: "conflict",
            message: "This Home cannot try plugin drafts.",
          });
        return o.tryPlugin.run(c, o.authority);
      },
      opensteer_plugin_install: async (c) => {
        await c.checkLive?.();
        return this.#door({
          ...c,
          input: { command: { type: "plugins.install", source: c.input.source } },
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
