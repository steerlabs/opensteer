import { serverProvider } from "./server-provider.js";
import type { AccessAsk } from "../access/access-ask.js";
// Check current authority at admission and again at handover after a long wait.
// Setting changes never wait on plugin work. Work already handed over may finish.

import { pluginDecision, pluginAskMessage, pluginAccessTarget } from "./plugin-permission.js";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { pluginOwnerId } from "./engine-protocol.js";
import {
  hiddenTarget,
  OpensteerError,
  AppIdSchema,
  agentGrantAccess,
  allTools,
  decideAccess,
  type PluginAccountAccess,
  type AccessRule,
  intersectAccountAccess,
  type AgentGrant,
  type AgentGrantPluginTarget,
  type UserId,
  type ThreadId,
  type ThreadAccessMode,
  threadAccessModeAtMost,
  operationReview,
} from "@opensteer/core";
import {
  executionDate,
  effectivePluginRule,
  installationRule,
  type PluginInstallation,
  coveredPluginServers,
  runnerTransportGrantAccess,
  OpensteerStore,
  PluginAgentStore,
  PluginStore,
  pluginListLimit,
  TriggerStore,
  type DatabaseSchema,
  executePrepared,
  liveConnection,
  admitWorkflowStep,
  admitExecution,
  authorizeTarget,
  currentTaskMode,
  pluginOn,
  commandNotFoundMessage,
  type AuthoritySubject,
  type PluginExecutionRecord,
} from "@opensteer/database";
import type { Kysely, Transaction } from "kysely";
import { callerLineage, type AgentCaller } from "../mcp/agent-caller.js";
import type { DirectOperationContext } from "../agent-work/agent-work-service.js";
import {
  pluginComputerStoppedMessage,
  pluginComputerStoppedReason,
  pluginTargetUnavailableReason,
  type PluginAuthorization,
  type PluginCaller,
} from "./engine-protocol.js";

/** The engine receives just the reachable user links and both ceilings on each one. */
export function pluginAccountLimits(
  settings: Awaited<ReturnType<PluginAgentStore["settings"]>>,
  grant?: AgentGrant,
  aliases: readonly { id: string; alias: string; installation?: PluginInstallation }[] = [],
) {
  const limits = new Map<string, PluginAccountAccess>();
  const rules = new Map<string, AccessRule>();
  const given = new Map<string, string[]>();
  const askAccounts = new Map<string, PluginAccountAccess>();
  for (const row of settings) {
    const id = row.pluginId;
    rules.set(id, effectivePluginRule(row));
    if (!row.linkedAccounts) continue;
    const allowed: PluginAccountAccess = [];
    const ask: PluginAccountAccess = [];
    for (const accountId of row.linkedAccounts) {
      const rule = effectivePluginRule(row, accountId);
      const { answer } = decideAccess({ rule, given: allTools });
      if (answer === "refuse") continue;
      (answer === "ask" ? ask : allowed).push({
        accountId,
        access: rule.tools.kind === "readOnly" ? "read" : "read-write",
        ...(rule.tools.kind === "selected" ? { tools: rule.tools.names } : {}),
      });
    }
    limits.set(id, allowed);
    if (ask.length) askAccounts.set(id, ask);
  }
  for (const { id, alias, installation } of aliases) {
    const rule = rules.get(id);
    if (installation)
      rules.set(
        alias,
        installationRule(rule ?? { decision: "allow", tools: allTools }, installation),
      );
    else if (rule && !rules.has(alias)) rules.set(alias, rule);
  }
  if (grant?.scope === "selected") {
    for (const resource of grant.resources) {
      if (resource.kind !== "plugin") continue;
      const id =
        resource.target.kind === "installed"
          ? resource.target.pluginId
          : `app_device_${resource.target.integrationConnectionId}`;
      if (resource.tools) given.set(id, resource.tools);
      if (resource.accounts) {
        limits.set(id, intersectAccountAccess(limits.get(id), resource.accounts)!);
        const ask = askAccounts.get(id);
        if (ask) askAccounts.set(id, intersectAccountAccess(ask, resource.accounts)!);
      }
    }
    for (const server of coveredPluginServers(grant))
      if (server.tools) given.set(`app_server_${server.transportId}`, server.tools);
  }
  return {
    ...(limits.size ? { accountAccess: Object.fromEntries(limits) } : {}),
    ...(askAccounts.size ? { askAccounts: Object.fromEntries(askAccounts) } : {}),
    ...(rules.size ? { rules: Object.fromEntries(rules) } : {}),
    ...(given.size ? { givenTools: Object.fromEntries(given) } : {}),
  };
}

