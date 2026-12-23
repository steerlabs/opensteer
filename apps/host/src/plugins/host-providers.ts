import { serverProvider } from "./server-provider.js";
import { pluginDecision } from "./plugin-permission.js";
import {
  devicePlugins,
  reachesAccessTarget,
  ruledDevice,
  thingDecision,
} from "@opensteer/database";
import { forgetLent, lentNow, lentRequester } from "../mcp/lent-now.js";
import {
  deviceAppBlocked,
  deviceAppUnavailable,
  deviceAccessBlocked,
  localTargetBlocked,
  permissionBlocked,
} from "../devices/target-blocked.js";
import type { Blocked } from "@opensteer/core";
import { hiddenTarget, isPhoneDisplayDefinitionId, OpensteerError } from "@opensteer/core";
import { isLocalProviderId, localNamespace, slugify } from "./provider-names.js";
import { createHash } from "node:crypto";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { ServerToolResult } from "./parts/server-mcp.js";
import type { ServerPart } from "./parts/server-part.js";
import type { DeviceId, UserId } from "@opensteer/core";
import {
  commandNotFoundMessage,
  type AuthoritySubject,
  type IntegrationPlatformStore,
  type IntegrationRequester,
  pluginListLimit,
  withPersonalTransaction,
  type PluginServerStore,
  type PluginStore,
} from "@opensteer/database";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { isComputerAppDefinition } from "@opensteer/integration-core/computer-app";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import { standaloneToolSchema } from "@opensteer/integration-core/tool-schemas";
import {
  IntegrationConnectionIdSchema,
  IntegrationServerIdSchema,
} from "@opensteer/integration-core";
import { computerUseDefinitionId } from "../computer-use/computer-use-service.js";
import { dataAppName } from "../devices/access-requests.js";
import type { DeviceService } from "../devices/device-service.js";
import type { ComputerWakes } from "../identity/computer-wakes.js";
import { callerLineage, type AgentCaller } from "../mcp/agent-caller.js";
import type { ToolCaller } from "../agents/tool-caller.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { normalizeToolError } from "@opensteer/agent-tools";
import { agentToolFailure, internalToolFailureCode } from "../mcp/agent-tool-failure.js";
import {
  directMcpResultBytes,
  jsonBytes,
  LocalMcpResultSchema,
  type HostToolResult,
  PluginServiceError,
  type PluginCaller,
  type PluginHostProvider,
  type PluginJson,
  HostToolSchema,
} from "./engine-protocol.js";
import { grantHolds, type PluginAuthority } from "./plugin-authority.js";
import type { PluginElicit } from "./plugin-service.js";

/**
 * Device data apps and local MCP servers as providers in the plugin tool namespace. Every listing
 * and call is read live from the device stack for the current caller;
 * nothing is cached, and a call goes only to the computer its provider names. A provider's tools
 * are always listed, from Opensteer's definitions or the list its last approved launch saved:
 * what keeps an agent from them now is one blocked marker, and an unreachable device is said by
 * the call.
 */
type Located = PluginHostProvider & {
  readonly kind: "device-app";
  readonly computer: { readonly id: DeviceId; readonly name: string } | null;
  readonly phoneAddedAt?: Date;
  readonly ownerUnavailable?: string;
  readonly installationId: string;
  readonly installationName: string;
  readonly serverId: string;
  readonly connectionId: string | null;
  /** A data app's name for access_request, or a server's name. */
  readonly requestName: string;
  /** The app's own title, without its device. */
  readonly title: string;
  readonly blocked?: Blocked;
  readonly toolBlockers: Readonly<Record<string, Blocked>>;
};
export interface HostProvidersOptions {
  readonly store: IntegrationPlatformStore;
  readonly devices: Pick<
    DeviceService,
    | "withAvailability"
    | "callTool"
    | "localDeviceAccessBlocked"
    | "localDiscoveryFacts"
    | "deviceLink"
  >;
  readonly servers: Pick<ServerPart, "availability" | "generation" | "mcp" | "settled">;
  readonly wakes?: Pick<ComputerWakes, "wake" | "wakes">;
  readonly serverStore: PluginServerStore;
  readonly plugins: PluginStore;
  readonly authority: Pick<PluginAuthority, "caller" | "authorize"> &
    Partial<Pick<PluginAuthority, "direct">>;
}
export class HostProviders {
  readonly #options: HostProvidersOptions;
  constructor(options: HostProvidersOptions) {
    this.#options = options;
  }

