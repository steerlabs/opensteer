import {
  minThreadAccessMode,
  OpensteerError,
  type AgentGrant,
  type Thread,
  type ThreadAccessMode,
  type UserId,
  type AgentConnectionId,
} from "@opensteer/core";
import type {
  AgentConnectionAuthority,
  BridgeChatSource,
  OpensteerStore,
  TaskReader,
  TaskListReader,
  ThreadCallerAuthority,
} from "@opensteer/database";
import type { RunToolScope, RunToolTokenService } from "../agents/run-tool-tokens.js";
import type {
  TriggerControlScope,
  TriggerControlTokenService,
} from "../triggers/trigger-control-service.js";
import type { WatchControlScope, WatchControlTokenService } from "../triggers/watch-capability.js";

export interface AgentCallerBase {
  readonly key: string;
  readonly userId: UserId;
  readonly accessMode: ThreadAccessMode;
  /** The company's most, already in `accessMode`. It holds the tasks this reaches too. */
  readonly accessCeiling?: ThreadAccessMode;
  /**
   * The connected agent this execution works for, as it stood when the call was authenticated;
   * every effect re-resolves it. Absent for the person's own work.
   */
  readonly agentConnection?: AgentConnectionAuthority;
}
export interface RunCaller extends AgentCallerBase {
  readonly kind: "run";
  readonly thread: Thread;
  readonly claims: RunToolScope;
}
export interface ProgramCaller extends AgentCallerBase {
  readonly kind: "program";
  readonly anchor: Thread;
  readonly program:
    | ({ readonly kind: "trigger" } & TriggerControlScope)
    | ({ readonly kind: "watch" } & WatchControlScope);
}
export interface ConnectionCaller extends AgentCallerBase {
  readonly kind: "connection";
  readonly connectionId: AgentConnectionId;
  readonly grant: AgentGrant;
  readonly grantRevision: number;
  /** When the credential stops working, in epoch milliseconds. */
  readonly expiresAt?: number;
  readonly label?: string;
  readonly clientName?: string;
  readonly verificationStatus?: "verified" | "unverified" | "withdrawn";
  readonly verifiedProviderId?: string | null;
  /**
   * The person's Stop, as the read that signed this call in with its credential found it. Absent
   * for a caller resolved any other way, whose standing each call reads again.
   */
  readonly stopped?: boolean;
  /**
   * Set only by the Home for a messaging bridge: the conversation a message came from and who
   * wrote it. Never taken from a tool's input.
   */
  readonly chat?: BridgeChatSource;
}
export type AgentCaller = RunCaller | ProgramCaller | ConnectionCaller;

/** Connected agents' MCP-only credentials; browser and Runner credentials are never tried. */
export interface ConnectionAuthenticator {
  authenticate(bearer: string): Promise<{
    readonly connectionId: AgentConnectionId;
    readonly userId: UserId;
    readonly accessMode: ThreadAccessMode;
    readonly grant: AgentGrant;
    readonly grantRevision: number;
    readonly consentVersion: number;
    readonly expiresAt?: number;
    readonly label?: string;
    readonly clientName?: string;
    readonly verificationStatus?: "verified" | "unverified" | "withdrawn";
    readonly verifiedProviderId?: string | null;
    readonly stopped: boolean;
  }>;
}

