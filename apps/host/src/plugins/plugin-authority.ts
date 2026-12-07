// Check current authority at admission and again at handover after a long wait.
// Setting changes never wait on plugin work. Work already handed over may finish.

import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { pluginOwnerId } from "./engine-protocol.js";
import {
  OpensteerError,
  AppIdSchema,
  agentGrantAccess,
  type AgentGrant,
  type AgentGrantPluginTarget,
  type UserId,
  type ThreadAccessMode,
  threadAccessModeAtMost,
} from "@opensteer/core";
import {
  executionDate,
  coveredPluginServers,
  runnerTransportGrantAccess,
  OpensteerStore,
  PluginAgentStore,
  PluginStore,
  pluginListLimit,
  TriggerStore,
  type DatabaseSchema,
  liveConnection,
  admitWorkflowStep,
  recordWorkflowStartFromExecution,
} from "@opensteer/database";
import type { Transaction } from "kysely";
import { callerLineage, type AgentCaller } from "../mcp/agent-caller.js";
import type { DirectOperationContext } from "../agent-sessions/agent-session-service.js";
import {
  pluginComputerStoppedMessage,
  pluginComputerStoppedReason,
  type PluginAuthorization,
  type PluginCaller,
} from "./engine-protocol.js";

const discovery = new Set([
  "catalogList",
  "catalogDetail",
  "resourcesRead",
  "list",
  "search",
  "describe",
  "resolveTools",
  "listApps",
  "listAccounts",
  "listTools",
  "searchableTools",
  "searchTools",
  "grant",
  "skills",
  "listSkills",
  "readSkill",
]);
const management = new Set([
  "install",
  "export",
  "activate",
  "remove",
  "resourcesUpdate",
  "resourcesStop",
]);
// What an agent caller may ask for besides discovery and management. Anything unlisted is the
// person's alone, so a new engine operation is refused until it is added here on purpose.
const execution = new Set([
  "call",
  "callTool",
  "execute",
  "resume",
  "answer",
  "cancel",
  "executions",
  "resumeInvocation",
  "resultAccess",
  "authorizeElicitation",
  "account-request",
  "subscribeEvent",
  "unsubscribeEvent",
  "findEventSubscription",
]);
export function pluginCaller(caller: AgentCaller): PluginCaller {
  const subject =
    caller.kind === "run"
      ? ["task", caller.thread.id]
      : caller.kind === "program"
        ? [caller.program.kind, caller.key]
        : ["connection", caller.connectionId];
  // Executions and their results belong to the lineage and grant revision that started them: a
  // narrowed or reconnected agent cannot resume or read work started under its earlier authority.
  const lineage = callerLineage(caller);
  return {
    caller: `agent:${JSON.stringify([
      caller.userId,
      ...subject,
      ...(lineage ? [lineage.agentConnectionId, lineage.revision] : []),
    ])}`,
    mode: caller.accessMode === "auto" || caller.accessMode === "full-access" ? "automatic" : "ask",
  };
}
export interface PluginSessionScope {
  readonly operation: DirectOperationContext;
  signal?: AbortSignal;
  readonly plugin: string;
  readonly version: string;
  readonly write: boolean;
  /** A program's calls, each its own listing: what is lent is read again for each. */
  readonly program?: boolean;
}
interface CallerScope {
  session?: PluginSessionScope;
  context: PluginCaller;
  caller: AgentCaller;
  execution?: string;
  plugins: Set<string>;
}

