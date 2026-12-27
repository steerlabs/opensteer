import { deviceAccessBlocked } from "../devices/target-blocked.js";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import { operationArgumentDigest } from "../agent-work/agent-work-service.js";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import {
  hiddenTarget,
  agentOperationHoldMs,
  allTools,
  decideAccess,
  deviceThingKey,
  pluginGrantResource,
  readOnlyTools,
  refused,
  requestHoldLimitMs,
  shortRequestHoldMs,
  ToolBlockedError,
  type AgentGrant,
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
  decideInstallation,
  grantedInstallation,
  grantedThing,
  reachesAccessTarget,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  accessTargetKey,
  type AccessRefusal,
  type AccessTarget,
  type AccessSetCommand,
} from "@opensteer/protocol";
import type { RealtimeHub } from "@opensteer/orchestration";
import type { Kysely } from "kysely";
import { agentCommandAdmission } from "../commands/dispatch.js";
import type { CommandRequestService } from "../commands/requests.js";
import { callerLineage, type AgentCaller, type RunCaller } from "../mcp/agent-caller.js";
import { commandProposer, taskOrigin } from "../mcp/handlers/commands.js";
import { forgetLent } from "../mcp/lent-now.js";
import { operationId } from "../mcp/operations.js";
import type { RequestHold } from "../mcp/request-hold.js";
import { readUntilSettled } from "../mcp/request-wait.js";

type Thing = Exclude<AccessTarget, { kind: "device" }>;
export type AccessWait = {
  status: "pending" | "declined" | "cancelled";
  requestId: RequestId;
  replayed: boolean;
  next: string;
};

/** Outside what this caller was given: it reads exactly as something that isn't there. */
export function accessUnavailable(_target: AccessTarget) {
  return hiddenTarget("That item is unavailable.", "not_found");
}

/**
 * What asks first, to a Trigger's or a watch's own program: work nobody is watching needs Allow. It
 * holds no question open, so one would wait with nobody it could go on for.
 */
const nobodyToAsk: Blocked = {
  code: "access_denied",
  message:
    "This asks the person first, and nobody is there to ask while this program runs by itself.",
  next: "Continue without it. No request was sent. The person can set it to Allow in Settings.",
};

const observationOnly = "This target allows observation only. Use readOnly: true.";

/** The person's own setting refused it, which the app can say and link to. */
export function accessRefused(access: AccessRefusal, reason?: Blocked) {
  // Keep the same reason that discovery showed for a tool this caller holds.
  if (reason?.code === "access_denied") return new ToolBlockedError({ ...reason, access });
  return new ToolBlockedError({
    code: "access_denied",
    message:
      access.because === "tools" &&
      access.tool === "act" &&
      (access.target.kind === "app" || access.target.kind === "screen")
        ? observationOnly
        : "The person's access settings do not allow this operation.",
    next: "Continue without it. No request was sent.",
    access,
  });
}

/** What a connection's grant gives of one thing, or of one tool of it. */
function givenOf(
  grant: AgentGrant,
  target: Thing,
  subject: NonNullable<Awaited<ReturnType<typeof accessSubject>>>,
  tool: RuledTool | undefined,
): ToolScope | null {
  if (target.kind === "files" || target.kind === "apps") return allTools;
  if (target.kind !== "plugin") {
    const { deviceId } = target;
    return grantedThing(
      grant,
      target.kind === "app"
        ? { deviceId, thing: deviceThingKey(target.app), app: target.app }
        : { deviceId, thing: target.kind, app: null },
      tool,
    );
  }
  if (subject.installed)
    return grantedInstallation(grant, subject.installed.installation.installationId, tool);
  const { source } = target;
  const resource = pluginGrantResource(grant, { kind: "installed", pluginId: target.pluginId });
  const account =
    source.kind === "account"
      ? resource?.accounts?.find((row) => row.accountId === source.accountId)
      : undefined;
  if (
    tool &&
    [resource?.tools, account?.tools].some((names) => names && !names.includes(tool.name))
  )
    return null;
  return resource?.access === "read" || account?.access === "read" ? readOnlyTools : allTools;
}