export class AgentCallerResolver {
  readonly options: {
    readonly store: Pick<OpensteerStore, "company" | "getThreadForOwner" | "admitExecution">;
    readonly runs: Pick<RunToolTokenService, "authenticate"> &
      Partial<Pick<RunToolTokenService, "authenticateExecution">>;
    readonly triggers?: Pick<TriggerControlTokenService, "authenticate">;
    readonly watches?: Pick<WatchControlTokenService, "authenticate">;
    readonly connections?: ConnectionAuthenticator;
  };
  constructor(options: {
    readonly store: Pick<OpensteerStore, "company" | "getThreadForOwner" | "admitExecution">;
    readonly runs: Pick<RunToolTokenService, "authenticate"> &
      Partial<Pick<RunToolTokenService, "authenticateExecution">>;
    readonly triggers?: Pick<TriggerControlTokenService, "authenticate">;
    readonly watches?: Pick<WatchControlTokenService, "authenticate">;
    readonly connections?: ConnectionAuthenticator;
  }) {
    this.options = options;
  }
  async authenticate(bearer: string): Promise<AgentCaller> {
    // Only token validation selects a credential family. A valid token whose live
    // anchor fails must never fall through to another family's authenticator.
    const authenticated = await (
      this.options.runs.authenticateExecution
        ? this.options.runs.authenticateExecution(bearer)
        : this.options.runs.authenticate(bearer).then((claims) => ({ claims, lineage: null }))
    ).catch(() => null);
    const run = authenticated?.claims;
    if (run) {
      const thread = await this.#anchor(run.threadId, run.requestedBy, run.environmentId);
      return {
        kind: "run",
        key: `run:${run.runId}`,
        userId: run.requestedBy,
        ...(await this.#authority(
          run.requestedBy,
          `run:${run.runId}`,
          thread,
          authenticated.lineage,
        )),
        thread,
        claims: run,
      };
    }
    const trigger = await this.options.triggers?.authenticate(bearer).catch(() => null);
    if (trigger) {
      const anchor = await this.#anchor(
        trigger.threadId,
        trigger.requestedBy,
        trigger.environmentId,
      );
      return {
        kind: "program",
        key: `trigger:${trigger.occurrenceId}`,
        userId: trigger.requestedBy,
        ...(await this.#authority(trigger.requestedBy, `trigger:${trigger.occurrenceId}`, anchor)),
        anchor,
        program: { ...trigger, kind: "trigger" },
      };
    }
    const watch = await this.options.watches?.authenticate(bearer).catch(() => null);
    if (watch) {
      const anchor = await this.#anchor(watch.anchorThreadId, watch.createdBy, watch.environmentId);
      return {
        kind: "program",
        key: `watch:${watch.activationId}`,
        userId: watch.createdBy,
        ...(await this.#authority(watch.createdBy, `watch:${watch.activationId}`, anchor)),
        anchor,
        program: { ...watch, kind: "watch" },
      };
    }
    if (this.options.connections) {
      const connection = await this.options.connections.authenticate(bearer);
      return {
        key: `connection:${connection.connectionId}`,
        kind: "connection",
        connectionId: connection.connectionId,
        userId: connection.userId,
        ...this.#within(connection.accessMode),
        grant: connection.grant,
        grantRevision: connection.grantRevision,
        stopped: connection.stopped,
        ...(connection.expiresAt !== undefined ? { expiresAt: connection.expiresAt } : {}),
        ...(connection.label !== undefined ? { label: connection.label } : {}),
        ...(connection.clientName !== undefined ? { clientName: connection.clientName } : {}),
        ...(connection.verificationStatus !== undefined
          ? { verificationStatus: connection.verificationStatus }
          : {}),
        ...(connection.verifiedProviderId !== undefined
          ? { verifiedProviderId: connection.verifiedProviderId }
          : {}),
        agentConnection: {
          agentConnectionId: connection.connectionId,
          grant: connection.grant,
          grantRevision: connection.grantRevision,
          consentVersion: connection.consentVersion,
          accessMode: this.#within(connection.accessMode).accessMode,
          bridgeSenders: null,
        },
      };
    }
    throw unavailable();
  }

