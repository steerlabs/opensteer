import { appPermissions } from "./app-permissions.js";
import { serverProvider } from "./server-provider.js";
import { callTurnsOn } from "./plugin-decision.js";
import { localToolGone } from "./target-blocked.js";
import { pluginDecision } from "./plugin-permission.js";
import { deviceAccessBlocked, permissionRequiredCode } from "../devices/target-blocked.js";
import type { DeviceNeedAsk } from "../devices/device-need-ask.js";
import {
  coversTool,
  deviceFeaturePermission,
  DeviceFeatureSchema,
  devicePermissionLabel,
  hiddenTarget,
  OpensteerError,
  permissionIsOff,
  type Blocked,
  type DeviceId,
  type DeviceThingId,
  type RuledTool,
  type UserId,
} from "@opensteer/core";
import {
  deviceFeatureProvider,
  deviceFeatureProviderId,
  localNamespace,
  localToolPath,
  localToolVersion,
  pluginNamespace,
  slugify,
  versionOf,
} from "./provider-names.js";
import { canonical } from "@opensteer/plugin-engine-mcp";
import { createHash } from "node:crypto";
import { answeredMcpError, appRefusal, type ServerToolResult } from "./parts/server-mcp.js";
import { movedFiles, routeToolFiles, type RunFilePort } from "./parts/server-files.js";
import type { ServerGeneration, ServerPart } from "./parts/server-part.js";
import {
  commandNotFoundMessage,
  grantedInstallation,
  pluginListLimit,
  withPersonalTransaction,
  type AuthoritySubject,
  type PluginInventoryItem,
  type PluginServerStore,
  type PluginStore,
} from "@opensteer/database";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import { localToolFiles } from "@opensteer/integration-core/local-mcp";
import { standaloneToolSchema } from "@opensteer/integration-core/tool-schemas";
import type { DeviceFeature, DeviceService } from "../devices/device-service.js";
import type { ComputerWakes } from "../identity/computer-wakes.js";
import { callerLineage, type AgentCaller, type ConnectionCaller } from "../mcp/agent-caller.js";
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
import type { PluginAuthority } from "./plugin-authority.js";
import type { PluginElicit } from "./plugin-service.js";

/**
 * Local plugins and an iPhone's own features as providers in the plugin tool namespace. Every
 * listing and call is read live for the current caller; nothing is cached, and a call goes only to
 * the computer its provider names. A provider's tools are always listed: what keeps an agent from
 * them now is one blocked marker, and an unreachable device is said by the call.
 */
type ProviderCall = PluginCaller & {
  execution: string;
  plugin: string;
  tool: string;
  version: string;
  input: PluginJson;
};
/** What a path names: a tool, or without one the whole plugin or iPhone feature. */
export interface NamedTool {
  readonly plugin: string;
  readonly name: string;
  readonly version: string;
  readonly tool?: RuledTool;
  /** The Home runs it, and only the engine could say whether it has this tool. */
  readonly unread?: true;
}
export interface HostProvidersOptions {
  readonly devices: Pick<DeviceService, "callFeature" | "deviceLink" | "features">;
  /** Asks the person, in the task that calls, for what macOS or iOS keeps off. */
  readonly needAsk?: () => Pick<DeviceNeedAsk, "ask" | "permission" | "refused"> | undefined;
  readonly servers: ServerPart;
  readonly wakes?: Pick<ComputerWakes, "wake" | "wakes">;
  readonly runFiles?: RunFilePort;
  readonly serverStore: PluginServerStore;
  readonly plugins: PluginStore;
  readonly authority: Pick<PluginAuthority, "caller" | "authorize"> &
    Partial<Pick<PluginAuthority, "direct" | "refusal">>;
}
export class HostProviders {
  readonly #options: HostProvidersOptions;
  constructor(options: HostProvidersOptions) {
    this.#options = options;
  }

  async providers(context: PluginCaller): Promise<PluginHostProvider[]> {
    const caller = this.#options.authority.caller(context.caller);
    if (!caller) return [];
    const [servers, features] = await Promise.all([
      this.#serverProviders(caller),
      this.#features(caller),
    ]);
    return [
      ...servers.map(({ provider }) => provider),
      ...features.map(featureProvider).sort((left, right) => left.id.localeCompare(right.id)),
    ];
  }