/** Only an Ask first decision becomes a proposal. The response is never authority to act. */
export class AccessAsk {
  readonly database: Kysely<DatabaseSchema>;
  readonly requests: () => CommandRequestService;
  readonly hold: Pick<RequestHold, "admit" | "wait"> | undefined;
  readonly longHold: ((caller: RunCaller) => Promise<boolean>) | undefined;
  readonly realtime: Pick<RealtimeHub, "observeScopes"> | undefined;
  constructor(
    database: Kysely<DatabaseSchema>,
    requests: () => CommandRequestService,
    hold?: Pick<RequestHold, "admit" | "wait">,
    longHold?: (caller: RunCaller) => Promise<boolean>,
    realtime?: Pick<RealtimeHub, "observeScopes">,
  ) {
    this.database = database;
    this.requests = requests;
    this.hold = hold;
    this.longHold = longHold;
    this.realtime = realtime;
  }

  async decision(caller: AgentCaller, target: Thing, tool?: RuledTool) {
    const subject = await accessSubject(this.database, caller.userId, target);
    const grant = callerLineage(caller)?.grant ?? null;
    if (!subject || !reachesAccessTarget(grant, target, subject.rows))
      return { answer: "refuse", because: "not-given" } as const;
    if (subject.refused)
      return {
        answer: "refuse",
        because: "rule",
        blocked: {
          code: "access_denied",
          message: subject.refused,
          next: "Continue without it. No request was sent.",
        },
      } as const;
    const given = grant ? givenOf(grant, target, subject, tool) : allTools;
    const asked = { given, ...(tool ? { tool } : {}) };
    const result = subject.installed
      ? decideInstallation(subject.installed.parent, subject.installed.installation, asked)
      : decideAccess({ ...asked, rule: subject.rule });
    if (result.answer === "refuse" && subject.off && target.kind !== "plugin") {
      return {
        ...result,
        blocked: deviceAccessBlocked(
          new DeviceAccessRefusal(
            "device-access-off",
            target.deviceId,
            target.kind === "files" ? "files" : "apps",
            subject.name,
            false,
          ),
          caller.kind === "connection",
        ),
      };
    }
    if (result.answer === "ask" && caller.kind === "program")
      return { answer: "refuse", because: "rule", blocked: nobodyToAsk } as const;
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
      if (result.answer === "refuse") {
        const { because } = result;
        // It was given this screen to look at, and knows it: only that it may act reads as absent.
        if (
          because === "agent-tools" &&
          options.tool?.name === "act" &&
          (target.kind === "app" || target.kind === "screen")
        )
          throw refused("forbidden", observationOnly);
        if (because !== "rule" && because !== "tools") throw accessUnavailable(target);
        throw accessRefused(
          { target, because, ...(options.tool ? { tool: options.tool.name } : {}) },
          "blocked" in result ? result.blocked : options.blocked,
        );
      }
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
    if (admission.answer !== "ask") throw accessUnavailable(target);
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
    const { realtime } = this;
    if (status === "pending" && caller.kind === "connection" && options.hold && realtime) {
      const settled = await readUntilSettled({
        waitMs: Math.max(0, admittedAt + agentOperationHoldMs - Date.now()),
        signal: options.signal,
        // An answer, a withdrawal and a command's receipt each publish this.
        subscribe: (wake) => realtime.observeScopes(["requests"], wake),
        read: async () => {
          const row = await this.database
            .selectFrom("requests")
            .select(["id", "status", "response", "command"])
            .where("id", "=", requestId)
            .executeTakeFirstOrThrow();
          const state = commandRequestState(row);
          return state?.status === "answered" && state.outcome.status === "running"
            ? undefined
            : state?.status;
        },
        pending: (state) => state === undefined,
      });
      status = settled ?? status;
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