  async providers(context: PluginCaller): Promise<PluginHostProvider[]> {
    const caller = this.#options.authority.caller(context.caller);
    if (!caller) return [];
    const [{ providers }, servers] = await Promise.all([
      this.#list(
        caller,
        undefined,
        this.#options.authority.direct?.(context.caller)?.operation.bindingId,
      ),
      this.#serverProviders(caller),
    ]);
    return [
      ...servers.map(({ provider }) => provider),
      ...providers.map(({ id, name, slug, version, tools, blocked, toolBlockers }) => ({
        id,
        name,
        slug,
        version,
        tools,
        ...(blocked ? { blocked } : {}),
        ...(Object.keys(toolBlockers).length ? { toolBlockers } : {}),
      })),
    ];
  }

  /** The person-facing name of a provider this caller can see, for its Requests. */
  async name(context: PluginCaller, plugin: string): Promise<string | undefined> {
    if (!isLocalProviderId(plugin)) return undefined;
    const caller = this.#options.authority.caller(context.caller);
    if (!caller) return "Local tool";
    if (plugin.startsWith("app_server_"))
      return (await this.#serverProviders(caller, plugin))[0]?.provider.name;
    return (
      (
        await this.#list(
          caller,
          plugin,
          this.#options.authority.direct?.(context.caller)?.operation.bindingId,
        )
      ).providers[0]?.name ?? "Local tool"
    );
  }

  async providerCall(...args: Parameters<HostProviders["call"]>): Promise<HostToolResult> {
    try {
      return await this.call(...args);
    } catch (error) {
      if (!(error instanceof OperationOutcomeUnknown)) throw error;
      return {
        kind: "blocked",
        blocked: {
          code: "outcome_unknown",
          message: error.message,
          next: "Check current state before repeating the write.",
        },
      };
    }
  }

  async call(
    input: PluginCaller & { execution: string; plugin: string; tool: string; input: PluginJson },
    signal: AbortSignal,
    elicit: PluginElicit,
  ): Promise<HostToolResult> {
    const caller = this.#options.authority.caller(input.caller);
    const direct = this.#options.authority.direct?.(input.caller);
    if (!caller || (caller.kind === "connection" && !direct))
      throw failure("Local tools are called only from a task or its programs.");
    if (input.plugin.startsWith("app_server_"))
      return this.#callServer(input, caller, signal, elicit);
    // Each call a program makes is its own listing: what is lent is read again, never kept from
    // the program's earlier calls (lentNow).
    if (direct?.program || caller.kind === "program") forgetLent(caller);
    const { providers, callables } = await this.#list(
      caller,
      input.plugin,
      direct?.operation.bindingId,
    );
    const [provider] = providers;
    if (!provider) throw failure("This local tool was removed or changed; search again.");
    // What the listing said keeps it, from the same function and the same reads: the device's
    // own refusal is already its app's and every operation's (#list), never asked again here.
    if (provider.blocked)
      return { kind: "blocked", blocked: provider.toolBlockers[input.tool] ?? provider.blocked };
    const tool = provider.tools.find(({ name }) => name === input.tool);
    const callable = callables.find(
      (candidate) =>
        candidate.installation.id === provider.installationId &&
        candidate.server.id === provider.serverId &&
        (candidate.grant.connectionId ?? null) === provider.connectionId &&
        candidate.tool.name === input.tool,
    );
    const blocked = provider.toolBlockers[input.tool];
    if (blocked) return { kind: "blocked", blocked };
    if (!tool || !callable)
      throw failure(
        `${provider.name} has no tool ${input.tool} now; use ${caller.kind === "connection" ? "discover" : "plugin_search"} for current tools.`,
      );
    if (!input.input || typeof input.input !== "object" || Array.isArray(input.input))
      throw failure(`${input.tool} takes an object of arguments.`);
    const assertAuthority = async (transaction?: Parameters<PluginAuthority["authorize"]>[2]) => {
      const permission = await this.#options.authority.authorize(
        { ...input, operation: "call", write: !tool.readOnly, version: provider.version },
        signal,
        transaction,
      );
      if (
        !permission.allowed ||
        pluginDecision(permission, input.plugin, { name: input.tool, readOnly: !!tool.readOnly })
          .answer !== "allow" ||
        permission.grants?.[input.plugin] === "off" ||
        (permission.grants?.[input.plugin] === "read-only" && !tool.readOnly)
      ) {
        throw failure("Local tool authority changed while waiting; the call was not sent.");
      }
    };
    const toolCaller: ToolCaller = {
      run: caller.kind === "run" ? caller.claims : null,
      agentBindingId: direct?.operation.bindingId ?? caller.key,
      elicit,
      authorize: async () => {
        signal.throwIfAborted();
        const liveCaller = this.#options.authority.caller(input.caller);
        if (!liveCaller)
          throw failure("Local tool caller is no longer active; the call was not sent.");
        const live = await this.#list(liveCaller, input.plugin, direct?.operation.bindingId);
        const [current] = live.providers;
        if (
          !current ||
          current.blocked ||
          current.version !== provider.version ||
          !live.callables.some(
            (entry) => entry.grant.id === callable.grant.id && entry.tool.id === callable.tool.id,
          )
        )
          throw failure(
            "Local tool authority or identity changed while waiting; the call was not sent.",
          );
        await assertAuthority();
      },
      authorizeAtHandoff: assertAuthority,
    };
    let result: ServerToolResult;
    try {
      result = await this.#options.devices.callTool(callable, input.input, toolCaller, signal);
    } catch (error) {
      if (
        error instanceof OperationOutcomeUnknown ||
        (error instanceof PluginServiceError && error.code === "tool")
      )
        throw error;
      const access = deviceAccessBlocked(error, caller.kind === "connection");
      if (access) return { kind: "blocked", blocked: access };
      const refusal = agentToolFailure(error, tool.readOnly ? "read" : "write");
      if (refusal.code === internalToolFailureCode) throw error;
      const { code, message, next } = normalizeToolError(refusal);
      return {
        kind: "blocked",
        blocked: {
          code,
          message,
          next: next ?? "Continue without this tool and tell the person what the message says.",
        },
      };
    }
    return hostToolResult(result, provider.name, input.tool);
  }

  async #serverProviders(caller: AgentCaller, id?: string) {
    const { serverStore, plugins, servers } = this.#options;
    // One provider is read by its ID, never found in a listing, which is capped.
    const serverProviderId = id?.startsWith("app_server_") ? id.slice("app_server_".length) : id;
    const { items } = await plugins.inventoryPage(caller.userId, {
      limit: pluginListLimit,
      ...(serverProviderId !== undefined ? { serverProviderId } : {}),
    });
    const entries = items.flatMap((item) =>
      item.server && (item.access !== "off" || item.decision === "ask")
        ? item.installations.flatMap((placement) => {
            if (
              placement.accessRule === "refuse" ||
              (item.access === "off" && placement.accessRule !== "allow")
            )
              return [];
            const providerId = serverProvider(item, placement.installationId);
            return (!id || id === providerId) && placement.version === item.version
              ? [{ ...item, placement, providerId }]
              : [];
          })
        : [],
    );
    if (!entries.length) return [];
    const rows = await serverStore.tools(
      caller.userId,
      id ? entries[0]!.placement.installationId : undefined,
    );
    const byPlugin = Map.groupBy(rows, (tool) => tool.installationId);
    const lineage = callerLineage(caller);
    const availability = new Map<string, Promise<Blocked | null | undefined>>();
    return (
      await Promise.all(
        entries.map(async (plugin) => {
          const pluginId = plugin.id;
          const { providerId } = plugin;
          const { installationId } = plugin.placement;
          const { generation, computerId, desiredState, lastError } = plugin.placement!;
          const visible = (byPlugin.get(installationId) ?? []).filter(
            (row) =>
              row.version === plugin.version &&
              row.generation === generation &&
              (!lineage ||
                grantHolds(
                  lineage.grant,
                  providerId,
                  integrationToolEffect(row.annotations) !== "read",
                )),
          );
          if (!visible.length) return [];
          let ready = availability.get(computerId);
          if (!ready) {
            // One that sleeps and is woken by a call is there, unless something else keeps agents off.
            const awaited = this.#options.wakes?.wakes(computerId) === true;
            ready = servers.availability(computerId, undefined, awaited).then(
              () => undefined,
              (error: unknown) => {
                if (error instanceof OpensteerError && error.code === "not_found") return null;
                const blocked = deviceAccessBlocked(error, caller.kind === "connection");
                if (blocked) return blocked;
                throw error;
              },
            );
            availability.set(computerId, ready);
          }
          const device = await ready;
          if (device === null) return [];
          const definitions = visible.some(({ definitionNames }) => definitionNames.length)
            ? await serverStore.toolDefinitions(
                caller.userId,
                installationId,
                plugin.version,
                generation,
              )
            : null;
          const tools = visible.map((tool) =>
            HostToolSchema.parse({
              name: tool.name,
              description: (tool.description || tool.title).slice(0, 2_000),
              inputSchema: definitions
                ? standaloneToolSchema(tool.inputSchema, definitions)
                : tool.inputSchema,
              ...(tool.outputSchema
                ? {
                    outputSchema: definitions
                      ? standaloneToolSchema(tool.outputSchema, definitions)
                      : tool.outputSchema,
                  }
                : {}),
              readOnly: integrationToolEffect(tool.annotations) === "read",
            }),
          );
          const detail = lastError
            ? "This plugin server failed."
            : desiredState === "stopped"
              ? "This plugin server is stopped."
              : undefined;
          const blocked =
            device ??
            (detail
              ? {
                  code: "unavailable" as const,
                  message: detail,
                  next: "Use this tool after its server is running.",
                }
              : undefined);
          const component = plugin.sandbox && plugin.namespace;
          const provider: PluginHostProvider = {
            id: providerId,
            name: plugin.name,
            slug: component || localNamespace(slugify(plugin.name), providerId),
            // An approval covers this installation and its tools (in name order) across restarts.
            // The server generation still fences the handoff to the running process.
            version: `dpl_${createHash("sha256")
              .update(
                canonicalJson([providerId, installationId, computerId, plugin.version, tools]),
              )
              .digest("hex")
              .slice(0, 32)}`,
            ...(component ? { componentOf: pluginId } : {}),
            ...(blocked ? { blocked } : {}),
            tools,
          };
          return [{ provider, pluginId, installationId, version: plugin.version, generation }];
        }),
      )
    ).flat();
  }

  async #callServer(
    input: PluginCaller & { execution: string; plugin: string; tool: string; input: PluginJson },
    caller: AgentCaller,
    signal: AbortSignal,
    elicit: PluginElicit,
    woken = false,
  ): Promise<HostToolResult> {
    const missing = () => hiddenTarget(commandNotFoundMessage, "not_found");
    const [entry] = await this.#serverProviders(caller, input.plugin);
    const tool = entry?.provider.tools.find(({ name }) => name === input.tool);
    if (!entry || !tool) throw missing();
    const server = await this.#options.servers.generation(
      caller.userId,
      entry.installationId,
      entry.version,
    );
    if (!server || server.generation !== entry.generation) throw missing();
    if (!input.input || typeof input.input !== "object" || Array.isArray(input.input))
      throw failure(`${input.tool} takes an object of arguments.`);
    const direct = this.#options.authority.direct?.(input.caller);
    const authorize: NonNullable<ToolCaller["authorizeAtHandoff"]> = async (tx) => {
      const permission = await this.#options.authority.authorize(
        {
          ...input,
          operation: "call",
          write: !tool.readOnly,
          version: entry.provider.version,
        },
        signal,
        tx,
      );
      if (
        !permission.allowed ||
        pluginDecision(permission, input.plugin, { name: input.tool, readOnly: !!tool.readOnly })
          .answer !== "allow" ||
        permission.grants?.[input.plugin] === "off" ||
        (permission.grants?.[input.plugin] === "read-only" && !tool.readOnly)
      )
        throw missing();
    };
    if (entry.provider.blocked) {
      await withPersonalTransaction(this.#options.serverStore.database, authorize);
      return { kind: "blocked", blocked: entry.provider.blocked };
    }
    if (!woken && this.#options.wakes?.wakes(server.runnerId)) {
      await withPersonalTransaction(this.#options.serverStore.database, authorize);
      const away = await this.#options.wakes.wake({
        runnerId: server.runnerId,
        ownerId: caller.userId,
        here: () => this.#options.servers.settled(server),
        signal,
      });
      if (away)
        return {
          kind: "blocked",
          blocked: { code: "computer_offline", message: away, next: "Other work can continue." },
        };
      return this.#callServer(input, caller, signal, elicit, true);
    }
    try {
      const result = await this.#options.servers.mcp.call({
        server,
        name: input.tool,
        arguments: input.input,
        authorize,
        signal,
        caller: { run: caller.kind === "run" ? caller.claims : null, elicit },
        subject: { kind: "binding", bindingId: direct?.operation.bindingId ?? caller.key },
        effect: tool.readOnly ? "read" : "write",
      });
      return hostToolResult(result, entry.provider.name, input.tool);
    } catch (error) {
      if (error instanceof OperationOutcomeUnknown) throw error;
      if (error instanceof OpensteerError && error.code === "not_found") throw missing();
      const access = deviceAccessBlocked(error, caller.kind === "connection");
      if (access) return { kind: "blocked", blocked: access };
      const refusal = agentToolFailure(error, tool.readOnly ? "read" : "write");
      if (refusal.code === internalToolFailureCode) throw error;
      const { code, message, next } = normalizeToolError(refusal);
      return {
        kind: "blocked",
        blocked: { code, message, next: next ?? "Continue without this tool." },
      };
    }
  }

  /**
   * Every local provider of the personal owner as Settings shows it: what agents type, where it
   * runs, why it is unavailable, and its tools. No task's ceiling applies.
   */
  async owned(owner: UserId, id?: string) {
    const { providers } = await this.#list({ kind: "owner", userId: owner }, id);
    const phonesByName = new Map<string, Map<DeviceId, Date>>();
    for (const { computer, phoneAddedAt } of providers) {
      if (!computer || !phoneAddedAt) continue;
      const phones = phonesByName.get(computer.name) ?? new Map<DeviceId, Date>();
      phones.set(computer.id, phoneAddedAt);
      phonesByName.set(computer.name, phones);
    }
    const setupNumbers = new Map<DeviceId, number>();
    for (const phones of phonesByName.values()) {
      if (phones.size < 2) continue;
      [...phones]
        .sort(([aId, a], [bId, b]) => a.getTime() - b.getTime() || aId.localeCompare(bId))
        .forEach(([deviceId], index) => setupNumbers.set(deviceId, index + 1));
    }
    return providers.map((entry) => {
      const setup = entry.computer && setupNumbers.get(entry.computer.id);
      const suffix = setup ? ` · Setup ${setup}` : "";
      return {
        id: entry.id,
        kind: entry.kind,
        name: entry.slug,
        title: `${entry.name.slice(0, 240 - suffix.length)}${suffix}`,
        computer: entry.computer,
        unavailable: (entry.ownerUnavailable ?? entry.blocked?.message)?.slice(0, 1000) ?? null,
        tools: entry.blocked
          ? []
          : entry.tools.map(({ name, readOnly }) => ({ name, readOnly: readOnly === true })),
      };
    });
  }

  async ownerServerTool(
    owner: UserId,
    pluginId: string,
    version: number,
    tool: string,
    subject: AuthoritySubject = { kind: "person" },
  ) {
    const { servers, serverStore } = this.#options;
    const row = (await serverStore.tools(owner, pluginId)).find(
      (entry) => entry.version === version && entry.name === tool,
    );
    const server = row && (await servers.generation(owner, pluginId, version));
    if (!server || !row) return undefined;
    const readOnly = integrationToolEffect(row.annotations) === "read";
    return {
      readOnly,
      call: (
        args: Record<string, unknown>,
        recordOwnerHandoff: ToolCaller["authorizeAtHandoff"],
        signal: AbortSignal,
        authorize: NonNullable<ToolCaller["authorizeAtHandoff"]> = async () => {},
      ) =>
        servers.mcp.call({
          server,
          name: tool,
          arguments: args,
          signal,
          subject,
          authorize,
          ...(recordOwnerHandoff ? { recordOwnerHandoff } : {}),
          effect: readOnly ? "read" : "write",
        }),
    };
  }

  #withToolBlockers(
    provider: Located,
    inventory: Awaited<ReturnType<IntegrationPlatformStore["listDiscoveryInventory"]>>,
    callables: Awaited<ReturnType<IntegrationPlatformStore["listCallableTools"]>>,
    readOnlyConnections: ReadonlyMap<string, boolean>,
    connected: boolean,
  ): Located {
    // Every operation that cannot run carries its own reason, whether or not anything else of its
    // app can: a call is about that one operation (a read is never refused for a write's reason).
    const entry = inventory.find((entry) => entry.installation.id === provider.installationId);
    const stateFor = (tool: string) => {
      const row = entry?.tools.find(
        (row) =>
          row.serverId === provider.serverId &&
          (row.connectionId ?? null) === provider.connectionId &&
          row.name === tool,
      );
      return entry?.readiness.tools.find((state) => state.toolId === row?.id)?.readiness;
    };
    const needed = provider.tools.filter((tool) => {
      const state = stateFor(tool.name);
      return (
        (state && state.code !== "READY") ||
        !callables.some(
          (row) =>
            row.installation.id === provider.installationId &&
            row.server.id === provider.serverId &&
            (row.grant.connectionId ?? null) === provider.connectionId &&
            row.tool.name === tool.name,
        )
      );
    });
    if (!needed.length) return provider;
    const blockers = needed.map((tool) => {
      let state = stateFor(tool.name);
      if (!state || state.code === "READY")
        state = entry?.readiness.forTarget?.(IntegrationServerIdSchema.parse(provider.serverId), {
          connectionId: provider.connectionId
            ? IntegrationConnectionIdSchema.parse(provider.connectionId)
            : null,
          access: tool.readOnly ? "read" : "read-write",
        });
      const blocked =
        provider.computer &&
        deviceAppBlocked(state, {
          name: provider.name,
          app: provider.title,
          device: provider.computer.name,
          dataApp: provider.requestName,
          computerId: provider.computer.id,
          readOnlyGrant:
            !tool.readOnly &&
            !!provider.connectionId &&
            readOnlyConnections.get(provider.connectionId) === true,
          link: connected ? this.#options.devices.deviceLink(provider.computer.id) : undefined,
        });
      return [
        tool.name,
        blocked ??
          // An operation with no state of its own is kept by what keeps its app.
          provider.blocked ?? {
            code: "unavailable",
            message: `${provider.name} has no usable ${tool.name} operation.`,
            next: `Use ${connected ? "discover" : "plugin_search"} for current tools; continue other work.`,
          },
      ] as const;
    });
    return { ...provider, toolBlockers: Object.fromEntries(blockers) };
  }

  async #list(
    caller: AgentCaller | { readonly kind: "owner"; readonly userId: UserId },
    id?: string,
    bindingId?: string,
  ) {
    const requested = id === undefined ? undefined : providerTarget(id);
    if (id !== undefined && !requested) return { providers: [], callables: [] };
    const metadataOnly = caller.kind === "owner";
    const store = this.#options.store;
    const connected = caller.kind === "connection";
    // What the one rule lends this caller's connection lineage now, read once for the call.
    const lent =
      caller.kind === "owner"
        ? null
        : await lentNow(caller, (owner, grant) => store.grantedDeviceApprovals(owner, grant));
    const requester: IntegrationRequester =
      caller.kind === "owner"
        ? { ownerUserId: caller.userId, kind: "person" }
        : caller.kind === "connection" && !bindingId
          ? {
              ownerUserId: caller.userId,
              connectionId: caller.connectionId,
              ...lentRequester(lent),
            }
          : // The exact execution, so its own lineage and mode decide, never another Run's.
            {
              ownerUserId: caller.userId,
              agentBindingId: bindingId ?? caller.key,
              ...lentRequester(lent),
            };
    const facts = this.#options.devices.localDiscoveryFacts(requester.ownerUserId);
    const [inventory, callables] = await Promise.all([
      store
        .listDiscoveryInventory({
          ...requester,
          ...(!metadataOnly ? { includeTargetReadiness: true } : {}),
          ...(requested ? { provider: requested } : {}),
        })
        .then((entries) =>
          this.#options.devices.withAvailability(
            entries,
            // A device that is only unreachable is left to the call, which says it is offline;
            // a connected agent is told so in its listing too (reachable false, the device's words).
            { ...requester, ownerView: metadataOnly, offlineAtCall: !metadataOnly && !connected },
            facts,
          ),
        ),
      metadataOnly ? [] : store.listCallableTools(requester),
    ]);
    const readOnlyConnections = new Map<string, boolean>();
    const located: Located[] = [];
    for (const entry of inventory) {
      for (const server of entry.servers) {
        if (server.transport.type === "computer") {
          const definition = deviceDefinitions.find(
            ({ id }) => id === (server.transport as { definitionId: string }).definitionId,
          );
          if (
            !definition ||
            !isComputerAppDefinition(definition) ||
            definition.id === computerUseDefinitionId ||
            isPhoneDisplayDefinitionId(definition.id)
          )
            continue;
          // Server readiness names one connection; each connection's own state is on its tool rows.
          for (const account of entry.accounts) {
            const providerId = `app_device_${account.connectionId}`;
            if (id !== undefined && providerId !== id) continue;
            const states = entry.tools.flatMap((tool) =>
              tool.serverId === server.id && tool.connectionId === account.connectionId
                ? entry.readiness.tools
                    .filter(({ toolId }) => toolId === tool.id)
                    .map(({ readiness }) => readiness)
                : [],
            );
            const ready = states.some(({ code }) => code === "READY");
            // When nothing can run, the app's one line (what discover and a listing say of the
            // whole app) is its most basic reason; a call is about one operation and says that
            // operation's own (`#withToolBlockers`).
            const state = appReason(states);
            const connection = await facts.connectionFor(account.connectionId);
            if (!connection || (!ready && !state && !connection.builtinUpdate)) continue;
            readOnlyConnections.set(account.connectionId, connection.access === "read");
            located.push(
              provider({
                id: providerId,
                kind: "device-app",
                base: dataAppName(definition),
                computer: { id: connection.deviceId, name: connection.runnerName },
                phoneAddedAt:
                  connection.deviceProfile === "iphone" ? connection.deviceAddedAt : undefined,
                name: `${entry.installation.title} on ${connection.runnerName}`,
                installationId: entry.installation.id,
                installationName: entry.installation.name,
                serverId: server.id,
                connectionId: account.connectionId,
                requestName: dataAppName(definition),
                title: entry.installation.title,
                blocked: connection.builtinUpdate
                  ? {
                      code: "unavailable",
                      message: connection.builtinUpdate,
                      next: "Ask the person to update Opensteer.",
                    }
                  : ready
                    ? undefined
                    : state?.permission
                      ? permissionBlocked({
                          permission: state.permission,
                          device: connection.runnerName,
                          tool: "plugin_call",
                          link: connected
                            ? this.#options.devices.deviceLink(connection.deviceId)
                            : undefined,
                        })
                      : state?.code === "INTEGRATION_UNAVAILABLE" && state.detail
                        ? // What the device reports, as discover and the device's state read it.
                          deviceAppUnavailable({
                            detail: state.detail,
                            app: entry.installation.title,
                            device: connection.runnerName,
                          })
                        : localTargetBlocked(
                            state,
                            `${entry.installation.title} on ${connection.runnerName}`,
                            {
                              dataApp: dataAppName(definition),
                              computerId: connection.deviceId,
                            },
                          ),
                unavailable:
                  connection.builtinUpdate ??
                  (ready
                    ? undefined
                    : (state?.detail ??
                      (state?.code === "ACCESS_GRANT_REQUIRED"
                        ? "This device needs an access grant."
                        : `${entry.installation.title} is unavailable on ${connection.runnerName}.`))),
                tools: deviceTools(
                  connection.builtinOperations ?? [],
                  metadataOnly,
                  connection.tools,
                ),
              }),
            );
          }
        }
      }
    }
    const assessed = metadataOnly
      ? located
      : located.map((provider) =>
          this.#withToolBlockers(provider, inventory, callables, readOnlyConnections, connected),
        );
    // A data app its device cannot serve now (off, offline, asleep, stopped) reads
    // as a call to it says it, for a connected agent and a Run alike, each in its own words: the
    // device's own refusal first, for the app and each operation. Once per app, from the
    // device's switches and name the approval's row brought (facts.connectionFor, read for the
    // listing anyway) and the Home's own state of it: no statement of its own (rule 7).
    const refusals = new Map<string, Promise<Blocked | undefined>>();
    const deviceRefusal = (deviceId: DeviceId, connectionId: string | null) => {
      const key = `${deviceId}:${connectionId ?? ""}`;
      let refusal = refusals.get(key);
      if (!refusal) {
        refusal = (async () => {
          const row = connectionId
            ? await facts.connectionFor(IntegrationConnectionIdSchema.parse(connectionId))
            : null;
          return this.#options.devices.localDeviceAccessBlocked(
            deviceId,
            connected,
            row && row.deviceAccessPolicy !== undefined
              ? {
                  accessPolicy: row.deviceAccessPolicy,
                  name: row.deviceName,
                  removed: row.runnerRevoked,
                }
              : undefined,
            row?.connection.definitionId ?? undefined,
          );
        })()
          // A device the Home no longer knows, or whose driver is not loaded, is left to what the
          // inventory says of it: the listing and the call alike.
          .catch(() => undefined);
        refusals.set(key, refusal);
      }
      return refusal;
    };
    const shown = metadataOnly
      ? assessed
      : await Promise.all(
          assessed.map(async (entry) => {
            if (!entry.computer) return entry;
            const device = await deviceRefusal(entry.computer.id, entry.connectionId);
            return device
              ? {
                  ...entry,
                  blocked: device,
                  toolBlockers: Object.fromEntries(entry.tools.map(({ name }) => [name, device])),
                }
              : entry;
          }),
        );
    // A paused approval lends no callable tools. Show its catalog only to a caller whose
    // grant covers that very row, without attempting to connect to the device.
    if (caller.kind !== "owner") {
      const grant = callerLineage(caller)?.grant ?? null;
      const paused = await store.pausedDevicePlugins(caller.userId);
      for (const row of paused) {
        if (!row.deviceId || !row.integrationServerId || (id && id !== "app_device_" + row.id))
          continue;
        const definition = devicePlugins(row.platform).find(
          (d) => d.id === row.integrationDefinitionId,
        );
        if (
          !definition ||
          !reachesAccessTarget(
            grant,
            {
              kind: "plugin",
              pluginId: definition.id,
              source: { kind: "device", deviceId: row.deviceId },
            },
            [row],
          )
        )
          continue;
        const decision = thingDecision(
          ruledDevice(row.accessPolicy),
          row.platform,
          definition.id,
          row.computerRule,
        );
        if (decision === "allow") continue;
        const name = definition.name + " on " + row.deviceName;
        shown.push(
          provider({
            id: "app_device_" + row.id,
            kind: "device-app",
            base: dataAppName(definition),
            computer: { id: row.deviceId, name: row.deviceName },
            name,
            installationId: row.installationId,
            installationName: definition.id,
            serverId: row.integrationServerId,
            connectionId: row.id,
            requestName: dataAppName(definition),
            title: definition.name,
            unavailable: undefined,
            blocked:
              decision === "ask"
                ? {
                    code: "access_denied",
                    message: name + " asks first.",
                    next: "Call the tool. Opensteer asks the person before it starts.",
                  }
                : {
                    code: "access_denied",
                    message: name + " is off for agents.",
                    next: "Continue without it.",
                  },
            tools: deviceTools(row.builtinOperations ?? [], false, row.computerTools),
          }),
        );
      }
    }
    const providers = shown
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((entry) => ({ ...entry, slug: localNamespace(entry.slug, entry.id) }))
      .map((entry) => ({
        ...entry,
        version: metadataOnly
          ? entry.version
          : `dpl_${createHash("sha256")
              .update(JSON.stringify([entry.slug, entry.tools]))
              .digest("hex")
              .slice(0, 32)}`,
      }));
    return { providers, callables };
  }
}