  /** The person-facing name of a provider this caller can see, for its Requests. */
  async name(context: PluginCaller, plugin: string): Promise<string | undefined> {
    const feature = deviceFeatureProvider(plugin);
    if (!feature && !plugin.startsWith("app_server_")) return undefined;
    const caller = this.#options.authority.caller(context.caller);
    if (!caller) return "Local tool";
    if (!feature) return (await this.#serverProviders(caller, plugin))[0]?.provider.name;
    return (await this.#features(caller, feature))[0]?.name ?? "Local tool";
  }

  #features(caller: AgentCaller, id?: DeviceThingId) {
    return this.#options.devices.features(
      caller.userId,
      callerLineage(caller)?.grant ?? null,
      caller.kind === "connection",
      id,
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
    input: ProviderCall,
    signal: AbortSignal,
    elicit: PluginElicit,
  ): Promise<HostToolResult> {
    const caller = this.#options.authority.caller(input.caller);
    if (
      !caller ||
      (caller.kind === "connection" && !this.#options.authority.direct?.(input.caller))
    )
      throw failure("Local tools are called only from a task or its programs.");
    const feature = deviceFeatureProvider(input.plugin);
    return feature
      ? this.#callFeature(input, caller, feature, signal, elicit)
      : this.#callServer(input, caller, signal, elicit);
  }

  /** The caller may still make this very call; read again in the transaction that hands it off. */
  async #authorize(
    { version: _version, ...input }: ProviderCall,
    tool: { readonly readOnly?: boolean | undefined },
    signal: AbortSignal,
    transaction?: Parameters<PluginAuthority["authorize"]>[2],
  ): Promise<boolean> {
    const permission = await this.#options.authority.authorize(
      { ...input, operation: "call", write: !tool.readOnly },
      signal,
      transaction,
    );
    const held = permission.grants?.[input.plugin];
    return (
      permission.allowed &&
      pluginDecision(permission, input.plugin, { name: input.tool, readOnly: !!tool.readOnly })
        .answer === "allow" &&
      held !== "off" &&
      (held !== "read-only" || !!tool.readOnly)
    );
  }