export class PluginAuthority {
  readonly #scope = new AsyncLocalStorage<CallerScope>();
  readonly #callers = new Map<string, CallerScope>();
  readonly #ownerCalls = new Map<string, { owner: UserId; pluginId: string; version: string }>();
  readonly options: {
    store: OpensteerStore;
    settings: PluginAgentStore;
    owner: () => Promise<UserId>;
    beforeAuthorize?: () => Promise<void>;
    computerStopped?: () => boolean;
  };
  constructor(options: PluginAuthority["options"]) {
    this.options = options;
  }
  async scoped<T>(
    caller: AgentCaller,
    work: () => Promise<T>,
    session?: PluginSessionScope,
  ): Promise<T> {
    const subject = pluginCaller(caller);
    const context = {
      ...subject,
      caller: `${subject.caller}:${session?.operation.operationId ?? randomUUID()}`,
    };
    if (session) {
      context.mode = "automatic";
      session.signal = session.operation.signal;
    }
    const scope: CallerScope = {
      context,
      caller,
      plugins: new Set(),
      ...(session ? { session } : {}),
    };
    this.#callers.set(context.caller, scope);
    try {
      return await this.#scope.run(scope, work);
    } finally {
      if (session) delete session.signal;
      if (!scope.execution) this.#callers.delete(context.caller);
    }
  }
  admit(caller: AgentCaller) {
    return this.#scope.getStore()?.context ?? pluginCaller(caller);
  }
  execution(id: string, key: string, live: boolean) {
    const scope = this.#callers.get(key);
    if (!scope) return;
    if (live) scope.execution = id;
    else this.#callers.delete(key);
  }
  transfer(key: string, caller: AgentCaller) {
    const scope = this.#callers.get(key);
    if (scope) scope.caller = caller;
  }
  executionsFor(plugin: string) {
    return [
      ...[...this.#callers.values()].flatMap(({ execution, plugins }) =>
        execution && plugins.has(plugin) ? [execution] : [],
      ),
      ...[...this.#ownerCalls].flatMap(([id, call]) => (call.pluginId === plugin ? [id] : [])),
    ];
  }
  pinOwnerCall(id: string, owner: UserId, pluginId: string, version: string) {
    this.#ownerCalls.set(id, { owner, pluginId, version });
  }
  endOwnerCall(id: string) {
    this.#ownerCalls.delete(id);
  }
  caller(key: string) {
    return this.#callers.get(key)?.caller;
  }
  session(key: string) {
    return this.#callers.get(key)?.session;
  }
  async currentMode(key: string): Promise<PluginCaller["mode"]> {
    const caller = this.caller(key);
    if (this.session(key)) return "automatic";
    if (!caller || caller.kind === "connection") return "ask";
    const mode = await this.#mode(this.options.store, caller).catch(() => null);
    return mode === "auto" || mode === "full-access" ? "automatic" : "ask";
  }
  /** The task's current mode, lowered to every mode in a connection lineage. */
  async #mode(store: OpensteerStore, caller: Exclude<AgentCaller, { kind: "connection" }>) {
    const thread = await store.getThreadForOwner(
      caller.kind === "run" ? caller.thread.id : caller.anchor.id,
      caller.userId,
    );
    if (!thread) return null;
    if (!caller.agentConnection) return thread.accessMode;
    return (
      await store.admitExecution({
        ownerUserId: caller.userId,
        subject: { kind: "binding", bindingId: caller.key },
      })
    ).mode;
  }
  /**
   * A selected grant reaches only the plugins and accounts it names, at the access it names;
   * anything else reads as Off. Rechecked from the live connection at every authorization.
   */
  async #grantCeiling(store: OpensteerStore, caller: AgentCaller, session?: PluginSessionScope) {
    const lineage = callerLineage(caller);
    if (!lineage) return null;
    const live = await store
      .admitExecution({
        ownerUserId: caller.userId,
        subject:
          caller.kind === "connection" && !session
            ? { kind: "connection", agentConnectionId: caller.connectionId }
            : { kind: "binding", bindingId: session?.operation.bindingId ?? caller.key },
      })
      .catch(() => undefined);
    // A changed revision is new authority: the call is refused, never reinterpreted.
    if (
      !live?.agentConnection ||
      live.agentConnection.grantRevision !== lineage.revision ||
      (session && !threadAccessModeAtMost(session.operation.mode, live.mode))
    )
      return undefined;
    const grant = live.agentConnection.grant;
    if (grant.scope === "everything") return null;
    return {
      // It may read the grant itself: it only narrows which apps the engine may list. A device
      // app is shown only as a provider, and providers are what the one rule lends (lentNow).
      visible: [
        ...grant.resources.flatMap((resource) => {
          if (resource.kind !== "plugin") return [];
          if (resource.target.kind === "installed") return [resource.target.pluginId];
          if (resource.target.kind === "device-account")
            return [`app_device_${resource.target.integrationConnectionId}`];
          return [];
        }),
        ...coveredPluginServers(grant).map(({ transportId }) => `app_server_${transportId}`),
      ],
      access(plugin: string) {
        return pluginAccess(grant, plugin);
      },
      /** The person's switch (Off or All) on each plugin, cut to what the grant holds. */
      async grants(settings: Readonly<Record<string, "all" | "off">>) {
        const installed = await store.database
          .selectFrom("plugins")
          .select("id")
          .where("ownerId", "=", caller.userId)
          .execute();
        return Object.fromEntries(
          [
            ...new Set([
              ...installed.map(({ id }) => id),
              ...this.visible,
              ...Object.keys(settings),
            ]),
          ].map((id) => {
            const access = this.access(id);
            const held = settings[id] ?? "all";
            return [
              id,
              access === null || held === "off" ? "off" : access === "read" ? "read-only" : held,
            ] as const;
          }),
        );
      },
    };
  }
  async authorize(
    input: PluginAuthorization,
    signal?: AbortSignal,
    handoff?: Transaction<DatabaseSchema>,
  ): Promise<import("./engine-protocol.js").PluginAuthorizationResult> {
    const scope = this.#callers.get(input.caller);
    if (
      scope &&
      input.execution &&
      scope.execution === input.execution &&
      input.plugin &&
      !discovery.has(input.operation)
    )
      scope.plugins.add(input.plugin);
    // The first authorization waits for the engine's execution report. At
    // dispatch we already have that report and only reread committed authority.
    const pinned = input.execution ? this.#ownerCalls.get(input.execution) : undefined;
    const owner = handoff ? (scope?.caller.userId ?? pinned?.owner) : await this.options.owner();
    if (!owner) return { allowed: false };
    const settingsStore = handoff ? new PluginAgentStore(handoff) : this.options.settings;
    if (input.operation === "cancel" && input.execution) {
      const execution = await settingsStore.execution(input.execution);
      return { allowed: execution?.ownerUserId === owner && execution.caller === input.caller };
    }
    if (input.execution && !handoff) await this.options.beforeAuthorize?.();
    signal?.throwIfAborted();
    // A server's tools are granted and called under its provider name beside the plugin's own.
    const plugins = new PluginStore(settingsStore.database);
    const named = input.plugin?.startsWith("app_server_") ? undefined : input.plugin;
    const [settings, inventory] = await Promise.all([
      settingsStore.settings(owner),
      plugins.inventoryPage(owner, {
        limit: pluginListLimit,
        ...(named ? { pluginIds: [named] } : {}),
      }),
    ]);
    const aliases = inventory.items.flatMap((row) => {
      const alias = `app_server_${row.transportId ?? row.id}`;
      return row.server && row.placement && (!input.plugin || named || alias === input.plugin)
        ? [{ id: row.id, alias, sandbox: row.sandbox }]
        : [];
    });
    const deployment = async (pluginId: string) =>
      (await plugins.activeSandbox(owner, pluginId))?.deploymentId;
    // The person's switch on each plugin; a read-only entry comes only from a grant or a session.
    let grants: Record<string, "all" | "read-only" | "off"> = Object.fromEntries(
      settings.flatMap((s) =>
        AppIdSchema.safeParse(s.pluginId).success
          ? [
              [s.pluginId, s.access],
              [`app_server_${s.pluginId}`, s.access],
            ]
          : [[s.pluginId, s.access]],
      ),
    );
    for (const { alias, id } of aliases) {
      const access = grants[id];
      if (access) grants[alias] = access;
    }
    const part = aliases.find((entry) => entry.id === input.plugin && entry.sandbox);
    const partDeployment = part && (await deployment(part.id));
    const serverComponent = part &&
      partDeployment && { id: part.alias, deployment: partDeployment };
    if (input.plugin && input.write && (grants[input.plugin] ?? "all") !== "all")
      return { allowed: false, grants };
    if (input.caller === pluginOwnerId) {
      if (pinned) {
        if (
          owner !== pinned.owner ||
          (input.plugin && input.plugin !== pinned.pluginId) ||
          (input.version && input.version !== pinned.version)
        )
          return { allowed: false };
        // The person's own call stands while the plugin is Off, so this read does not skip Off.
        const current = await plugins.get(owner, pinned.pluginId);
        if (current?.version?.sandbox?.deploymentId !== pinned.version) return { allowed: false };
      }
      const access = input.plugin ? (grants[input.plugin] ?? "all") : "all";
      if (
        (input.operation === "background" || input.operation === "webhook") &&
        this.options.computerStopped?.()
      )
        return { allowed: false, reason: pluginComputerStoppedReason };
      if (input.workflowRun && input.plugin) {
        // A run plugin code starts inside an agent's call or a schedule's firing runs under that
        // execution's admission; every step is admitted under its starter as they stand now.
        const database = settingsStore.database;
        if (input.execution)
          await recordWorkflowStartFromExecution(
            database,
            owner,
            input.plugin,
            input.workflowRun,
            input.execution,
          );
        if ((await admitWorkflowStep(database, owner, input.plugin, input.workflowRun)) !== "run")
          return { allowed: false, reason: "starter_changed" };
      }
      return {
        allowed:
          input.operation === "background" || input.operation === "personWorkflow"
            ? access === "all"
            : !["resolve", "page", "webhook"].includes(input.operation) || access !== "off",
        ...(input.operation === "background" ? { grants } : {}),
      };
    }
    const caller = scope?.caller;
    if (!caller || caller.userId !== owner) return { allowed: false };
    const store = handoff
      ? new OpensteerStore(handoff, {
          executionClock: { now: () => executionDate(this.options.store.database).getTime() },
        })
      : this.options.store;
    if (
      !discovery.has(input.operation) &&
      !management.has(input.operation) &&
      !execution.has(input.operation)
    )
      return { allowed: false };
    const session = scope?.session;
    const bound =
      session?.program &&
      aliases.find(
        (part) => part.alias === input.plugin && part.id === session.plugin && part.sandbox,
      );
    const boundComponent = bound && (await deployment(bound.id)) === session.version;
    if (
      session &&
      (session.signal?.aborted ||
        management.has(input.operation) ||
        (input.plugin && input.plugin !== session.plugin && !boundComponent) ||
        (input.write && !session.write) ||
        (input.version && input.version !== session.version && !boundComponent))
    )
      return { allowed: false };
    if (input.operation === "resourcesUpdate" && callerLineage(caller)) return { allowed: false };
    const ceiling = await this.#grantCeiling(store, caller, session);
    if (ceiling === undefined) return { allowed: false };
    if (ceiling) {
      if (management.has(input.operation)) return { allowed: false };
      if (input.plugin && input.operation !== "cancel") {
        const access = ceiling.access(input.plugin);
        if (access === null || (input.write && access !== "read-write")) return { allowed: false };
      }
      grants = await ceiling.grants(grants as Record<string, "all" | "off">);
    }
    // The apps a connection's grant holds for reading only: a write there is outside the grant,
    // and reads exactly as absent, never as the person's Read-only setting.
    const lineage = ceiling ? callerLineage(caller) : null;
    const readOnlyGrant = lineage
      ? Object.keys(grants).filter(
          (id) => grantHolds(lineage.grant, id, false) && !grantHolds(lineage.grant, id, true),
        )
      : [];
    if (caller.kind === "program" && input.operation !== "cancel") {
      const triggers = new TriggerStore(store.database);
      try {
        if (caller.program.kind === "trigger")
          await triggers.assertActiveExecutionBinding(caller.program);
        else await triggers.assertActiveWatchBinding(caller.program);
      } catch {
        return { allowed: false };
      }
    }
    // Integration discovery/calls already use the personal owner's task authority, including team-bound tasks.
    if (session) {
      if (session.write && (grants[session.plugin] ?? "all") !== "all") return { allowed: false };
      if (input.execution && input.execution !== scope?.execution) return { allowed: false };
      if (!session.write && (grants[session.plugin] ?? "all") === "all")
        grants[session.plugin] = "read-only";
    } else if (caller.kind !== "connection") {
      const mode = await this.#mode(store, caller).catch(() => null);
      if (!mode) return { allowed: false };
      if (
        input.mode === "automatic" &&
        !discovery.has(input.operation) &&
        mode !== "auto" &&
        mode !== "full-access"
      )
        return { allowed: false };
      const execution = input.execution
        ? await settingsStore.execution(input.execution)
        : undefined;
      if (
        input.execution &&
        (!execution ||
          execution.ownerUserId !== owner ||
          execution.caller !== input.caller ||
          execution.mode !== input.mode ||
          (caller.kind === "run" && execution.runId !== caller.claims.runId) ||
          ["completed", "cancelled", "expired", "interrupted", "failed"].includes(execution.state))
      )
        return { allowed: false };
      if (caller.kind === "run" && input.operation !== "cancel") {
        if (!execution?.handoff) {
          try {
            await store.assertActiveGrant(caller.claims);
          } catch {
            return { allowed: false };
          }
        }
      }
      if (management.has(input.operation) && (caller.kind !== "run" || mode !== "full-access"))
        return { allowed: false };
    } else {
      const live = await store.database
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", caller.connectionId)
        .where("userId", "=", owner)
        .where(liveConnection())
        .executeTakeFirst();
      if (!live || (!discovery.has(input.operation) && input.operation !== "resultAccess"))
        return { allowed: false };
    }
    if (
      input.plugin &&
      ((grants[input.plugin] === "off" &&
        !discovery.has(input.operation) &&
        !["cancel", "resourcesStop", "resourcesRead"].includes(input.operation)) ||
        (input.operation === "resourcesUpdate" && (grants[input.plugin] ?? "all") !== "all"))
    )
      return { allowed: false, grants };
    signal?.throwIfAborted();
    if (
      this.options.computerStopped?.() &&
      !discovery.has(input.operation) &&
      !["cancel", "resultAccess", "resourcesStop"].includes(input.operation)
    )
      return { allowed: false, reason: pluginComputerStoppedReason };
    return {
      allowed: true,
      grants,
      ...(readOnlyGrant.length ? { readOnlyGrant } : {}),
      ...(serverComponent ? { serverComponent } : {}),
      ...(caller.kind === "connection" ? { connected: true } : {}),
      ...(session
        ? {
            visible: [session.plugin],
            ...(!boundComponent ? { pinnedVersion: session.version } : {}),
          }
        : ceiling
          ? { visible: ceiling.visible }
          : {}),
    };
  }
  async canReadResult(context: PluginCaller, mode: ThreadAccessMode) {
    const caller = this.caller(context.caller);
    if (!caller || !(await this.authorize({ ...context, operation: "resultAccess" })).allowed)
      return false;
    const current =
      caller.kind === "connection"
        ? ((
            await this.options.store
              .admitExecution({
                ownerUserId: caller.userId,
                subject: { kind: "connection", agentConnectionId: caller.connectionId },
              })
              .catch(() => null)
          )?.mode ?? null)
        : await this.#mode(this.options.store, caller).catch(() => null);
    return current !== null && threadAccessModeAtMost(mode, current);
  }
  /** Recheck at the synchronous submission boundary after the caller was authorized. */
  assertCallComputerRunning(): void {
    if (this.options.computerStopped?.()) throw stoppedComputer();
  }

  async assert(context: PluginCaller, operation: string, plugin?: string, execution?: string) {
    const result = await this.authorize({
      ...context,
      operation,
      ...(plugin ? { plugin } : {}),
      ...(execution ? { execution } : {}),
    });
    if (result.reason === pluginComputerStoppedReason) throw stoppedComputer();
    if (!result.allowed)
      throw new OpensteerError({
        code: "forbidden",
        message: "Plugin operation is unavailable to this caller.",
        next: "Continue with the access currently available; the person controls plugin access.",
      });
  }
}

function stoppedComputer(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    reason: "computer-stopped",
    message: pluginComputerStoppedMessage,
    retryable: true,
  });
}

/** The grant identity of an engine app id: a local server, a device account, or a plugin. */
/**
 * Whether a connection's grant holds an app for this use (a read, or a write): the one check
 * plugin_call admits a call by and every listing leaves out what it does not hold by.
 */
export function grantHolds(grant: AgentGrant, plugin: string, write: boolean): boolean {
  const access = pluginAccess(grant, plugin);
  return access !== null && (!write || access === "read-write");
}

function pluginAccess(grant: AgentGrant, plugin: string) {
  if (plugin.startsWith("app_server_"))
    return runnerTransportGrantAccess(grant, plugin.slice("app_server_".length));
  return agentGrantAccess(grant, { kind: "plugin", target: pluginGrantTarget(plugin) });
}

export function pluginGrantTarget(plugin: string): AgentGrantPluginTarget {
  if (plugin.startsWith("app_device_"))
    return { kind: "device-account", integrationConnectionId: plugin.slice("app_device_".length) };
  return { kind: "installed", pluginId: plugin };
}