function missingAuthority(error: unknown) {
  if (error instanceof OpensteerError && ["forbidden", "not_found"].includes(error.code))
    return null;
  throw error;
}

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
    mode: operationReview(caller.accessMode, "write", "task") === "ask" ? "ask" : "automatic",
  };
}
export interface PluginDirectScope {
  readonly operation: DirectOperationContext;
  signal?: AbortSignal;
  readonly plugin: string;
  readonly version: string;
  readonly write: boolean;
  /** A program's calls, each its own listing: what is lent is read again for each. */
  readonly program?: boolean;
}
interface CallerScope {
  direct?: PluginDirectScope;
  context: PluginCaller;
  caller: AgentCaller;
  execution?: string;
  plugins: Set<string>;
  readonly toolDepth: number;
}

const maxPluginToolDepth = 8;

type Db = Kysely<DatabaseSchema>;
type InvocationOrigin =
  | { readonly kind: "execution" | "schedule"; readonly id: string }
  | { readonly kind: "workflow"; readonly id: string };

export interface PluginInvocationAuthority {
  readonly context: PluginCaller;
  readonly subject: AuthoritySubject;
  readonly origin: InvocationOrigin;
  readonly threadId: ThreadId | null;
  readonly connectionId: string | null;
  readonly grantRevision: number | null;
  readonly accessMode: ThreadAccessMode;
  readonly write: boolean;
}
const invocationMissing = () => hiddenTarget(commandNotFoundMessage, "not_found");

export class PluginAuthority {
  readonly #scope = new AsyncLocalStorage<CallerScope>();
  readonly #toolDepth = new AsyncLocalStorage<number>();
  readonly #callers = new Map<string, CallerScope>();
  readonly #ownerCalls = new Map<
    string,
    {
      owner: UserId;
      pluginId: string;
      version: string;
      toolDepth: number;
      principal?: PluginInvocationAuthority;
    }
  >();
  readonly options: {
    store: OpensteerStore;
    settings: PluginAgentStore;
    owner: () => Promise<UserId>;
    beforeAuthorize?: () => Promise<void>;
    access?: () => AccessAsk;
    computerStopped?: () => boolean;
  };
  constructor(options: PluginAuthority["options"]) {
    this.options = options;
  }
  async scoped<T>(
    caller: AgentCaller,
    work: () => Promise<T>,
    direct?: PluginDirectScope,
  ): Promise<T> {
    const subject = pluginCaller(caller);
    const context = {
      ...subject,
      caller: `${subject.caller}:${direct?.operation.operationId ?? randomUUID()}`,
    };
    if (direct) {
      context.mode = "automatic";
      direct.signal = direct.operation.signal;
    }
    const scope: CallerScope = {
      context,
      caller,
      plugins: new Set(),
      toolDepth: this.#toolDepth.getStore() ?? 0,
      ...(direct ? { direct } : {}),
    };
    this.#callers.set(context.caller, scope);
    try {
      return await this.#scope.run(scope, work);
    } finally {
      if (direct) delete direct.signal;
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
  restore(row: PluginExecutionRecord, caller: AgentCaller) {
    if (caller.kind === "connection" || !row.threadId || this.#callers.has(row.caller)) return;
    this.#callers.set(row.caller, {
      context: { caller: row.caller, mode: row.mode },
      caller,
      execution: row.id,
      plugins: new Set(),
      toolDepth: 0,
    });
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
  pinOwnerCall(
    id: string,
    owner: UserId,
    pluginId: string,
    version: string,
    principal?: PluginInvocationAuthority,
  ) {
    this.#ownerCalls.set(id, {
      owner,
      pluginId,
      version,
      toolDepth: this.#toolDepth.getStore() ?? 0,
      ...(principal ? { principal } : {}),
    });
  }

