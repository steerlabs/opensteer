import { deviceAccessBlocked } from "../devices/target-blocked.js";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { delay } from "@opensteer/shared/delay";
import { operationArgumentDigest } from "../agent-work/agent-work-service.js";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import {
  agentOperationHoldMs,
  allTools,
  decideAccess,
  pluginGrantResource,
  readOnlyTools,
  refused,
  requestHoldLimitMs,
  shortRequestHoldMs,
  ToolBlockedError,
  type Blocked,
  type RequestId,
  type RuledTool,
  type ToolScope,
} from "@opensteer/core";
import {
  admitAgentOperation,
  commandRequestState,
  openAgentWork,
  refuseUnsentAgentOperation,
  accessSubject,
  reachesAccessTarget,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  accessTargetKey,
  type AccessRefusal,
  type AccessTarget,
  type AccessSetCommand,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { agentCommandAdmission } from "../commands/dispatch.js";
import type { CommandRequestService } from "../commands/requests.js";
import { callerLineage, type AgentCaller, type RunCaller } from "../mcp/agent-caller.js";
import { commandProposer, taskOrigin } from "../mcp/handlers/commands.js";
import { forgetLent } from "../mcp/lent-now.js";
import { operationId } from "../mcp/operations.js";
import type { RequestHold } from "../mcp/request-hold.js";

type Thing = Exclude<AccessTarget, { kind: "device" }>;
export type AccessWait = {
  status: "pending" | "declined" | "cancelled";
  requestId: RequestId;
  replayed: boolean;
  next: string;
};

export function accessRefused(access: AccessRefusal, reason?: Blocked) {
  // Keep the same reason that discovery showed for a tool this caller holds.
  if (
    reason?.code === "access_denied" &&
    (access.because === "rule" || access.because === "tools")
  ) {
    const blocked = { ...reason, access };
    return new ToolBlockedError(blocked);
  }
  const outside = access.because === "not-given" || access.because === "agent-tools";
  const blocked = {
    code: outside ? "not_found" : "access_denied",
    message: outside
      ? access.target.kind === "plugin"
        ? "Plugin tool is unavailable to this caller."
        : "That item is unavailable."
      : access.because === "tools" &&
          access.tool === "act" &&
          (access.target.kind === "app" || access.target.kind === "screen")
        ? "This target allows observation only. Use readOnly: true."
        : "The person's access settings do not allow this operation.",
    next: "Continue without it. No request was sent.",
    access,
  };
  return new ToolBlockedError(blocked);
}

/** Only an Ask first decision becomes a proposal. The response is never authority to act. */
export class AccessAsk {
  readonly database: Kysely<DatabaseSchema>;
  readonly requests: () => CommandRequestService;
  readonly hold: Pick<RequestHold, "admit" | "wait"> | undefined;
  readonly longHold: ((caller: RunCaller) => Promise<boolean>) | undefined;
  constructor(
    database: Kysely<DatabaseSchema>,
    requests: () => CommandRequestService,
    hold?: Pick<RequestHold, "admit" | "wait">,
    longHold?: (caller: RunCaller) => Promise<boolean>,
  ) {
    this.database = database;
    this.requests = requests;
    this.hold = hold;
    this.longHold = longHold;
  }

  async decision(caller: AgentCaller, target: Thing, tool?: RuledTool) {
    const subject = await accessSubject(this.database, caller.userId, target);
    const grant = callerLineage(caller)?.grant ?? null;
    if (!subject || !reachesAccessTarget(grant, target, subject.rows))
      return { answer: "refuse", because: "not-given" } as const;
    let given: ToolScope = allTools;
    if (grant && target.kind === "plugin") {
      const resource = pluginGrantResource(
        grant,
        target.source.kind === "device"
          ? { kind: "device-account", integrationConnectionId: subject.row?.id ?? "" }
          : { kind: "installed", pluginId: target.pluginId },
      );
      const source = target.source;
      const account =
        source.kind === "account"
          ? resource?.accounts?.find((a) => a.accountId === source.accountId)
          : undefined;
      if (resource?.access === "read" || account?.access === "read") given = readOnlyTools;
      if (
        tool &&
        [resource?.tools, account?.tools].some((names) => names && !names.includes(tool.name))
      )
        given = { kind: "selected", names: [] };
    }
    const result = decideAccess({ given, rule: subject.rule, ...(tool ? { tool } : {}) });
    if (
      result.answer === "refuse" &&
      subject.off &&
      (target.kind === "app" || target.kind === "screen")
    ) {
      return {
        ...result,
        blocked: deviceAccessBlocked(
          new DeviceAccessRefusal(
            "device-access-off",
            target.deviceId,
            "apps",
            subject.name,
            false,
          ),
          caller.kind === "connection",
        ),
      };
    }
    return result;
  }

  /** Keep a direct call's id and argument digest across a wait. Only live admission after
   * the answer can bind its target, submit it for review and hand it off. */
  async direct(
    caller: ConnectionCaller,
    wait: AccessWait,
    name: "computer_use" | "plugin_call" | "plugin_execute",
    call: { operationKey: string; input: unknown },
  ) {
    const { generation } = await openAgentWork(this.database, {
      userId: caller.userId,
      connectionId: caller.connectionId,
    });
    const { operation } = await admitAgentOperation(this.database, {
      userId: caller.userId,
      agentConnectionId: caller.connectionId,
      generation,
      operationKey: call.operationKey,
      tool: name,
      argumentDigest: operationArgumentDigest(name, call.input),
      target: { grant: { kind: "device" }, name: "Access", device: null },
      targetGeneration: null,
      accessRequestId: wait.requestId,
      grantRevision: caller.grantRevision,
      mode: caller.accessMode,
      effect: "read",
      calls: "",
      agentReason: null,
    });
    if (wait.status !== "pending") {
      await refuseUnsentAgentOperation(this.database, operation.id, operation.grantRevision, {
        reason: "changed",
        message: wait.next,
      });
      throw refused("forbidden", wait.next);
    }
    return {
      operationId: operation.id,
      requestId: wait.requestId,
      status: "pending" as const,
      next: wait.next + " Repeat this call with operationId after approval.",
    };
  }

  async ask(
    caller: AgentCaller,
    target: Thing,
    options: {
      reason?: string | undefined;
      callKey: string;
      hold?: boolean | undefined;
      signal?: AbortSignal | undefined;
      tool?: RuledTool | undefined;
      blocked?: Blocked | undefined;
    },
  ): Promise<AccessWait | null> {
    const check = async () => {
      const result = await this.decision(caller, target, options.tool);
      if (result.answer === "refuse")
        throw accessRefused(
          {
            target,
            because: result.because,
            ...(caller.kind === "connection" &&
            caller.label &&
            ["agent-tools", "not-given"].includes(result.because)
              ? { agent: { connectionId: caller.connectionId, name: caller.label.slice(0, 200) } }
              : {}),
            ...(options.tool ? { tool: options.tool.name } : {}),
          },
          "blocked" in result ? result.blocked : options.blocked,
        );
      return result.answer;
    };
    if ((await check()) === "allow") return null;
    const key = operationId(
      caller,
      caller.kind === "connection" ? options.callKey : caller.key,
      accessTargetKey(target),
    );
    const command: AccessSetCommand = {
      type: "access.set",
      idempotencyKey: key,
      change: { ...target, rule: "allow" },
    };
    const admission = await agentCommandAdmission(this.database)(caller, command);
    if (admission.answer !== "ask") throw refused("not_found", "That item is unavailable.");
    const origin =
      caller.kind === "connection" ? { connectionId: caller.connectionId } : taskOrigin(caller);
    const admittedAt = Date.now();
    const steers =
      caller.kind === "run" && options.hold !== false ? await this.hold?.admit(caller) : undefined;
    options.signal?.throwIfAborted();
    // Answered in Settings while this was being asked: what holds now decides, not the ask.
    const proposal = await this.requests()
      .propose({
        ownerUserId: caller.userId,
        command,
        ask: { status: "ask", reason: "approval" },
        face: admission.face,
        proposer: await commandProposer(
          this.database,
          caller,
          "threadId" in origin ? origin.threadId : null,
        ),
        proposerCallerKey: caller.key,
        origin,
        callKey: key,
        reason: options.reason,
        accessTarget: target,
      })
      .catch(async (error: unknown) => {
        if ((await check()) === "allow") return null;
        throw error;
      });
    if (!proposal) return null;
    if (proposal.status === "done") {
      if ((await check()) === "allow") return null;
      throw refused("forbidden", "Access was not granted. Continue without it.");
    }
    const { requestId } = proposal;
    let status: unknown =
      proposal.status === "answered" && proposal.outcome.status === "running"
        ? "pending"
        : proposal.status;
    if (status === "pending" && caller.kind === "run" && this.hold && steers !== undefined) {
      const held = await this.hold.wait({
        caller,
        result: { requestId, status },
        tool: "access_request",
        admittedAt,
        steersAtAdmission: steers,
        limitMs: (await this.longHold?.(caller)) ? requestHoldLimitMs : shortRequestHoldMs,
        signal: options.signal ?? new AbortController().signal,
      });
      status = held?.record.status ?? status;
    }
    if (status === "pending" && caller.kind === "connection" && options.hold) {
      const until = admittedAt + agentOperationHoldMs;
      while (status === "pending" && Date.now() < until) {
        await delay(Math.min(500, until - Date.now()), options.signal);
        const row = await this.database
          .selectFrom("requests")
          .select(["id", "status", "response", "command"])
          .where("id", "=", requestId)
          .executeTakeFirstOrThrow();
        const state = commandRequestState(row);
        if (state && !(state.status === "answered" && state.outcome.status === "running"))
          status = state.status;
      }
    }
    const replayed = proposal.status !== "pending" || proposal.existing;
    if (status === "pending")
      return {
        requestId,
        status,
        replayed,
        next: "The person was asked in Opensteer. Wait for the answer with opensteer_request_read.",
      };
    if (status === "declined")
      return {
        requestId,
        status,
        replayed,
        next: "The person declined. Continue without this access.",
      };
    options.signal?.throwIfAborted();
    forgetLent(caller);
    if ((await check()) === "allow") return null;
    return {
      requestId,
      status: "cancelled",
      replayed,
      next: "Access was not granted. Continue without it.",
    };
  }
}