  async #callFeature(
    input: ProviderCall,
    caller: AgentCaller,
    id: DeviceThingId,
    signal: AbortSignal,
    elicit: PluginElicit,
    /** The person was already asked for what iOS kept off. */
    asked = false,
  ): Promise<HostToolResult> {
    const [feature] = await this.#features(caller, id);
    const found = feature?.operations.find(({ operation }) => operation.name === input.tool);
    if (!feature || !found || !sameTool(featureProvider(feature), input))
      return this.#gone(
        input,
        failure(
          `This iPhone has no tool ${input.tool} now; use ${caller.kind === "connection" ? "discover" : "plugin_search"} for current tools.`,
        ),
      );
    if (found.blocked) return { kind: "blocked", blocked: found.blocked };
    if (found.off && !asked && caller.kind !== "connection") {
      const kept = await this.#turnOnFeature(input, caller, feature, signal);
      return kept
        ? { kind: "blocked", blocked: kept }
        : this.#callFeature(input, caller, id, signal, elicit, true);
    }
    const args = toolArguments(input);
    const readOnly = found.operation.effect === "read";
    const direct = this.#options.authority.direct?.(input.caller);
    let changed = false;
    try {
      const result = await this.#options.devices.callFeature(
        caller.userId,
        id,
        input.tool,
        args,
        {
          run: caller.kind === "run" ? caller.claims : null,
          agentBindingId: direct?.operation.bindingId ?? caller.key,
          elicit,
          authorize: async () => {
            signal.throwIfAborted();
            changed = !(await this.#authorize(input, { readOnly }, signal));
            if (changed)
              throw failure("Local tool authority changed while waiting; the call was not sent.");
          },
        },
        signal,
      );
      return hostToolResult(result, feature.name, input.tool);
    } catch (error) {
      if (changed) return this.#gone(input, error, readOnly);
      return blockedCall(error, caller, readOnly);
    }
  }

  /** Asks the person, in the task, to turn a feature on where its iPhone is; null once it is on. */
  async #turnOnFeature(
    input: ProviderCall,
    caller: Exclude<AgentCaller, ConnectionCaller>,
    { subject, name }: DeviceFeature,
    signal: AbortSignal,
  ): Promise<Blocked | null> {
    const permission = deviceFeaturePermission[DeviceFeatureSchema.parse(subject.thing)];
    const ask = this.#options.needAsk?.();
    const needs = permission && (await ask?.permission(subject.deviceId, permission));
    if (!ask || !needs) return null;
    const answer = await ask.ask(caller, needs, {
      tool: input.tool,
      operationKey: input.execution,
      signal,
    });
    return answer.status === "ready"
      ? null
      : {
          code: permissionRequiredCode,
          message: answer.text,
          next:
            answer.status === "pending"
              ? "Call the tool again once the request is answered."
              : `Continue without ${name}.`,
        };
  }

  /**
   * The installed tool a path names, or the whole plugin when it names no tool, whatever the
   * person's setting says of it. No listing and no agent reads this: a call that nothing answered
   * asks it which setting to tell of.
   */
  async named(caller: AgentCaller, path: string): Promise<NamedTool | undefined> {
    const wanted = canonical(path);
    const within = (slug: string) => wanted === slug || wanted.startsWith(slug + ".");
    const at = (slug: string, tool: string) => canonical(localToolPath(slug, tool)) === wanted;
    const { items } = await this.#options.plugins.inventoryPage(caller.userId, {
      limit: pluginListLimit,
    });
    for (const plugin of items)
      for (const placement of plugin.server ? plugin.installations : []) {
        const { slug, name, version } = serverNames(plugin, placement);
        if (!within(slug)) continue;
        const named = { plugin: serverProvider(plugin, placement.installationId), name, version };
        if (wanted === slug) return named;
        const rows = await this.#options.serverStore.tools(caller.userId, placement.installationId);
        const row = rows.find((row) => at(slug, row.name));
        if (row)
          return {
            ...named,
            tool: {
              name: row.name,
              readOnly: integrationToolEffect(row.annotations) === "read",
            },
          };
        if (!plugin.sandbox) return undefined;
      }
    for (const { id, name, namespace, sandbox, version } of items) {
      const slug = sandbox && namespace ? pluginNamespace(namespace) : null;
      if (!slug || !within(slug)) continue;
      const named = { plugin: id, name, version: versionOf([id, version]) };
      if (wanted === slug) return named;
      const tool = { name: wanted.slice(slug.length + 1), readOnly: true };
      return { ...named, tool, unread: true };
    }
    const features = await this.#options.devices.features(
      caller.userId,
      null,
      false,
      undefined,
      true,
    );
    for (const { id, name, slug, version, tools } of features.map(featureProvider)) {
      if (!within(slug)) continue;
      if (wanted === slug) return { plugin: id, name, version };
      const tool = tools.find((tool) => at(slug, tool.name));
      return (
        tool && {
          plugin: id,
          name,
          version,
          tool: { name: tool.name, readOnly: tool.readOnly === true },
        }
      );
    }
    return undefined;
  }

  /** Nothing answers this call any more: the person's setting where one refuses it, else `missing`. */
  async #gone(input: ProviderCall, missing?: unknown, readOnly = true): Promise<HostToolResult> {
    const blocked = await this.#options.authority.refusal?.(input, input.plugin, {
      name: input.tool,
      readOnly,
    });
    if (!blocked && missing) throw missing;
    return { kind: "blocked", blocked: blocked ?? localToolGone };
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
            const { version } = placement;
            if (placement.accessRule === "refuse" || !placement.answers || version === null)
              return [];
            const providerId = serverProvider(item, placement.installationId);
            return !id || id === providerId ? [{ ...item, version, placement, providerId }] : [];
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
          const visible = (byPlugin.get(installationId) ?? []).filter((row) => {
            if (row.version !== plugin.version || row.generation !== generation) return false;
            const tool = {
              name: row.name,
              readOnly: integrationToolEffect(row.annotations) === "read",
            };
            const scope = grantedInstallation(lineage?.grant, installationId, tool);
            return scope && coversTool(scope, tool);
          });
          if (!visible.length) return [];
          const switched = `${computerId}:${plugin.serverKind === "app"}`;
          let ready = availability.get(switched);
          if (!ready) {
            // One that sleeps and that a call wakes is there, unless something else keeps agents off.
            const awake = this.#options.wakes?.wakes(computerId) === true;
            ready = servers.availability(computerId, plugin.serverKind!, undefined, awake).then(
              () => undefined,
              (error: unknown) => {
                if (error instanceof OpensteerError && error.code === "not_found") return null;
                const blocked = deviceAccessBlocked(error, caller.kind === "connection");
                if (blocked) return blocked;
                throw error;
              },
            );
            availability.set(switched, ready);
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
          const app = plugin.serverKind === "app";
          const detail = app
            ? undefined
            : lastError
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
          const { component, ...called } = serverNames(plugin, plugin.placement);
          const needs = this.#offInMacos(caller, plugin);
          const provider: PluginHostProvider = {
            id: providerId,
            ...called,
            place: `${installationId}:${computerId}`,
            ...(component ? { componentOf: pluginId } : {}),
            ...(blocked ? { blocked } : needs ? { needs } : {}),
            tools,
          };
          const files = new Map(
            visible.map(({ name, annotations }) => [name, localToolFiles(annotations)]),
          );
          const { deviceId } = plugin.placement;
          const { version } = plugin;
          return [{ provider, pluginId, installationId, version, generation, files, deviceId }];
        }),
      )
    ).flat();
  }

  /** What macOS keeps a plugin's app from on its Mac, and where the person turns it on. */
  #offInMacos(
    caller: AgentCaller,
    plugin: PluginInventoryItem & {
      readonly placement: PluginInventoryItem["installations"][number];
    },
  ): Blocked | undefined {
    const { deviceId, deviceName } = plugin.placement;
    const off = appPermissions(plugin.placement, true).flatMap(({ permission, state }) =>
      permissionIsOff(state) ? [devicePermissionLabel(permission)] : [],
    );
    if (!off.length) return undefined;
    const link =
      caller.kind === "connection" && deviceId && this.#options.devices.deviceLink(deviceId);
    return {
      code: permissionRequiredCode,
      message:
        `${plugin.name} is off in macOS on ${deviceName ?? "its Mac"}. It needs ${off.join(", ")}.`.slice(
          0,
          2_000,
        ),
      next:
        caller.kind !== "connection"
          ? callTurnsOn
          : link
            ? `Tell the person to turn it on at ${link}, then try again.`
            : `Tell the person to allow it for ${plugin.name} on that Mac, then try again.`,
    };
  }

  async #callServer(
    input: ProviderCall,
    caller: AgentCaller,
    signal: AbortSignal,
    elicit: PluginElicit,
    again = false,
    /** Its computer slept, and was woken for this call. */
    woken = false,
  ): Promise<HostToolResult> {
    const missing = () => hiddenTarget(commandNotFoundMessage, "not_found");
    const [entry] = await this.#serverProviders(caller, input.plugin);
    const tool = entry && sameTool(entry.provider, input);
    if (!entry || !tool) return this.#gone(input);
    const server = await this.#options.servers.generation(
      caller.userId,
      entry.installationId,
      entry.version,
    );
    // A version or a restart that came between these reads is looked at once more; nothing was sent.
    if (!server || server.generation !== entry.generation)
      return again
        ? this.#gone(input, undefined, tool.readOnly)
        : this.#callServer(input, caller, signal, elicit, true, woken);
    const args = toolArguments(input);
    const direct = this.#options.authority.direct?.(input.caller);
    const authorize: NonNullable<ToolCaller["authorizeAtHandoff"]> = async (tx) => {
      if (!(await this.#authorize(input, tool, signal, tx))) throw missing();
    };
    const run = caller.kind === "run" ? caller.claims : null;
    const move = entry.files.get(input.tool);
    const files = move && { port: this.#options.runFiles, move, arguments: args, run };
    const send = async () => {
      const route = files && routeToolFiles({ ...files, runnerId: server.runnerId, signal });
      const answer = this.#options.servers.mcp.call({
        server,
        name: input.tool,
        arguments: args,
        authorize,
        signal,
        caller: { run, elicit },
        subject: { kind: "binding", bindingId: direct?.operation.bindingId ?? caller.key },
        effect: tool.readOnly ? "read" : "write",
        files: route?.files,
      });
      return route ? route.deliver(answer) : answer;
    };
    const wakes = woken ? undefined : this.#options.wakes;
    const asleep = wakes?.wakes(server.runnerId) === true;
    try {
      if (entry.provider.blocked || asleep)
        await withPersonalTransaction(this.#options.serverStore.database, authorize);
      if (entry.provider.blocked) return { kind: "blocked", blocked: entry.provider.blocked };
      if (wakes && asleep) {
        if (files) movedFiles(files);
        const away = await wakes
          .wake({
            runnerId: server.runnerId,
            ownerId: caller.userId,
            here: () => this.#options.servers.settled(server),
            signal,
          })
          .catch((error: unknown) => {
            if (!signal.aborted) throw error;
            return "The call was stopped while its computer was waking. Nothing was sent.";
          });
        // Its server started again, and a person may have changed anything meanwhile.
        return away === null
          ? this.#callServer(input, caller, signal, elicit, false, true)
          : {
              kind: "blocked",
              blocked: {
                code: "computer_offline",
                message: away,
                next: "Other work can continue.",
              },
            };
      }
      const result = await send();
      const lacks = await this.#lacksPermission(input, caller, entry, server, result, signal);
      return lacks === "allowed-now"
        ? hostToolResult(await send(), entry.provider.name, input.tool)
        : (lacks ?? hostToolResult(result, entry.provider.name, input.tool));
    } catch (error) {
      if (answeredMcpError(error))
        return {
          kind: "blocked",
          blocked: {
            code: "bad_request",
            message: error.message.slice(0, 2_000),
            next: "Check the tool's input and try again.",
          },
        };
      // Refused right before it was handed over, so nothing was sent.
      if (error instanceof OpensteerError && error.code === "not_found")
        return this.#gone(input, undefined, tool.readOnly);
      return blockedCall(error, caller, !!tool.readOnly);
    }
  }

  /**
   * A Mac app that macOS keeps from something says so before it does anything. The task that called
   * asks the person and waits there; an agent in another app is given the page to pass on.
   */
  async #lacksPermission(
    input: ProviderCall,
    caller: AgentCaller,
    entry: {
      readonly provider: PluginHostProvider;
      readonly deviceId?: DeviceId | null | undefined;
    },
    server: ServerGeneration,
    result: ServerToolResult,
    signal: AbortSignal,
  ): Promise<HostToolResult | "allowed-now" | null> {
    const refusal = appRefusal(result);
    if (refusal?.code !== "permission-required" || server.descriptor.kind !== "app") return null;
    const { bundleId, name } = server.descriptor.launch;
    const { deviceId, provider } = entry;
    const blocked = (next: string): HostToolResult => ({
      kind: "blocked",
      blocked: {
        code: permissionRequiredCode,
        message: (refusal.message ?? `macOS keeps ${name} from this.`).slice(0, 2_000),
        next,
      },
    });
    const there = `Tell the person to allow it for ${provider.name} on that Mac, then try again.`;
    if (caller.kind === "connection") {
      const link = deviceId && this.#options.devices.deviceLink(deviceId);
      return blocked(link ? `Tell the person to turn it on at ${link}, then try again.` : there);
    }
    const ask = this.#options.needAsk?.();
    const needs =
      deviceId &&
      refusal.permission &&
      (await ask?.refused({
        code: permissionRequiredCode,
        machineId: deviceId,
        permission: refusal.permission,
        plugin: { bundleId, name },
      }));
    if (!ask || !needs) return blocked(there);
    const answer = await ask.ask(caller, needs, {
      tool: "plugin_call",
      operationKey: input.execution,
      signal,
    });
    if (answer.status !== "ready") return blocked(answer.text);
    await this.#options.servers.mcp.rest(server);
    return "allowed-now";
  }

  /** One tool of the server part a plugin's own page or program calls, where it is installed. */
  async ownerServerTool(
    owner: UserId,
    installationId: string,
    version: number,
    tool: string,
    subject: AuthoritySubject = { kind: "person" },
  ) {
    const { servers, serverStore } = this.#options;
    const row = (await serverStore.tools(owner, installationId)).find(
      (entry) => entry.version === version && entry.name === tool,
    );
    const server = row && (await servers.generation(owner, installationId, version));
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
}