  /** The engine sends the invocation's execution ID back with each tool call. */
  async withToolCall<T>(
    executionId: string | undefined,
    caller: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const ownerCall = executionId ? this.#ownerCalls.get(executionId) : undefined;
    const scope = caller ? this.#callers.get(caller) : undefined;
    const depth = ownerCall?.toolDepth ?? scope?.toolDepth ?? 0;
    if (depth >= maxPluginToolDepth)
      throw new OpensteerError({
        code: "resource_exhausted",
        reason: "plugin-tool-depth-limit",
        message: "This plugin's tool calls are nested too deeply.",
      });
    return this.#toolDepth.run(depth + 1, run);
  }

  /** The caller a sandbox invocation already runs under. An own call inherits its parent's cut. */
  async invocation(
    owner: UserId,
    pluginId: string,
    source: { execution?: PluginExecutionRecord; executionId?: string; workflowRun?: string },
  ): Promise<PluginInvocationAuthority | undefined> {
    const row = source.execution;
    if (row) {
      const pinned = this.#ownerCalls.get(row.id);
      if (pinned) return pinned.principal;
      if (row.caller === pluginOwnerId) return undefined;
      const scope = this.#callers.get(row.caller);
      const bindingId = scope?.direct?.operation.bindingId ?? scope?.caller.key;
      if (!row.admittedAccessMode || (!bindingId && !row.scheduledRunId)) throw invocationMissing();
      return {
        context: { caller: row.caller, mode: row.mode },
        subject: bindingId
          ? { kind: "binding", bindingId }
          : row.connectionId
            ? { kind: "connection", agentConnectionId: row.connectionId }
            : { kind: "person" },
        origin: { kind: row.scheduledRunId ? "schedule" : "execution", id: row.id },
        threadId: row.threadId,
        connectionId: row.connectionId,
        grantRevision: row.admittedGrantRevision,
        accessMode: row.admittedAccessMode,
        write: scope?.direct?.write ?? true,
      };
    }
    if (source.executionId) {
      const transient = this.#ownerCalls.get(source.executionId);
      if (transient?.owner !== owner || transient.pluginId !== pluginId) throw invocationMissing();
      return transient.principal;
    }
    if (!source.workflowRun) return undefined;
    const starter = await admitWorkflowStep(
      this.options.store.database,
      owner,
      pluginId,
      source.workflowRun,
    );
    if (!starter.execution) throw invocationMissing();
    const { execution, threadId, mode } = starter;
    if (!execution.agentConnection && !threadId) return undefined;
    return {
      context: { caller: `workflow:${source.workflowRun}`, mode: "automatic" },
      subject: execution.subject,
      origin: { kind: "workflow", id: source.workflowRun },
      threadId,
      connectionId: execution.agentConnection?.agentConnectionId ?? null,
      grantRevision: execution.agentConnection?.grantRevision ?? null,
      accessMode: mode,
      write: true,
    };
  }