  /** Only the Home's page bridge can supply a connection ID obtained from a plugin binding. */
  async plugin(userId: UserId, connectionId: AgentConnectionId): Promise<ConnectionCaller> {
    const { agentConnection } = await this.options.store.admitExecution({
      ownerUserId: userId,
      subject: { kind: "connection", agentConnectionId: connectionId },
    });
    if (agentConnection?.principalKind !== "plugin") throw unavailable();
    return {
      kind: "connection",
      key: `connection:${connectionId}`,
      userId,
      connectionId,
      grant: agentConnection.grant,
      grantRevision: agentConnection.grantRevision,
      accessMode: agentConnection.accessMode,
      agentConnection,
    };
  }
  /**
   * The person's own work keeps its task's current mode; work in a connection's lineage takes
   * the minimum of every mode in it, and ends with the connection.
   */
  async #authority(
    owner: UserId,
    bindingId: string,
    thread: Thread,
    /** Proven by the read that authenticated the Run, when there was one. */
    lineage: {
      readonly agentConnectionId: string | null;
      readonly taskOriginConnectionId: string | null;
    } | null = null,
  ): Promise<{
    readonly accessMode: ThreadAccessMode;
    readonly accessCeiling?: ThreadAccessMode;
    readonly agentConnection?: AgentConnectionAuthority;
  }> {
    // A known native execution of the person adds no query; anything else resolves the record,
    // and an execution whose lineage and task disagree is refused rather than read as the person's.
    if (lineage) {
      if (
        lineage.taskOriginConnectionId !== null &&
        lineage.agentConnectionId !== lineage.taskOriginConnectionId
      )
        throw unavailable();
      if (lineage.agentConnectionId === null) return this.#within(thread.accessMode);
    }
    const authority = await this.options.store
      .admitExecution({
        ownerUserId: owner,
        subject: { kind: "binding", bindingId },
        allowWhileHomeHeld: true,
      })
      .catch(() => {
        throw unavailable();
      });
    if (
      lineage?.agentConnectionId &&
      authority.agentConnection?.agentConnectionId !== lineage.agentConnectionId
    )
      throw unavailable();
    return authority.agentConnection
      ? { ...this.#within(authority.mode), agentConnection: authority.agentConnection }
      : this.#within(thread.accessMode);
  }
  /** The company's ceiling, in memory: nothing more is read for it. */
  #within(mode: ThreadAccessMode) {
    const ceiling = this.options.store.company.policy?.access;
    return ceiling
      ? { accessMode: minThreadAccessMode(mode, ceiling), accessCeiling: ceiling }
      : { accessMode: mode };
  }
  async #anchor(
    id: Thread["id"],
    owner: UserId,
    environmentId: Thread["environmentId"],
  ): Promise<Thread> {
    const anchor = await this.options.store.getThreadForOwner(id, owner);
    if (!anchor || anchor.environmentId !== environmentId) throw unavailable();
    return anchor;
  }
}
/** The connected agent a caller works for: itself, or the connection its lineage names. */
export function callerLineage(caller: AgentCaller): {
  readonly agentConnectionId: string;
  readonly grant: AgentGrant;
  readonly revision: number;
} | null {
  if (caller.kind === "connection")
    return {
      agentConnectionId: caller.connectionId,
      grant: caller.grant,
      revision: caller.grantRevision,
    };
  return caller.agentConnection
    ? {
        agentConnectionId: caller.agentConnection.agentConnectionId,
        grant: caller.agentConnection.grant,
        revision: caller.agentConnection.grantRevision,
      }
    : null;
}
/**
 * Who reads a task when this caller does: work reads as the task it runs in, so a memory
 * worker's own task tree sees only tasks with personal context. Every agent tool that returns
 * anything derived from a task reads it as this.
 */
export function callerReader(caller: AgentCaller): TaskReader {
  return caller.kind === "connection"
    ? { kind: "connection" }
    : { kind: "work", threadId: callerThread(caller).id };
}
/** The tasks a caller's list names, for every view that names tasks: a plugin's are the listed ones. */
export function callerTaskList(caller: AgentCaller): TaskListReader {
  return {
    reader: callerReader(caller),
    ...(caller.kind === "connection" && caller.agentConnection?.principalKind === "plugin"
      ? { listedOnly: true }
      : {}),
  };
}
/** Connection authority for any caller in a connected agent's lineage; undefined for native work. */
export function connectionAuthorityForLineage(
  caller: AgentCaller,
): Extract<ThreadCallerAuthority, { kind: "connection" }> | undefined {
  const lineage = callerLineage(caller);
  if (!lineage) return undefined;
  return {
    kind: "connection",
    userId: caller.userId,
    connectionId: lineage.agentConnectionId,
    accessMode: caller.accessMode,
  };
}
export function callerThread(caller: AgentCaller): Thread {
  if (caller.kind === "connection") throw unavailable();
  return caller.kind === "run" ? caller.thread : caller.anchor;
}
/** Voice identifies the caller, never a default task. Background workers read their own history. */
export function taskTargetId(
  caller: AgentCaller,
  taskId: Thread["id"] | undefined,
  use: "task" | "history" = "task",
): Thread["id"] {
  if (taskId) return taskId;
  if (caller.kind !== "connection") {
    const thread = callerThread(caller);
    if (thread.purpose === "task" || (thread.purpose === "background-job" && use === "history"))
      return thread.id;
  }
  throw new OpensteerError({
    code: "bad_request",
    message: "There is no current task. You must name taskId.",
    next:
      caller.kind === "connection"
        ? "Find task IDs with discover."
        : "Find task IDs with opensteer_task_list.",
  });
}
function unavailable() {
  return new OpensteerError({
    code: "forbidden",
    message: "MCP caller authority is unavailable or expired",
  });
}