/** What a plugin is called where it is installed. On several computers it has a name on each. */
function serverNames(
  plugin: PluginInventoryItem,
  { installationId, deviceName, generation, version }: PluginInventoryItem["installations"][number],
) {
  const several = plugin.installations.length > 1;
  const id = serverProvider(plugin, installationId);
  const component = plugin.sandbox && !several ? plugin.namespace : null;
  const name = several && deviceName ? `${plugin.name} on ${deviceName}` : plugin.name;
  return {
    component,
    name: name.slice(0, 240),
    slug: component || localNamespace(slugify(name), id),
    version: `dpl_${createHash("sha256")
      .update(JSON.stringify([id, version, generation]))
      .digest("hex")
      .slice(0, 32)}`,
  };
}

/** One of an iPhone's features as a plugin provider: its tools under one namespace. */
function featureProvider(feature: DeviceFeature): PluginHostProvider {
  const { subject, name, operations, blocked } = feature;
  const id = deviceFeatureProviderId(subject.id);
  const slug = localNamespace(slugify(`${subject.thing}-${subject.deviceName}`), id);
  const tools = operations.map(({ operation }) => ({
    name: operation.name,
    description: `${operation.title}. ${skillReference(operation.description)}`.slice(0, 2_000),
    inputSchema: JSON.parse(JSON.stringify(operation.inputSchema)),
    readOnly: operation.effect === "read",
  }));
  const toolBlockers = Object.fromEntries(
    operations.flatMap(({ operation, blocked: kept }) => (kept ? [[operation.name, kept]] : [])),
  );
  return {
    id,
    name: name.slice(0, 240),
    slug,
    version: `dpl_${createHash("sha256")
      .update(JSON.stringify([slug, tools]))
      .digest("hex")
      .slice(0, 32)}`,
    tools,
    ...(blocked ? { blocked } : {}),
    ...(Object.keys(toolBlockers).length ? { toolBlockers } : {}),
  };
}