  /** Every inherited call is readmitted for its own effect, including immediately at handoff. */
  async admitOwnTool(
    owner: UserId,
    plugin: string,
    principal: PluginInvocationAuthority,
    write: boolean,
    database: Db = this.options.store.database,
    signal?: AbortSignal,
    tool?: string,
  ): Promise<AgentGrant | undefined> {
    if ((write && !principal.write) || this.options.computerStopped?.()) throw invocationMissing();
    if (database.isTransaction && principal.connectionId) {
      await database
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", principal.connectionId)
        .forShare()
        .executeTakeFirst();
    }
    if (!(await pluginOn(database, owner, plugin))) throw invocationMissing();
    const { origin } = principal;
    if (origin.kind !== "workflow") {
      const running = await database
        .selectFrom("pluginExecutions")
        .select("id")
        .where("id", "=", origin.id)
        .where("ownerUserId", "=", owner)
        .where("state", "=", "running")
        .where("engineUnsent", "is", null)
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (!running) throw invocationMissing();
    }
    const current =
      origin.kind === "workflow"
        ? (await admitWorkflowStep(database, owner, plugin, origin.id)).execution
        : await admitExecution(database, { ownerUserId: owner, subject: principal.subject }).catch(
            missingAuthority,
          );
    const access =
      current &&
      authorizeTarget(current, { kind: "plugin", target: { kind: "installed", pluginId: plugin } });
    if (
      !current ||
      !access ||
      (write && access !== "read-write") ||
      (current.agentConnection?.grantRevision ?? null) !== principal.grantRevision ||
      !threadAccessModeAtMost(principal.accessMode, current.mode)
    )
      throw invocationMissing();
    if (origin.kind === "schedule" && principal.threadId) {
      const taskMode = await currentTaskMode(database, owner, principal.threadId);
      if (taskMode && !threadAccessModeAtMost(principal.accessMode, taskMode))
        throw invocationMissing();
    }
    if (tool) {
      const limits = pluginAccountLimits(
        await new PluginAgentStore(database).settings(owner),
        current.agentConnection?.grant,
      );
      if (
        pluginDecision({ allowed: true, ...limits }, plugin, { name: tool, readOnly: !write })
          .answer !== "allow"
      )
        throw invocationMissing();
    }
    if (origin.kind === "execution") {
      const permission = await this.authorize(
        { ...principal.context, operation: "call", plugin, execution: origin.id, write, tool },
        signal,
        database.isTransaction ? (database as Transaction<DatabaseSchema>) : undefined,
      );
      if (!permission.allowed) throw invocationMissing();
    }
    signal?.throwIfAborted();
    return current.agentConnection?.grant;
  }
  endOwnerCall(id: string) {
    this.#ownerCalls.delete(id);
  }
  caller(key: string) {
    return this.#callers.get(key)?.caller;
  }
  direct(key: string) {
    return this.#callers.get(key)?.direct;
  }
  async modeStillAllows(key: string, admitted: ThreadAccessMode | null) {
    const caller = this.caller(key);
    if (this.direct(key)) return true;
    if (!caller || caller.kind === "connection" || !admitted) return false;
    const mode = await this.#mode(this.options.store, caller).catch(() => null);
    return !!mode && threadAccessModeAtMost(admitted, mode);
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
  async #grantCeiling(store: OpensteerStore, caller: AgentCaller, direct?: PluginDirectScope) {
    const lineage = callerLineage(caller);
    if (!lineage) return null;
    const live = await store
      .admitExecution({
        ownerUserId: caller.userId,
        subject:
          caller.kind === "connection" && !direct
            ? { kind: "connection", agentConnectionId: caller.connectionId }
            : { kind: "binding", bindingId: direct?.operation.bindingId ?? caller.key },
      })
      .catch(() => undefined);
    // A changed revision is new authority: the call is refused, never reinterpreted.
    if (
      !live?.agentConnection ||
      live.agentConnection.grantRevision !== lineage.revision ||
      (direct && !threadAccessModeAtMost(direct.operation.mode, live.mode))
    )
      return undefined;
    const grant = live.agentConnection.grant;
    if (grant.scope === "everything") return null;
    return {
      grant,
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
  /** Discovery uses the same live, parent-intersected grant as a tool call. */
  async listingGrant(caller: AgentCaller) {
    const ceiling = await this.#grantCeiling(this.options.store, caller);
    if (ceiling === undefined) throw invocationMissing();
    return ceiling?.grant;
  }
  async authorize(
    input: PluginAuthorization,
    signal?: AbortSignal,
    handoff?: Transaction<DatabaseSchema>,
  ): Promise<import("./engine-protocol.js").PluginAuthorizationResult> {
    let decision = await this.#decide(input, signal, handoff);
    // Ask first reads as Off to the engine. A program's own tool call still asks, below.
    const asking = !decision.allowed && decision.reason === "plugin-ask";
    if (
      !input.plugin ||
      (!decision.allowed && !asking) ||
      input.operation === "cancel" ||
      discovery.has(input.operation) ||
      input.operation === "resourcesStop"
    )
      return decision;
    // A workflow or webhook has no tool name. It cannot satisfy a specific selection.
    const tool =
      input.write !== undefined &&
      (input.tool || input.userAccounts || input.operation === "resultAccess")
        ? { name: input.tool ?? "", readOnly: !input.write }
        : undefined;
    // Before resolution a call is checked again with its live kind. Old results with no
    // recorded tool cannot prove membership in a specific selection.
    if (
      !input.tool &&
      input.operation === "resultAccess" &&
      decision.accountAccess?.[input.plugin]?.some((row) => row.tools)
    )
      return { allowed: false };
    // A program can discover a tool after it starts. Hold this callback before it receives
    // accounts or hands anything over, so earlier calls in the same execution never repeat.
    const scope = this.#callers.get(input.caller);
    if (
      !handoff &&
      input.operation === "callTool" &&
      input.execution &&
      scope?.execution === input.execution &&
      scope.caller.kind !== "connection" &&
      tool &&
      input.userAccounts === undefined &&
      this.options.access &&
      (asking ||
        input.plugin.startsWith("app_device_") ||
        // An account nobody named is asked about only once the engine finds the tool needs it.
        decision.askAccounts?.[input.plugin]?.some(
          (row) => row.accountId === input.requestedAccountId,
        ) ||
        pluginDecision(decision, input.plugin, tool).answer === "ask")
    ) {
      const access = this.options.access();
      const plugin = input.plugin;
      const links = asking
        ? ((await this.options.settings.settings(scope.caller.userId)).find(
            (row) => row.pluginId === plugin,
          )?.linkedAccounts ?? [])
        : [
            ...(decision.accountAccess?.[plugin] ?? []),
            ...(decision.askAccounts?.[plugin] ?? []),
          ].map((r) => r.accountId);
      let target: Awaited<ReturnType<typeof pluginAccessTarget>>;
      try {
        target = await pluginAccessTarget(
          access,
          scope.caller,
          input.plugin,
          tool,
          { accountId: input.requestedAccountId },
          links,
        );
      } catch (error) {
        // Several accounts ask and the call named none: the program is told to name one.
        if (!(error instanceof OpensteerError) || error.code !== "bad_request") throw error;
        return { ...decision, allowed: false, reason: "plugin-ask", accessNext: error.message };
      }
      if (target && (await access.decision(scope.caller, target, tool)).answer === "ask") {
        const waiting = await access.ask(scope.caller, target, {
          tool,
          callKey: input.execution,
          signal,
        });
        if (waiting)
          return { ...decision, allowed: false, reason: "plugin-ask", accessNext: waiting.next };
        decision = await this.#decide(input, signal);
      }
    }
    if (!decision.allowed) return decision;
    const { answer } = pluginDecision(decision, input.plugin, tool, input.userAccounts);
    if (answer === "refuse")
      return { ...decision, allowed: false, reason: pluginTargetUnavailableReason };
    if (answer === "ask") return { ...decision, allowed: false, reason: "plugin-ask" };
    return decision;
  }
  async #decide(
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
    if (pinned?.principal && input.operation !== "cancel") {
      const { principal, pluginId, version } = pinned;
      if (
        input.caller !== principal.context.caller ||
        input.mode !== principal.context.mode ||
        (input.plugin && input.plugin !== pluginId) ||
        (input.version && input.version !== version) ||
        (!discovery.has(input.operation) && !execution.has(input.operation))
      )
        return { allowed: false };
      try {
        const grant = await this.admitOwnTool(
          owner,
          pluginId,
          principal,
          input.write === true,
          settingsStore.database,
          signal,
        );
        if (
          (await new PluginStore(settingsStore.database).activeSandbox(owner, pluginId))
            ?.deploymentId !== version
        )
          return { allowed: false };
        return {
          allowed: true,
          visible: [pluginId],
          pinnedVersion: version,
          ...pluginAccountLimits(await settingsStore.settings(owner), grant),
          grants: { [pluginId]: principal.write ? "all" : "read-only" },
          ...(principal.connectionId ? { connected: true as const } : {}),
        };
      } catch (error) {
        if (error instanceof OpensteerError && error.code === "not_found")
          return { allowed: false };
        throw error;
      }
    }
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
      return row.installations.flatMap((installation) => {
        const { installationId } = installation;
        const alias = serverProvider(row, installationId);
        return row.server && (!input.plugin || named || alias === input.plugin)
          ? [{ id: row.id, alias, sandbox: row.sandbox, installation }]
          : [];
      });
    });
    const deployment = async (pluginId: string) =>
      (await plugins.activeSandbox(owner, pluginId))?.deploymentId;
    // The person's switch on each plugin; a read-only entry comes only from a grant or an agent's direct work.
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
    for (const { alias, id, installation } of aliases) {
      const rule = installationRule(
        settings.find((row) => row.pluginId === id) ?? { decision: "allow", tools: allTools },
        installation,
      );
      const access =
        rule.decision === "refuse" ? "off" : rule.decision === "allow" ? "all" : grants[id];
      if (access) grants[alias] = access;
    }
    const part = aliases.find((entry) => entry.id === input.plugin && entry.sandbox);
    const partDeployment = part && (await deployment(part.id));
    const serverComponent = part &&
      partDeployment && { id: part.alias, deployment: partDeployment };
    const settingId = aliases.find((part) => part.alias === input.plugin)?.id ?? input.plugin;
    const ask = settings.some(
      (row) => row.pluginId === settingId && row.decision === "ask" && row.access === "off",
    );
    const denied = { allowed: false, grants, ...(ask ? { reason: "plugin-ask" as const } : {}) };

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
      let grant: AgentGrant | undefined;
      let agent = false;
      if (input.schedule && input.plugin) {
        // The name is available before the engine resolves the schedule's declaration.
        // At firing, the admitted execution below checks the actual accounts again.
        const { name, enabler } = input.schedule;
        const saved = enabler
          ? undefined
          : await settingsStore.database
              .selectFrom("pluginScheduleAuthority")
              .select(["enablerConnectionId", "enablerThreadId"])
              .where("pluginId", "=", input.plugin)
              .where("scheduleName", "=", name)
              .executeTakeFirst();
        const subject =
          enabler ??
          (saved?.enablerConnectionId
            ? { kind: "connection" as const, agentConnectionId: saved.enablerConnectionId }
            : { kind: "person" as const });
        agent = subject.kind !== "person" || !!saved?.enablerThreadId;
        if (subject.kind !== "person") {
          const live = await admitExecution(settingsStore.database, {
            ownerUserId: owner,
            subject: subject as AuthoritySubject,
          }).catch(missingAuthority);
          if (!live) return { allowed: false };
          grant = live.agentConnection?.grant;
          if (grant && !grantHolds(grant, input.plugin, true)) return { allowed: false };
        }
      } else if (input.workflowRun && input.plugin) {
        const step = await admitWorkflowStep(
          settingsStore.database,
          owner,
          input.plugin,
          input.workflowRun,
        );
        if (!step.execution) return { allowed: false, reason: step.reason };
        grant = step.execution.agentConnection?.grant;
        agent = !!grant || !!step.threadId;
      } else if (input.scheduledExecution && input.plugin) {
        const record = await settingsStore.execution(input.scheduledExecution);
        if (!record?.scheduledRunId || record.ownerUserId !== owner || record.state !== "running")
          return { allowed: false };
        const principal = await this.invocation(owner, input.plugin, { execution: record });
        agent = !!principal;
        if (principal)
          grant = await this.admitOwnTool(
            owner,
            input.plugin,
            principal,
            true,
            settingsStore.database,
            signal,
          );
      }
      // The person's schedule keeps its links while off. Firing is authorized separately.
      if (input.operation === "resolve" && input.schedule && !agent && access === "off")
        return { allowed: true };
      return {
        allowed:
          input.operation === "background" || input.operation === "personWorkflow"
            ? access === "all"
            : !["resolve", "page", "webhook"].includes(input.operation) || access !== "off",
        ...(input.operation === "background" ? { grants } : {}),
        ...(ask ? { reason: "plugin-ask" as const } : {}),
        ...(agent ||
        input.operation === "background" ||
        input.operation === "webhook" ||
        input.operation === "personWorkflow" ||
        input.schedule
          ? pluginAccountLimits(settings, grant, aliases)
          : {}),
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
    const direct = scope?.direct;
    const bound =
      direct?.program &&
      aliases.find(
        (part) => part.alias === input.plugin && part.id === direct.plugin && part.sandbox,
      );
    const boundComponent = bound && (await deployment(bound.id)) === direct.version;
    if (
      direct &&
      (direct.signal?.aborted ||
        management.has(input.operation) ||
        (input.plugin && input.plugin !== direct.plugin && !boundComponent) ||
        (input.write && !direct.write) ||
        (input.version && input.version !== direct.version && !boundComponent))
    )
      return { allowed: false };
    if (input.operation === "resourcesUpdate" && callerLineage(caller)) return { allowed: false };
    const ceiling = await this.#grantCeiling(store, caller, direct);
    if (ceiling === undefined) return { allowed: false };
    if (ceiling) {
      if (management.has(input.operation)) return { allowed: false };
      if (input.plugin && input.operation !== "cancel") {
        const access = ceiling.access(input.plugin);
        if (access === null) return { allowed: false, reason: pluginTargetUnavailableReason };
        if (input.write && access !== "read-write")
          return { allowed: false, reason: pluginTargetUnavailableReason };
      }
      grants = await ceiling.grants(grants as Record<string, "all" | "off">);
    }
    // The apps a connection's grant holds for reading only: a write there is outside the grant,
    // and reads exactly as absent, never as the person's Read-only setting.
    const readOnlyGrant = ceiling
      ? Object.keys(grants).filter(
          (id) => grantHolds(ceiling.grant, id, false) && !grantHolds(ceiling.grant, id, true),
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
    if (direct) {
      if (direct.write && (grants[direct.plugin] ?? "all") !== "all") return denied;
      if (input.execution && input.execution !== scope?.execution) return { allowed: false };
      if (!direct.write && (grants[direct.plugin] ?? "all") === "all")
        grants[direct.plugin] = "read-only";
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
          (execution.admittedAccessMode &&
            !threadAccessModeAtMost(execution.admittedAccessMode, mode)) ||
          (caller.kind === "run" && execution.runId !== caller.claims.runId) ||
          ["completed", "cancelled", "expired", "interrupted", "failed"].includes(execution.state))
      )
        return { allowed: false, reason: pluginTargetUnavailableReason };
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
      const {
        rows: [live],
      } = await executePrepared(
        store.database,
        store.database
          .selectFrom("agentConnections")
          .select("id")
          .where("id", "=", caller.connectionId)
          .where("userId", "=", owner)
          .where(liveConnection()),
      );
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
      return denied;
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
      ...pluginAccountLimits(settings, ceiling?.grant, aliases),
      ...(readOnlyGrant.length ? { readOnlyGrant } : {}),
      ...(serverComponent ? { serverComponent } : {}),
      ...(caller.kind === "connection" ? { connected: true } : {}),
      ...(direct
        ? {
            visible: bound && boundComponent ? [direct.plugin, bound.alias] : [direct.plugin],
            ...(!boundComponent ? { pinnedVersion: direct.version } : {}),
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
    if (result.reason === pluginTargetUnavailableReason)
      throw hiddenTarget("Plugin operation is unavailable to this caller.", "forbidden");
    if (!result.allowed)
      throw new OpensteerError({
        code: "forbidden",
        message:
          result.reason === "plugin-ask"
            ? pluginAskMessage
            : "Plugin operation is unavailable to this caller.",
        next: "Continue with the access currently available; the person controls plugin access.",
        ...(result.reason ? { reason: result.reason } : {}),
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