function hostToolResult(result: ServerToolResult, provider: string, tool: string): HostToolResult {
  if (Array.isArray(result.content) && result.content.some((part) => part.type !== "text")) {
    const mcp = LocalMcpResultSchema.parse(result);
    if (jsonBytes(mcp) > directMcpResultBytes)
      throw failure(`${provider}'s answer was too large to carry; ask for less.`);
    return { kind: "mcp", result: mcp };
  }
  const text = (Array.isArray(result.content) ? result.content : [])
    .flatMap((part: { type?: unknown; text?: unknown }) =>
      part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n");
  if (result.isError)
    return {
      kind: "blocked",
      blocked: {
        code: "unavailable",
        message: text.slice(0, 2_000) || `${provider} could not complete ${tool}.`,
        next: "Continue without this tool and tell the person what the message says.",
      },
    };
  if (result.structuredContent)
    return { kind: "value", value: JSON.parse(JSON.stringify(result.structuredContent)) };
  try {
    return { kind: "value", value: JSON.parse(text) as PluginJson };
  } catch {
    return { kind: "value", value: text };
  }
}

/**
 * The order an app's one line takes its reason in, when none of its operations can run: what the
 * device reports first, then the person's setup, then the grant, and the task's mode last. A task's
 * read-only mode or a missing grant is never said in front of what keeps the device itself.
 */
const appReasonOrder = [
  "INTEGRATION_UNAVAILABLE",
  "USER_AUTHORIZATION_REQUIRED",
  "REAUTHORIZATION_REQUIRED",
  "ACCESS_GRANT_REQUIRED",
  "READ_ONLY_TASK",
] as const;
function appReason<State extends { readonly code: string }>(
  states: readonly State[],
): State | undefined {
  for (const code of appReasonOrder) {
    const found = states.find((state) => state.code === code);
    if (found) return found;
  }
  return undefined;
}

function providerTarget(id: string) {
  if (id.startsWith("app_device_")) {
    const connectionId = IntegrationConnectionIdSchema.safeParse(id.slice("app_device_".length));
    if (connectionId.success) return { connectionId: connectionId.data };
  }
  return undefined;
}

function deviceTools(
  operations: readonly import("@opensteer/integration-core").ComputerAppOperation[],
  metadataOnly: boolean,
  names?: readonly string[] | null,
) {
  return operations
    .filter((operation) => !names || names.includes(operation.name))
    .map((operation) => ({
      name: operation.name,
      description: `${operation.title}. ${skillReference(operation.description)}`.slice(0, 2000),
      inputSchema: metadataOnly ? {} : JSON.parse(JSON.stringify(operation.inputSchema)),
      readOnly: operation.effect === "read",
    }));
}

function provider(input: {
  id: string;
  kind: Located["kind"];
  base: string;
  computer: Located["computer"];
  phoneAddedAt?: Date | undefined;
  name: string;
  installationId: string;
  installationName: string;
  serverId: string;
  connectionId: string | null;
  requestName: string;
  title: string;
  unavailable: string | undefined;
  blocked?: Blocked | undefined;
  tools: PluginHostProvider["tools"];
}): Located {
  return {
    id: input.id,
    name: input.name.slice(0, 240),
    slug: slugify(input.computer === null ? input.base : `${input.base}-${input.computer.name}`),
    kind: input.kind,
    computer: input.computer,
    version: "dpl_pending",
    tools: input.tools,
    toolBlockers: {},
    installationId: input.installationId,
    installationName: input.installationName,
    serverId: input.serverId,
    connectionId: input.connectionId,
    requestName: input.requestName,
    title: input.title,
    ...(input.phoneAddedAt ? { phoneAddedAt: input.phoneAddedAt } : {}),
    ...(input.unavailable ? { ownerUnavailable: input.unavailable } : {}),
    ...(input.blocked
      ? { blocked: input.blocked }
      : input.unavailable
        ? {
            blocked: {
              code: "unavailable",
              message: input.unavailable.slice(0, 2000),
              next: "Continue without it and tell the person what the message says.",
            },
          }
        : {}),
  };
}

// Native contracts pin this text in their digests; change only its agent-facing skill reference.
function skillReference(description: string): string {
  return description.replace(
    "reference in opensteer:integrations",
    "reference in opensteer:plugins",
  );
}

function failure(message: string) {
  return new PluginServiceError("tool", message.slice(0, 4000));
}