/** The tool a call was allowed for, where the plugin still has it as it was then. */
function sameTool(provider: PluginHostProvider, { tool: name, version }: ProviderCall) {
  const tool = provider.tools.find((tool) => tool.name === name);
  return tool && localToolVersion(provider, tool) === version ? tool : undefined;
}

function toolArguments({ tool, input }: ProviderCall) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw failure(`${tool} takes an object of arguments.`);
  return input;
}

/** What a refused call says. An outcome nobody knows, and a fault of ours, stay errors. */
function blockedCall(error: unknown, caller: AgentCaller, readOnly: boolean): HostToolResult {
  if (
    error instanceof OperationOutcomeUnknown ||
    (error instanceof PluginServiceError && error.code === "tool")
  )
    throw error;
  const access = deviceAccessBlocked(error, caller.kind === "connection");
  if (access) return { kind: "blocked", blocked: access };
  const refusal = agentToolFailure(error, readOnly ? "read" : "write");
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
  if (result.isError) {
    const refusal = appRefusal(result);
    const wrong = refusal?.code === "invalid-arguments";
    return {
      kind: "blocked",
      blocked: {
        code: wrong ? "invalid_input" : "unavailable",
        message:
          (refusal?.message ?? text).slice(0, 2_000) || `${provider} could not complete ${tool}.`,
        next: wrong
          ? "Nothing changed. Correct the arguments and call it again."
          : "Continue without this tool and tell the person what the message says.",
      },
    };
  }
  if (result.structuredContent)
    return { kind: "value", value: JSON.parse(JSON.stringify(result.structuredContent)) };
  try {
    return { kind: "value", value: JSON.parse(text) as PluginJson };
  } catch {
    return { kind: "value", value: text };
  }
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
