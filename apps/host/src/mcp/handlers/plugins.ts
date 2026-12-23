import { serverProvider } from "../../plugins/server-provider.js";
import type { AccessAsk } from "../../access/access-ask.js";
import { pluginAccessTarget } from "../../plugins/plugin-permission.js";
import {
  grantHolds,
  pluginGrantTarget,
  pluginAccountLimits,
} from "../../plugins/plugin-authority.js";
import { parseToolPath } from "@opensteer/plugin-engine-mcp";
import { pluginDecision, pluginAskMessage } from "../../plugins/plugin-permission.js";
import { pluginTargetBlocked } from "../../plugins/target-blocked.js";
import { pluginAccountResult } from "../request-result.js";
import type { PluginCaller } from "../../plugins/engine-protocol.js";
import {
  hiddenTarget,
  agentOperationHoldMs,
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
  type PluginOutput,
  type SandboxFiles,
} from "../../plugins/engine-protocol.js";
import { keysetPage } from "../../plugins/keyset-page.js";
import { isLocalProviderId, localNamespace, localToolPath } from "../../plugins/provider-names.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { delay } from "@opensteer/shared/delay";
import { directResult, requireDirectWork } from "./direct.js";
import type { AgentWorkService } from "../../agent-work/agent-work-service.js";
import { forgetLent } from "../lent-now.js";
import { IntegrationConnectionIdSchema } from "@opensteer/integration-core";
import type { DeviceNeedAnswer, DeviceNeedAsk } from "../../devices/device-need-ask.js";
import type { DeviceService } from "../../devices/device-service.js";
import { permissionRequiredCode } from "../../devices/target-blocked.js";

/** A device app's provider id, before the approval it is. */
const deviceApp = "app_device_";

const owner = { caller: "personal", mode: "automatic" } as const;

/** The catalog's feed could not be read; a later call may list it. */
export const catalogUnavailable: Blocked = {
  code: "catalog_unavailable",
  message: "The plugin catalog can't be reached right now.",
  next: "Installed plugins still work. A later call may list the catalog.",
};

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

export class PluginToolHandlers {
  readonly options: {
    access?: () => AccessAsk;
    service: PluginService;
    /** Device data apps and local servers, which list beside plugins. */
    localProviders?: Pick<HostProviders, "providers">;
    /** Asks the person for a permission a device app's operation lacks, in the task that calls it. */
    needAsk?: Pick<DeviceNeedAsk, "ask" | "refused">;
    devices?: Pick<DeviceService, "appPermissionOff">;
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
    const caller = c.caller;
    const context = this.options.authority.admit(caller);
    const settings = await this.options.settings.settings(caller.userId);
    const grant = await this.options.authority.listingGrant(caller);
    const listsInstalled =
      !grant ||
      grant.resources.some(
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
    const [local, inventory] = await Promise.all([
      c.input.pluginId || c.input.hasPage === true
        ? []
        : (this.options.localProviders?.providers(context) ?? []),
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
    const toolsOf = (provider: import("../../plugins/engine-protocol.js").PluginHostProvider) =>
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
          ).answer === "allow",
      );
    const access = (id: string) => {
      const setting = limits.rules?.[id];
      const permission = { allowed: true, ...limits };
      const configured =
        pluginDecision(permission, id).answer !== "allow"
          ? "off"
          : setting?.tools.kind === "readOnly" &&
              !accountAccess?.[id]?.some((row) => row.access === "read-write")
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
      if (!grant && caller.kind !== "connection") return true;
      return row.providers?.length
        ? row.providers.some((p) => access(p.alias) !== "off")
        : access(row.provider) !== "off";
    });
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
    const registryView = (id: string) => {
      const row = rows.get(id);
      const installations =
        row?.server?.installations.filter((i) => i.providerId && access(i.providerId) !== "off") ??
        [];
      return {
        version: row?.version ?? null,
        hasPage: row?.hasPage ?? false,
        server: row?.server
          ? grant
            ? {
                state:
                  installations[0]?.state ??
                  (row.server.installations.length ? "stopped" : row.server.state),
                computerId: null,
                multiple: row.server.multiple,
                installations: installations.map((i) => ({ ...i, lastError: null })),
              }
            : { ...row.server, installations }
          : null,
      };
    };
    const items = pagePlugins.map((id) => {
      const row = rows.get(id)!;
      const provider = row.providers?.length
        ? local.find((entry) =>
            row.providers.some((p) => p.alias === entry.id && access(entry.id) !== "off"),
          )
        : row.provider
          ? local.find((entry) => entry.id === row.provider)
          : undefined;
      const versions = versionsOf(id);
      const allowed = accountAccess?.[id];
      const detailRequested =
        c.input.pluginId === id ||
        (!!row.namespace && c.discoveryInput?.id === localToolPath(row.namespace));
      const base = {
        id,
        // Only a Home-wide, single-plugin read can return the complete replacement list.
        // A selected grant sees effective permissions on visible links only.
        ...(detailRequested && !grant && access(id) !== "off"
          ? { accountAccess: settings.find((row) => row.pluginId === id)?.accountAccess ?? null }
          : {}),
        name: row.name,
        slug: row.namespace ?? provider?.slug ?? null,
        ...registryView(id),
        versions: versions.items,
        versionCount: versions.count,
        access: (access(id) === "off" && row.providers?.length
          ? row.providers.some((p) => access(p.alias) === "all")
            ? "all"
            : "read-only"
          : access(id)) as "all" | "read-only",
      };
      const detail = installed.find(({ plugin }) => plugin.id === id);
      if (!detail) {
        if (row.sandbox) return { ...base, details: "load on use" as const };
        const blocked = provider?.blocked;
        return {
          ...base,
          ...(blocked ? { blocked } : {}),
          requirements: {},
          links: [],
          ...(provider ? { toolCount: toolsOf(provider).length } : {}),
          status: blocked ? ("unavailable" as const) : ("active" as const),
        };
      }
      const { plugin } = detail;
      const levels = allowed && new Map(allowed.map((item) => [item.accountId, item.access]));
      const visibleLinks = detail.links.filter((link) => {
        if (link.scope === "app") return true;
        const requirement = plugin.requirements.accounts[link.requirement];
        if (requirement?.scope !== "user" || !link.current) return false;
        return (
          !levels ||
          (levels.has(link.account) &&
            allowed?.find((row) => row.accountId === link.account)?.tools?.length !== 0)
        );
      });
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
        : restricted
          ? {
              code: "access_denied" as const,
              message: detail.links.some(
                (link) =>
                  link.current &&
                  limits.askAccounts?.[id]?.some((row) => row.accountId === link.account),
              )
                ? pluginAskMessage
                : "No linked account is shared for this plugin.",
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
        links: visibleLinks
          .slice(0, 100)
          .map(({ requirement, scope, account, label, identity, description }) => {
            const writable =
              scope === "user" && base.access !== "read-only" && levels?.get(account) !== "read";
            return {
              requirement,
              scope,
              // A selected agent can refer to an effective, writable user link
              // by its opaque ID. It never gets the account's Home-wide identity.
              ...(!grant || writable ? { account } : {}),
              ...(scope === "user"
                ? {
                    ...(!grant ? { label, identity, description } : {}),
                    access: writable ? ("read-write" as const) : ("read" as const),
                  }
                : {}),
            };
          }),
        status: blocked ? ("unavailable" as const) : ("active" as const),
      };
    });
    return {
      // An agent sees one list: device data tools are addressed as tools.<slug> like plugins.
      local: page.items.flatMap(({ kind, id }) => {
        const provider = kind === "local" ? local.find((entry) => entry.id === id) : undefined;
        if (!provider) return [];
        const tools = toolsOf(provider);
        return [
          {
            id: provider.id,
            name: provider.name,
            slug: provider.slug,
            access: access(provider.id) as "all" | "read-only",
            status: provider.blocked ? ("unavailable" as const) : ("active" as const),
            ...(provider.blocked ? { blocked: provider.blocked } : {}),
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
      const resolved = await o.service.resolveTools(
        { paths },
        o.authority.admit(call.caller),
        call.signal,
      );
      // The catalog can still resolve a path the caller guessed. Do not turn that
      // private installation id into access facts. The ordinary unknown-path
      // check below answers it exactly like a path that never existed.
      const grant = callerLineage(call.caller)?.grant;
      const visible = resolved.map((r) =>
        r &&
        (!grant ||
          (grantHolds(grant, r.plugin, !r.readOnly) && r.blocked?.code !== "access_required"))
          ? r
          : null,
      );
      // An old device has no tools to resolve. A caller that can see that
      // device's plugin can still learn why its previously known path stopped working.
      const missing = new Set(
        paths.flatMap((path, index) => {
          if (resolved[index]) return [];
          const { namespace } = parseToolPath(path);
          return namespace?.startsWith("local-") ? [namespace] : [];
        }),
      );
      if (missing.size && o.localProviders) {
        for (const provider of await o.localProviders.providers(o.authority.admit(call.caller))) {
          if (
            provider.id.startsWith("app_device_") &&
            !provider.tools.length &&
            provider.blocked?.code === "unavailable" &&
            (!grant || grantHolds(grant, provider.id, false)) &&
            missing.has(localNamespace(provider.slug, provider.id))
          )
            throw new ToolBlockedError(provider.blocked);
        }
      }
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
        if (!entry.plugin.startsWith("app_device_"))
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
        if (!target) continue;
        ready = undefined;
        const wait = await access.ask(call.caller, target, {
          callKey: call.operationKey,
          reason: call.input.reason,
          tool,
          blocked: entry.blocked,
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
      let entries = visible;
      if (!ready && call.caller.kind !== "connection" && o.devices && o.needAsk) {
        await call.checkLive?.();
        const after = await o.service.resolveTools(
          { paths },
          o.authority.admit(call.caller),
          call.signal,
        );
        entries = after.map((r) =>
          r &&
          (!grant ||
            (grantHolds(grant, r.plugin, !r.readOnly) && r.blocked?.code !== "access_required"))
            ? r
            : null,
        );
      }
      const off = await this.#turnOn(call, entries);
      if (off?.status === "ready") ready = undefined;
      else if (off)
        return {
          requestId: off.requestId,
          status: off.status === "ended" ? "cancelled" : off.status,
          replayed: off.replayed,
          phase: "access",
          next: "No plugin calls ran. " + off.text,
        };
      if (!ready) await call.checkLive?.();
    }
    return call.caller.kind === "connection"
      ? this.#directExecution(call.caller, call, ready)
      : o.executions.execute(call.caller, "call", call.input, call.signal);
  }

  /**
   * The permissions these calls lack on the person's devices, asked for where the task can wait for
   * them, one device at a time. Null where every call can run as it is, or says itself why not.
   */
  async #turnOn(
    call: ToolCall<"plugin_call">,
    entries: PluginOutput<"resolveTools">,
  ): Promise<DeviceNeedAnswer | null> {
    const { caller } = call;
    const { devices, needAsk } = this.options;
    if (caller.kind === "connection" || !devices || !needAsk) return null;
    let answer: DeviceNeedAnswer | null = null;
    for (const entry of entries) {
      if (entry?.blocked?.code !== permissionRequiredCode || !entry.plugin.startsWith(deviceApp))
        continue;
      // Read as it is now: one answer may have turned on what the next call lacks too.
      const off = await devices.appPermissionOff({
        ownerUserId: caller.userId,
        connectionId: IntegrationConnectionIdSchema.parse(entry.plugin.slice(deviceApp.length)),
        operation: entry.tool,
        effect: entry.readOnly ? "read" : "write",
      });
      const needs = off && (await needAsk.refused({ code: permissionRequiredCode, ...off }));
      if (!needs) continue;
      answer = await needAsk.ask(caller, needs, {
        tool: "plugin_call",
        operationKey: call.operationKey,
        reason: call.input.reason,
        signal: call.signal,
        hold: call.hold,
      });
      if (answer.status !== "ready") return answer;
    }
    return answer;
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
    let target: { plugin: string; name: string; version: string; readOnly: boolean };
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
    let continuationWrites = false;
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
      const resolved = ready ?? (await o.service.resolveTools({ paths }, context, signal));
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
      const matches = (await providers()).filter((item) => localToolPath(item.slug) === namespace);
      const visible = matches.filter(
        (item) =>
          !("componentOf" in item) ||
          !item.componentOf ||
          !matches.some((candidate) => candidate.id === item.componentOf),
      );
      const provider = visible[0];
      if (visible.length !== 1 || !provider?.version) throw unavailable();
      const access = o.access?.();
      if (access) {
        const links = (await o.settings.settings(caller.userId)).find(
          (s) => s.pluginId === provider.id,
        )?.linkedAccounts;
        const subject = await pluginAccessTarget(
          access,
          caller,
          provider.id,
          undefined,
          null,
          links,
        );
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
        }
      }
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
              pluginIds:
                receiptTarget.target.kind === "installed" ? [receiptTarget.target.pluginId] : [],
              limit: 1,
            })
          ).items
        : [];
      const pinnedServerId =
        pinned?.server &&
        pinned.installations.some((i) => i.installationId === receipt.target.serverId)
          ? serverProvider(pinned, receipt.target.serverId)
          : undefined;
      const provider = (
        await providers(!!receipt.target.serverId || receiptTarget.target.kind === "device-account")
      ).find((item) =>
        receipt.target.serverId
          ? item.id === pinnedServerId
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
    const installationId = matchedServer?.installations.find(
      (i) => serverProvider(matchedServer, i.installationId) === target.plugin,
    )?.installationId;
    if (serverId && !installationId) throw unavailable();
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
      target: {
        grant,
        ...(installationId ? { serverId: installationId } : {}),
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
            !(await providers(isLocalProviderId(target.plugin))).some(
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
        phase: "approval",
        next: `Waiting for the person's approval in Needs you. Call ${tool} again with the same arguments and the returned operationId to wait up to ${agentOperationHoldMs / 1_000} seconds. Avoid polling in a tight loop.`,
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
        const page = await o.service.catalogList(
          { ...c.input, limit: c.input.limit ?? 20 },
          o.authority.admit(c.caller),
          c.signal,
        );
        // Removed defaults are personal installation history. The public
        // catalog alone is available under a selected grant.
        const shipped =
          c.input.cursor || (await o.authority.listingGrant(c.caller))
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
              accountsKnown: false,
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
          ...(page.feed.status === "listed"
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
