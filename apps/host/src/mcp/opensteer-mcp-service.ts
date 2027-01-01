import { once } from "node:events";
import { discover } from "@opensteer/agent-tools/discover";
import { presentPluginToolResult } from "../plugins/local-tool-results.js";
import { productToolOutput } from "./tool-output.js";
import { ComputerUseOutputSchema } from "@opensteer/agent-tools/outputs";
import { z } from "zod";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isInitializeRequest,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  agentTools,
  agentToolFamilies,
  grantOffersTool,
  toolsFor,
  agentToolAnnotations,
  connectionInstructionsFor,
  connectionDirectTools,
  connectionCallInput,
  connectionToolDescription,
  connectionToolSchema,
  pluginResumeConnectionOutput,
  agentToolFailureResult,
  inputShape,
  agentToolRecordResult,
  withoutUnofferedGuidance,
  withoutUnofferedTools,
  requestToolNames,
  type AgentTool,
} from "@opensteer/agent-tools";
import { parseToolPath } from "@opensteer/plugin-engine-mcp";
import {
  AgentOperationIdSchema,
  RequestIdSchema,
  OpensteerError,
  hiddenTarget,
  hiddenTargetMessage,
  formatReferenceLink,
  ToolBlockedError,
  ThreadIdSchema,
  agentAccessChangeWords,
  agentOperationEndingOf,
  agentOperationEndingWords,
  agentWithheldNext,
  type AgentAccessChange,
  type AgentConnectionId,
  type AgentGrant,
  type AgentOperationId,
  type AgentOperationTarget,
  type RunId,
  type Thread,
  type UserId,
  requestHoldLimitMs,
  shortRequestHoldMs,
  consentAllowsDirectWork,
} from "@opensteer/core";
import {
  admitExecution,
  agentOperationGrantTarget,
  agentStoppedMessage,
  agentWorkOpen,
  connectionAfterChange,
  commandAccessChangedMessage,
  connectionChangeSince,
  findAgentOperation,
  AgentStopped,
  liveAgentConnection,
  operationAccessHeld,
  waitingOperationStanding,
  settleAgentOperationOnAccessEnd,
  shownDeviceThings,
  storedProposal,
  readLiveAgentConnectionRow,
  lineageAllowsPersonalContext,
  coveredPluginServers,
  reachesTarget,
  type OpensteerStore,
} from "@opensteer/database";
import {
  AgentOperationFailure,
  agentOperationRefusal,
  assertOperationArguments,
  throwIfMacStopped,
  operationArgumentDigest,
  failedScriptNext,
  agentResultSummary,
  storedScriptError,
  storedUnknownWords,
  unknownOperationNext,
  withAgentOperationReceipt,
} from "../agent-work/agent-work-service.js";
import { advertisedToolInputSchema, expectedToolInputSchema } from "../agents/agent-tools-plan.js";
import { accessChangeTarget, retiredTool } from "@opensteer/protocol";
import { safeMessage } from "@opensteer/shared/safeMessage";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { taskChangeReceipt } from "./request-result.js";
import type { RequestHold } from "./request-hold.js";
import type { SavedLoginService } from "../browser/saved-logins.js";
import type { PluginExecutions } from "../plugins/plugin-executions.js";
import { mcpToolCallId } from "./call-id.js";
import {
  agentToolFailure,
  internalToolFailureCode,
  uncertainMutationEndedNext,
  uncertainMutationMessage,
  uncertainMutationNext,
} from "./agent-tool-failure.js";
import { lentDevice, lentNow } from "./lent-now.js";
import { connectionCredentialPrefix } from "./connections/connection-authenticator.js";
import {
  AgentCallerResolver,
  callerLineage,
  type AgentCaller,
  type RunCaller,
} from "./agent-caller.js";
import { toolAccess } from "./tool-access.js";
import { toolOperationKey } from "./operations.js";
import { browserConnectCompletedNext } from "./handlers/browser.js";
import { endedScriptOutput } from "./handlers/direct.js";
import {
  isProxyDirectTool,
  MAX_PROXY_SCHEMA_BYTES,
  searchDeferredTools,
  stripAntigravityToolSummary,
  TOOL_CALL,
  TOOL_SEARCH,
  toolCallAnnotations,
  toolCallDefinition,
  toolSearchAnnotations,
  toolSearchDefinition,
} from "./tool-exposure.js";
import type { RealtimeHub } from "@opensteer/orchestration";
import { whileWaiting } from "./request-wait.js";
import type {
  AgentToolHandlers,
  ObserveWaiting,
  RequestDelivery,
  ToolCall,
} from "./handlers/types.js";
import type { ObserveCommandEffect } from "../commands/dispatch.js";

/**
 * The tool a name resolves to for this caller. `discover` exists only for a connected agent;
 * anyone else reads it exactly like a name that never existed.
 */
function toolNamed(name: string, caller?: AgentCaller): AgentTool | undefined {
  if (name === "discover") return caller?.kind === "connection" ? discover : undefined;
  return agentTools.find((spec) => spec.name === name);
}

function pendingGuidance(result: Record<string, unknown>, origin?: () => string | null) {
  if (result.status !== "pending") return result;
  const id = RequestIdSchema.safeParse(result.requestId).data;
  if (!id && typeof result.operationId !== "string") return result;
  let where = "in Opensteer";
  if (id && origin) {
    const address = origin();
    if (address && URL.canParse(address)) {
      const url = new URL(address);
      if (url.protocol === "https:" || url.protocol === "http:")
        where = "at " + url.origin + "/?ask=" + encodeURIComponent(id);
    }
  }
  const tell = `Tell the person Opensteer is waiting for their OK ${where}.`;
  return { ...result, next: typeof result.next === "string" ? tell + " " + result.next : tell };
}

const pluginHomeReads = new Set([
  "opensteer_task_list",
  "opensteer_request_list",
  "tab_list",
  "opensteer_plugin_list",
  "opensteer_automation_list",
]);

function pluginHomeReadOffered(caller: AgentCaller, name: AgentTool["name"]): boolean {
  return (
    caller.kind === "connection" &&
    caller.agentConnection?.principalKind === "plugin" &&
    pluginHomeReads.has(name) &&
    grantOffersTool(
      caller.grant,
      name === "opensteer_plugin_list" ? "plugin_search" : name,
      caller.accessMode,
    )
  );
}
/**
 * A connected agent learns of a task's pending Requests only from `pendingRequest`, which the
 * origin predicate chose; a task's count of them is never part of what it is told.
 */
function withoutRequestCounts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRequestCounts);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "pendingRequests" && key !== "pendingRequestsTruncated")
      .map(([key, entry]) => [key, withoutRequestCounts(entry)]),
  );
}
const requestTools = new Set<string>(requestToolNames);
function parseToolInput(tool: AgentTool, caller: AgentCaller, value: unknown) {
  return (caller.kind === "connection" ? connectionCallInput(tool) : tool.input).parse(value);
}

/**
 * How many sessions are held between requests at most; and a request that has none is refused
 * while this many are being answered. A call on a held session is never refused: a working agent
 * always gets its next call.
 */
const maximumSessions = 256;
/** Calls that only wait beside those. One costs about 50 KB, 350 KB where no session is held. */
const maximumWaiting = 512;
/** Slots only the person's own Runs and programs may take: connected agents stop short of them. */
const reservedForRuns = 32;
/** Concurrent in-flight HTTP requests allowed per connected agent (idle sessions hold zero memory). */
const maximumConnectionInFlight = 32;
/**
 * The last shared connection slots go only to a connection holding fewer than this many: a few
 * connections each holding their whole bound cannot leave every other connected agent at 503.
 */
const lastSharedSlotsShare = 4;
const maximumToolCacheEntries = 64;
const sessionIdleLifetimeMs = 30 * 60 * 1_000;
/**
 * How long work a session's call runs, which the change that ended the session's authority (a
 * Disconnect, an expiry, a narrowed grant) is stopping, has to return its own ending. Only that
 * work waits; any other call is ended at once.
 */
const retiringCallGraceMs = 2_000;
/** How long a call ended with its refusal has to write it before its response is cut. */
const retiringRefusalGraceMs = 1_000;

/**
 * One call a session is answering: its own stop, the operation it may run, and, once the
 * session's authority has ended or changed, what happened to it: from then on the call's answer
 * is its receipt, never its content.
 */
interface McpCall {
  readonly stop: AbortController;
  operationKey?: string;
  commandEffect?: Parameters<ObserveCommandEffect>;
  /** It only waits now, for a task or for the person: no work and no database connection. */
  waiting?: boolean;
  ended?: Promise<AgentAccessChange>;
}

/** The Home's fixed words for what an access does not reach, and the code each goes with. */
const accessRefusalCodes: ReadonlyMap<string, string> = new Map([
  [hiddenTargetMessage, "not_found"],
  [commandAccessChangedMessage, "access_changed"],
]);

type CheckOperationStanding = (
  identity: { readonly id: AgentOperationId } | { readonly key: string },
) => Promise<
  | Awaited<ReturnType<typeof waitingOperationStanding>>
  | { operationId: AgentOperationId; status: "completed" | "failed" }
  | { operationId: AgentOperationId; status: "unknown"; next: string }
  | null
>;

function calledPluginToolNames(calls: string): string[] {
  try {
    const parsed = JSON.parse(calls) as { calls?: unknown };
    const list = Array.isArray(parsed?.calls) ? parsed.calls : parsed?.calls ? [parsed.calls] : [];
    const names: string[] = [];
    for (const entry of list) {
      const path =
        entry && typeof entry === "object" && "path" in entry && typeof entry.path === "string"
          ? entry.path
          : null;
      if (!path) return [];
      const toolPath = parseToolPath(path);
      if (toolPath.malformed || !toolPath.namespace) return [];
      const prefix = toolPath.namespace + ".";
      // The engine keeps the leading tools. for non-identifier dotted paths.
      const canonical = toolPath.canonical.startsWith("tools." + prefix)
        ? toolPath.canonical.slice("tools.".length)
        : toolPath.canonical;
      if (!canonical.startsWith(prefix)) return [];
      names.push(canonical.slice(prefix.length));
    }
    return names;
  } catch {
    return [];
  }
}

function withheldOperation(
  operationId: AgentOperationId,
  status: "completed" | "failed",
  change: AgentAccessChange,
) {
  return agentToolRecordResult({
    status,
    operationId,
    next: agentWithheldNext(status, change),
    ...(status === "failed" ? { isError: true } : {}),
  });
}

/**
 * The one rule for a call answered after its authority ended or changed: its answer is its
 * receipt, never its content. The receipt is the operation's true status, its operationId when it
 * has one, and the Home's own words for why the content is not there; no script output, result
 * body, diagnostics or target names. A call with no operation (a read, a wait, discover) gets the
 * Home's words alone.
 */
async function receiptAfterAccessChange(
  result: { readonly content?: unknown; readonly structuredContent?: unknown },
  change: AgentAccessChange,
  {
    caller,
    database,
    commandEffect,
    checkOperation,
    operationKey,
  }: {
    readonly caller?: AgentCaller | undefined;
    readonly database?: OpensteerStore["database"] | undefined;
    readonly commandEffect?: McpCall["commandEffect"] | undefined;
    readonly checkOperation?: CheckOperationStanding | undefined;
    readonly operationKey?: string | undefined;
  },
) {
  const receipt = result.structuredContent as Record<string, unknown> | undefined;
  const receiptError = z
    .object({ code: z.string(), message: z.string(), next: z.string().nullable() })
    .safeParse(receipt?.error).data;
  // A post-write refresh can lose the tool's answer even when the command itself committed.
  if (commandEffect && receiptError?.code !== "outcome_unknown") {
    const [type, readStatus] = commandEffect;
    const status = await readStatus();
    if (status === "done") return agentToolRecordResult({ status, result: { type } });
    if (status === "unknown")
      return agentToolRecordResult({
        status,
        next: "Opensteer could not confirm whether the command ran.",
      });
  }
  const operationId = AgentOperationIdSchema.safeParse(receipt?.operationId).data;
  let status = typeof receipt?.status === "string" ? receipt.status : "pending";
  const waiting = change === "changed" && (status === "pending" || status === "refused");
  const lookup = operationId
    ? waiting && { id: operationId }
    : operationKey && { key: operationKey };
  if (!commandEffect && checkOperation && lookup) {
    const standing = await checkOperation(lookup).catch(() => "unavailable" as const);
    if (standing && typeof standing === "object") {
      if (standing.status === "unknown") return agentToolRecordResult(standing);
      return withheldOperation(standing.operationId, standing.status, change);
    }
    if (change === "changed") {
      if (standing === "hidden")
        return agentToolFailureResult({
          code: "not_found",
          message: hiddenTargetMessage,
          next: null,
        });
      if (standing === "stopped")
        return agentToolFailureResult(
          { code: "stopped_by_person", message: agentStoppedMessage, next: null },
          undefined,
          operationId ? { operationId, status: "refused" } : undefined,
        );
      if (standing === "unavailable") {
        // A failed lookup proves neither that the connection ended nor that a retry is safe.
        if (!operationId)
          return agentToolFailureResult({
            code: "outcome_unknown",
            message: uncertainMutationMessage,
            next: uncertainMutationNext,
          });
      } else if (standing && standing !== "reachable") change = standing;
    }
  }
  const words = agentAccessChangeWords[change];
  if (commandEffect || !operationId) {
    if (receiptError?.code === "outcome_unknown")
      return agentToolFailureResult({
        code: "outcome_unknown",
        message: `${words.message} ${uncertainMutationMessage}`,
        next: change === "changed" ? uncertainMutationNext : uncertainMutationEndedNext,
      });
    // A refusal by the changed access itself, in the Home's fixed words, says it already.
    const refused = receiptError?.message;
    const code = change === "changed" ? accessRefusalCodes.get(refused ?? "") : undefined;
    return agentToolFailureResult(
      code && refused
        ? { code, message: refused, next: null }
        : { code: "access_changed", message: words.message, next: words.next },
    );
  }
  const identity = { operationId };
  if (status === "pending" && change !== "changed") {
    const outcome =
      database && caller?.kind === "connection"
        ? await settleAgentOperationOnAccessEnd(database, caller, operationId, change).catch(
            () => null,
          )
        : null;
    if (!outcome)
      return agentToolRecordResult({
        status: "unknown",
        ...identity,
        next: unknownOperationNext(null),
      });
    status = outcome;
  }
  // The Home's own ending sentences, kept where the work said one of them; nothing else of it.
  const ownEnding =
    receiptError &&
    Object.values(agentOperationEndingWords).some(
      ({ message, next }) => receiptError.message === message && receiptError.next === next,
    )
      ? receiptError
      : undefined;
  switch (status) {
    case "completed":
    case "failed":
      return withheldOperation(operationId, status, change);
    case "refused": {
      return agentToolFailureResult(
        ownEnding
          ? {
              ...ownEnding,
              code: ownEnding.code === "stopped_by_person" ? ownEnding.code : "access_changed",
            }
          : { code: "access_changed", message: words.message, next: "Nothing was sent." },
        undefined,
        { ...identity, status: "refused" },
      );
    }
    case "unknown": {
      const ending =
        typeof receipt?.next === "string" ? agentOperationEndingOf(receipt.next) : null;
      if (ending)
        return agentToolRecordResult({
          status: "unknown",
          ...identity,
          next: unknownOperationNext(ending),
        });
      return agentToolFailureResult(
        ownEnding
          ? {
              ...ownEnding,
              code: ownEnding.code === "stopped_by_person" ? ownEnding.code : "access_changed",
            }
          : {
              code: "access_changed",
              message: words.message,
              next: "Part of it may have happened. Check the current state before doing anything else.",
            },
        undefined,
        { ...identity, status: "unknown" },
      );
    }
    default: {
      // Only a live connection can still be waiting for the person.
      return agentToolRecordResult({
        status,
        ...identity,
        next:
          change === "changed"
            ? `${words.message} Call again with this operationId; it now answers under the changed access.`
            : `${words.message} Its Request no longer stands.`,
      });
    }
  }
}
const maximumTimerMs = 2_147_483_647;
/** Session origin sentinel for Run, Trigger, and Watch callers whose Host is not pinned. */
const internalRunSessionOrigin = "internal://run";
interface McpSession {
  readonly responses: Set<ServerResponse>;
  /** Whose Home, and the connected agent whose lineage this session is under, if any. */
  readonly owner: UserId;
  readonly connectionId: string | null;
  /** The authority its tool list was built for; a change closes the session. */
  readonly authority: string;
  /** When the connection's credential expires, in epoch milliseconds. */
  readonly expiresAt: number | null;
  readonly token: string;
  readonly origin: string;
  readonly key: string;
  readonly kind: AgentCaller["kind"];
  readonly server: McpServer;
  readonly transport: StreamableHTTPServerTransport;
  readonly streams: boolean;
  /** The session id a one-request session serves, which this Host does not hold. */
  readonly detachedId: string | null;
  lastSeenAt: number;
  /** Its Run has ended: it goes with the last answer it still owes. */
  runEnded?: true;
}
export class OpensteerMcpService {
  readonly #sessions = new Map<string, McpSession>();
  readonly #activeSessions = new Set<McpSession>();
  /** Sessions being set up that will be held. */
  #opening = 0;
  /** Sessions whose authority ended, closing once the calls they were answering have answered. */
  readonly #retiring = new Set<McpSession>();
  /** The call each open response answers (`McpCall`). */
  readonly #calls = new WeakMap<ServerResponse, McpCall>();
  readonly #reservations = new Map<string, number>();
  readonly #connectionToolCache = new Map<
    string,
    {
      readonly instructions: string;
      readonly advertisedTools: readonly Tool[];
      readonly registrations: readonly {
        readonly name: string;
        readonly registration: {
          readonly annotations: ReturnType<typeof agentToolAnnotations>;
          readonly description: string;
          readonly title: string;
          readonly inputSchema: z.ZodObject;
        };
      }[];
    }
  >();
  readonly #detachObserve: (() => void) | undefined;
  readonly options: {
    readonly callers: Pick<AgentCallerResolver, "authenticate"> &
      Partial<Pick<AgentCallerResolver, "plugin">>;
    readonly handlers: Partial<AgentToolHandlers>;
    readonly linkOrigin?: () => string | null;
    readonly requestHold?: Pick<RequestHold, "admit" | "wait">;
    readonly pluginExecutions?: Pick<PluginExecutions, "hold"> &
      Partial<Pick<PluginExecutions, "replayOperation">>;
    readonly longRequestHold?: (caller: RunCaller) => Promise<boolean>;
    readonly realtime?: Pick<RealtimeHub, "observe">;
    readonly store: Pick<OpensteerStore, "readTask" | "threadOrigins"> & {
      readonly requests: Pick<OpensteerStore["requests"], "get">;
      readonly database?: OpensteerStore["database"];
    };
    readonly savedLogins?: Pick<SavedLoginService, "replayAgentCredential">;
    /** A failure the caller was told only that something went wrong. */
    readonly onToolError?: (error: unknown, tool: string) => void;
  };
  constructor(options: {
    readonly callers: Pick<AgentCallerResolver, "authenticate"> &
      Partial<Pick<AgentCallerResolver, "plugin">>;
    readonly handlers: Partial<AgentToolHandlers>;
    readonly linkOrigin?: () => string | null;
    readonly requestHold?: Pick<RequestHold, "admit" | "wait">;
    readonly pluginExecutions?: Pick<PluginExecutions, "hold"> &
      Partial<Pick<PluginExecutions, "replayOperation">>;
    readonly longRequestHold?: (caller: RunCaller) => Promise<boolean>;
    readonly realtime?: Pick<RealtimeHub, "observe">;
    readonly store: Pick<OpensteerStore, "readTask" | "threadOrigins"> & {
      readonly requests: Pick<OpensteerStore["requests"], "get">;
      readonly database?: OpensteerStore["database"];
    };
    readonly savedLogins?: Pick<SavedLoginService, "replayAgentCredential">;
    readonly onToolError?: (error: unknown, tool: string) => void;
  }) {
    this.options = options;
    this.#detachObserve = options.realtime?.observe((change) => {
      // Of the frames the Home sends its people, only this one follows a change to a connection's
      // standing (`revalidationFrames`); every other re-checks nothing.
      if (revalidationFrames.has(change.type)) void this.#revalidateConnections();
    });
    // Idle sessions close on time, not only when the next request arrives.
    this.#sweepTimer = setInterval(() => void this.#sweep(), sessionIdleLifetimeMs / 6);
    this.#sweepTimer.unref();
  }
  readonly #sweepTimer: ReturnType<typeof setInterval>;
  /**
   * Connected agents must carry the caller and origin authenticated by the
   * connection route. Runs and programs can arrive on any Host without Origin.
   */
  async handle(
    request: IncomingMessage,
    response: ServerResponse,
    body: unknown,
    token: string,
  ): Promise<void> {
    const authenticatedRequest = request as IncomingMessage & { auth?: AuthInfo };
    const routeAuth = authenticatedRequest.auth;
    const routeCaller = routeAuth?.extra?.caller as AgentCaller | undefined;
    const connectionOrigin = routeAuth?.extra?.connectionOrigin;
    const connectionBinding =
      routeAuth?.token === token &&
      routeCaller?.kind === "connection" &&
      typeof connectionOrigin === "string"
        ? { caller: routeCaller, origin: new URL(connectionOrigin) }
        : undefined;
    const parsedConnectionOrigin = connectionBinding?.origin;
    const sessionOrigin = parsedConnectionOrigin
      ? parsedConnectionOrigin.origin
      : internalRunSessionOrigin;
    try {
      if (parsedConnectionOrigin) {
        assertRequestOrigin(request, parsedConnectionOrigin);
      } else if (request.headers.origin !== undefined) {
        throw new Error("MCP request Origin is not allowed");
      }
    } catch (error) {
      sendJsonRpcError(response, 403, safeMessage(error, safeMessageOptions));
      return;
    }
    const wrongCredentialKind = "MCP credential kind is not allowed on this route";
    if (!connectionBinding && token.startsWith(connectionCredentialPrefix)) {
      sendJsonRpcError(response, 403, wrongCredentialKind);
      return;
    }
    // Before anything waits: a close missed here would leave this response open forever.
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort(new Error("MCP client disconnected")));
    const call: McpCall = { stop: disconnected };
    this.#calls.set(response, call);
    const ended = responseEnded(response);
    let authorization: AgentCaller;
    try {
      authorization = connectionBinding?.caller ?? (await this.options.callers.authenticate(token));
    } catch {
      response.setHeader("www-authenticate", 'Bearer realm="opensteer-agent-tools"');
      sendJsonRpcError(response, 401, "Agent tools authorization is invalid or expired");
      return;
    }
    if (authorization.kind === "connection" && !connectionBinding) {
      sendJsonRpcError(response, 403, wrongCredentialKind);
      return;
    }
    await this.#sweep();
    if (disconnected.signal.aborted) return;
    // The SDK hands this to each tool call as its `authInfo`.
    authenticatedRequest.auth = {
      clientId: authorization.key,
      scopes: [],
      token,
      extra: {
        disconnected: disconnected.signal,
        call,
        caller: connectionBinding
          ? { ...connectionBinding.caller, requestOrigin: connectionBinding.origin.origin }
          : authorization,
      },
    };
    const sessionId = singleHeader(request.headers["mcp-session-id"]);
    let session: McpSession;
    let createdSession = false;
    // Connected-agent MCP is stateless: idle sessions never hold memory or timers, and only
    // in-flight HTTP calls occupy active capacity so multi-thread clients never hit session caps.
    // A Run is served the same way while as many sessions are held as the Host keeps: none that
    // holds one is pushed out.
    let ephemeralInit = false;
    let opened = () => {};

    if (sessionId) {
      let existing = this.#sessions.get(sessionId);
      // Only the caller that holds a session may move it: another caller presenting its id (one it
      // observed) is served apart, and the held session is left as it is.
      if (
        existing &&
        (existing.key !== authorization.key ||
          existing.kind !== authorization.kind ||
          existing.origin !== sessionOrigin)
      )
        existing = undefined;
      // A session's tools were listed for one authority; a changed grant or mode retires it.
      if (existing && existing.authority !== sessionAuthority(authorization)) {
        await this.#closeSession(existing, "changed");
        existing = undefined;
      }
      if (!existing) {
        // Calls still running under this session id were listed for an authority that has moved
        // (a widened grant, a raised mode): its next request is where they learn it, as a held
        // session's would.
        const authority = sessionAuthority(authorization);
        for (const active of this.#activeSessions)
          if (
            active.detachedId === sessionId &&
            active.key === authorization.key &&
            active.authority !== authority
          )
            await this.#closeSession(active, "changed");
        await this.#serveDetached(request, response, body, ended, {
          ...authorization,
          connectionOrigin: parsedConnectionOrigin,
          token,
          sessionId,
        });
        return;
      }
      existing.lastSeenAt = Date.now();
      session = existing;
    } else {
      if (request.method !== "POST" || !isInitializeRequest(body)) {
        sendJsonRpcError(response, 400, "A valid MCP initialization request is required");
        return;
      }
      if (!this.#reserve(authorization)) {
        refuseWhileFull(response, authorization);
        return;
      }
      // With the reservation, before anything waits: starts at the same moment count each other.
      ephemeralInit =
        authorization.kind === "connection" ||
        this.#sessions.size + this.#opening >= maximumSessions;
      if (!ephemeralInit) {
        this.#opening += 1;
        opened = () => {
          this.#opening -= 1;
          opened = () => {};
        };
      }
      try {
        try {
          session = await this.#createSession({
            ...authorization,
            connectionOrigin: parsedConnectionOrigin,
            token,
            ...(ephemeralInit ? { ephemeral: true } : {}),
          });
        } finally {
          // From here the session itself holds the slot: one initialization counts once.
          this.#release(authorization.key);
        }
        createdSession = true;
        // An update or revoke that committed while this session registered must not leave it
        // advertising authority that already changed.
        const current = await this.options.callers.authenticate(token).catch(() => null);
        if (!current || sessionAuthority(current) !== session.authority) {
          opened();
          await this.#closeSession(session, current ? "changed" : undefined);
          sendJsonRpcError(response, 401, "Agent tools authorization is invalid or expired");
          return;
        }
      } catch (error) {
        opened();
        sendJsonRpcError(response, 500, safeMessage(error, safeMessageOptions));
        return;
      }
    }

    const completed = responseLifetime(session, response, ended).then(() => {
      if (session.runEnded && !answering(session)) this.#letGo(session);
    });
    try {
      await session.transport.handleRequest(request, response, body);
      // As in #serveDetached: a stream outlives handleRequest.
      if (ephemeralInit && session.streams) await completed;
    } catch (error) {
      if (createdSession) {
        const initializedId = session.transport.sessionId;
        if (initializedId) this.#sessions.delete(initializedId);
        this.#activeSessions.delete(session);
        await session.server.close().catch(() => undefined);
      }
      if (!response.headersSent) {
        sendJsonRpcError(response, 500, safeMessage(error, safeMessageOptions));
      }
    } finally {
      opened();
      if (ephemeralInit) {
        this.#activeSessions.delete(session);
        await session.server.close().catch(() => undefined);
      }
    }
  }

  async close(): Promise<void> {
    this.#detachObserve?.();
    clearInterval(this.#sweepTimer);
    const sessions = [...this.#activeSessions, ...this.#retiring];
    this.#activeSessions.clear();
    this.#retiring.clear();
    this.#sessions.clear();
    await Promise.allSettled(
      sessions.map(async (session) => {
        for (const response of session.responses) response.destroy();
        await session.server.close();
      }),
    );
  }

  /**
   * Serves one request on a session this Host does not hold for its token: one
   * from before a Host restart, one swept while its Run waited, or one an
   * earlier Run opened in an engine kept running for its Thread's next Run.
   * Engines keep the session they were given rather than initialize again. The
   * request's token is the whole authority, as for any session, and its tool
   * calls are named by its own Run; the session the Host holds for another is
   * neither read nor closed.
   */
  async #serveDetached(
    request: IncomingMessage,
    response: ServerResponse,
    body: unknown,
    ended: Promise<void>,
    input: AgentCaller & {
      readonly token: string;
      readonly connectionOrigin: URL | undefined;
      readonly sessionId: string;
    },
  ): Promise<void> {
    if (request.method === "DELETE") {
      response.writeHead(204).end();
      return;
    }
    if (request.method !== "POST") {
      // There is no server-to-client stream to resume; a POST carries replies.
      response.writeHead(405, { allow: "POST, DELETE" }).end();
      return;
    }
    if (!this.#reserve(input)) {
      refuseWhileFull(response, input);
      return;
    }
    let session: McpSession | undefined;
    try {
      session = await this.#createSession(input);
    } finally {
      this.#release(input.key);
    }
    const completed = responseLifetime(session, response, ended);
    try {
      await session.transport.handleRequest(request, response, body);
      // A stream outlives handleRequest, and this session closes with its one response.
      if (session.streams) await completed;
    } catch (error) {
      if (!response.headersSent) {
        sendJsonRpcError(response, 500, safeMessage(error, safeMessageOptions));
      }
    } finally {
      this.#activeSessions.delete(session);
      await session.server.close().catch(() => undefined);
    }
  }

  /**
   * A session the Host holds, or with `sessionId` a one-request session that
   * serves an id it no longer holds.
   */
  async #createSession(
    input: AgentCaller & {
      readonly token: string;
      readonly connectionOrigin: URL | undefined;
      readonly sessionId?: string;
      readonly ephemeral?: boolean;
    },
  ): Promise<McpSession> {
    let session!: McpSession;
    const longRequestHold =
      input.kind === "run" && (await this.options.longRequestHold?.(input)) === true;
    const enableJsonResponse = !longRequestHold;
    const dnsRebindingOptions =
      input.kind === "connection" && input.connectionOrigin
        ? {
            allowedHosts: [input.connectionOrigin.host],
            allowedOrigins: [input.connectionOrigin.origin],
            enableDnsRebindingProtection: true,
          }
        : {
            enableDnsRebindingProtection: false,
          };
    const transport = new StreamableHTTPServerTransport(
      input.sessionId
        ? {
            ...dnsRebindingOptions,
            enableJsonResponse,
          }
        : input.ephemeral
          ? {
              ...dnsRebindingOptions,
              enableJsonResponse,
              sessionIdGenerator: randomUUID,
            }
          : {
              ...dnsRebindingOptions,
              enableJsonResponse,
              onsessionclosed: (closedId) => {
                this.#sessions.delete(closedId);
              },
              onsessioninitialized: (initializedId) => {
                this.#sessions.set(initializedId, session);
              },
              sessionIdGenerator: randomUUID,
            },
    );
    const server = await this.createServer(input, input.sessionId, longRequestHold);
    try {
      // SDK 1.30's Node transport declares optional callbacks more narrowly
      // than its own Transport interface under exactOptionalPropertyTypes.
      await server.connect(transport as unknown as Transport);
    } catch (error) {
      await server.close().catch(() => undefined);
      throw error;
    }
    session = {
      responses: new Set(),
      owner: input.userId,
      connectionId: callerLineage(input)?.agentConnectionId ?? null,
      authority: sessionAuthority(input),
      expiresAt: input.kind === "connection" ? (input.expiresAt ?? null) : null,
      token: input.token,
      origin: input.connectionOrigin ? input.connectionOrigin.origin : internalRunSessionOrigin,
      key: input.key,
      kind: input.kind,
      lastSeenAt: Date.now(),
      server,
      streams: longRequestHold,
      detachedId: input.sessionId ?? null,
      transport,
    };
    this.#activeSessions.add(session);
    // A held stream never outlives the credential that opened it: a near expiry closes it on
    // time, a distant one is caught by the periodic sweep.
    const untilExpiry =
      input.kind === "connection" && input.expiresAt !== undefined
        ? Math.max(0, input.expiresAt - Date.now())
        : undefined;
    const expiry =
      untilExpiry !== undefined && untilExpiry <= maximumTimerMs
        ? setTimeout(() => void this.#closeSession(session, "expired"), untilExpiry)
        : undefined;
    expiry?.unref();
    transport.onclose = () => {
      clearTimeout(expiry);
      this.#activeSessions.delete(session);
      const id = transport.sessionId;
      if (id) this.#sessions.delete(id);
    };
    return session;
  }

  async createServer(
    caller: AgentCaller,
    detachedSessionId?: string,
    longRequestHold = false,
  ): Promise<McpServer> {
    const deferredProxy = caller.kind === "run" && caller.claims?.toolExposure === "deferred-proxy";
    // Direct and deferred tools answer under the caller authenticated for this request.
    const requestContext = (auth?: AuthInfo) => {
      const call = auth?.extra?.call as McpCall | undefined;
      const authenticated = auth?.extra?.caller as AgentCaller | undefined;
      const activeCaller = authenticated ?? caller;
      return {
        activeCaller,
        identity: {
          ...(authenticated ? { caller: authenticated } : {}),
          ...(call
            ? {
                keyed: (key: string) => (call.operationKey = key),
                observeCommandEffect: (...effect: Parameters<ObserveCommandEffect>) => {
                  call.commandEffect = effect;
                },
                waiting: (waiting: boolean) => (call.waiting = waiting),
              }
            : {}),
        },
        finish: async <Result extends { readonly content: unknown }>(
          result: Result,
          toolName?: string,
        ) =>
          call?.ended
            ? receiptAfterAccessChange(result, await call.ended, {
                caller: activeCaller,
                database: this.options.store.database,
                commandEffect: call.commandEffect,
                checkOperation: toolName
                  ? this.#operationStanding(activeCaller, toolName)
                  : undefined,
                operationKey: call.operationKey,
              })
            : result,
      };
    };
    const bindTool = (
      server: McpServer,
      toolName: string,
      registration: {
        readonly annotations: ReturnType<typeof agentToolAnnotations>;
        readonly description: string;
        readonly title: string;
        readonly inputSchema: z.ZodObject;
      },
    ) => {
      server.registerTool(toolName, registration, async (args, extra) => {
        const disconnected = extra.authInfo?.extra?.disconnected;
        const { identity, finish } = requestContext(extra.authInfo);
        const operationKey = mcpToolCallId(
          caller.key,
          detachedSessionId ?? extra.sessionId,
          extra.requestId,
          toolName,
        );
        const cleanedArgs = deferredProxy ? stripAntigravityToolSummary(args) : args;
        const result = await this.callToolResult(
          extra.authInfo?.token ?? "",
          toolName,
          cleanedArgs,
          {
            toModel: true,
            operationKey,
            ...identity,
            signal:
              disconnected instanceof AbortSignal
                ? AbortSignal.any([extra.signal, disconnected])
                : extra.signal,
            longRequestHold,
          },
        );
        return finish(result, toolName);
      });
    };

    if (caller.kind === "connection") {
      // The grant as the Home holds it is part of the key: what a device covers there (a profile
      // or an app approved since) can change at one revision.
      const cacheKey = `${sessionAuthority(caller)}:${caller.agentConnection?.consentVersion ?? 0}:${coveredServerAccess(caller.grant) ?? ""}:${JSON.stringify(caller.grant)}`;
      let compiled = this.#connectionToolCache.get(cacheKey);
      if (!compiled) {
        const offered = await this.#toolsFor(caller);
        const offeredNames = new Set<string>(offered.map(({ name }) => name));
        const advertisedTools: Tool[] = [];
        const registrations: {
          readonly name: string;
          readonly registration: {
            readonly annotations: ReturnType<typeof agentToolAnnotations>;
            readonly description: string;
            readonly title: string;
            readonly inputSchema: z.ZodObject;
          };
        }[] = [];
        for (const tool of offered) {
          const annotations = agentToolAnnotations(tool);
          const registration = {
            annotations,
            description:
              withoutUnofferedTools(connectionToolDescription(tool, caller.grant), offeredNames) ||
              tool.title,
            title: tool.title,
            inputSchema: z.looseObject({}),
          };
          advertisedTools.push({
            name: tool.name,
            description: registration.description,
            ...(annotations.readOnlyHint ? { annotations: { readOnlyHint: true } } : {}),
            inputSchema: advertisedToolInputSchema({
              input: tool.input,
              advertisedInputSchema: connectionToolSchema(tool, caller.grant),
            }) as Tool["inputSchema"],
          });
          registrations.push({ name: tool.name, registration });
        }
        compiled = {
          instructions: connectionInstructionsFor(caller.grant, offered),
          advertisedTools,
          registrations,
        };
        if (this.#connectionToolCache.size >= maximumToolCacheEntries) {
          const oldest = this.#connectionToolCache.keys().next().value;
          if (oldest !== undefined) this.#connectionToolCache.delete(oldest);
        }
        this.#connectionToolCache.set(cacheKey, compiled);
      }
      const server = new McpServer(
        { name: "opensteer", version: "1.0.0" },
        { maxToolInputElements: 10_000, instructions: compiled.instructions },
      );
      for (const entry of compiled.registrations) bindTool(server, entry.name, entry.registration);
      if (!compiled.advertisedTools.length) server.server.registerCapabilities({ tools: {} });
      const tools = [...compiled.advertisedTools];
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      return server;
    }

    const offered = await this.#toolsFor(caller);
    const server = new McpServer(
      { name: "opensteer", version: "1.0.0" },
      { maxToolInputElements: 10_000 },
    );
    const advertisedTools: Tool[] = [];
    const advertisedByName = new Map<string, Tool>();
    for (const tool of offered) {
      const annotations = agentToolAnnotations(tool);
      const registration = {
        annotations,
        description: tool.description,
        title: tool.title,
        // callTool validates every call against the tool's own schema, so a
        // refusal names its field; the SDK only hands the arguments through.
        inputSchema: z.looseObject({}),
      };
      const advertised: Tool = {
        name: tool.name,
        ...registration,
        inputSchema: advertisedToolInputSchema(tool) as Tool["inputSchema"],
        execution: { taskSupport: "forbidden" },
      };
      advertisedTools.push(advertised);
      advertisedByName.set(tool.name, advertised);
      bindTool(server, tool.name, registration);
    }

    let listedTools: Tool[] = advertisedTools;
    if (deferredProxy) {
      const searchable = advertisedTools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema,
      }));
      server.registerTool(
        TOOL_SEARCH,
        {
          annotations: toolSearchAnnotations,
          description: toolSearchDefinition.description ?? "",
          title: toolSearchAnnotations.title,
          inputSchema: z.looseObject({}),
        },
        async (args, extra) => {
          const { activeCaller, finish } = requestContext(extra.authInfo);
          const record =
            args && typeof args === "object" && !Array.isArray(args)
              ? (args as Record<string, unknown>)
              : undefined;
          const query = typeof record?.query === "string" ? record.query.trim() : "";
          const invalidQuery = (message: string) => ({
            isError: true as const,
            content: [{ type: "text" as const, text: message }],
            structuredContent: { error: { code: "invalid_input", message } },
          });
          const result =
            query.length === 0 || query.length > 500
              ? invalidQuery("query must be a non-empty string up to 500 characters.")
              : await (async () => {
                  // A name in this caller's offer asks for that schema alone.
                  const exact = searchable.find((tool) => tool.name === query.toLowerCase());
                  // Ask the same live, caller-filtered catalog as an ordinary keyword query.
                  const catalog =
                    !exact &&
                    advertisedByName.has("opensteer_commands") &&
                    this.options.handlers.opensteer_commands
                      ? await this.callToolResult(
                          extra.authInfo?.token ?? "",
                          "opensteer_commands",
                          { query },
                          {
                            caller: activeCaller,
                            operationKey: mcpToolCallId(
                              caller.key,
                              detachedSessionId ?? extra.sessionId,
                              extra.requestId,
                              TOOL_SEARCH,
                            ),
                            signal: extra.signal,
                          },
                        )
                      : undefined;
                  const matches = z
                    .object({
                      commands: z.array(z.object({ type: z.string(), title: z.string() })),
                    })
                    .safeParse(catalog?.structuredContent).data?.commands;
                  const tools = searchDeferredTools(exact ? [exact] : searchable, query, matches);
                  if (tools === null) {
                    return invalidQuery(
                      "query must include letters or digits; try a tool name or keyword.",
                    );
                  }
                  return {
                    content: [{ type: "text" as const, text: JSON.stringify({ tools }) }],
                    structuredContent: { tools },
                  };
                })();
          return finish(result);
        },
      );
      server.registerTool(
        TOOL_CALL,
        {
          annotations: toolCallAnnotations,
          description: toolCallDefinition.description ?? "",
          title: toolCallAnnotations.title,
          inputSchema: z.looseObject({}),
        },
        async (args, extra) => {
          const disconnected = extra.authInfo?.extra?.disconnected;
          const { activeCaller, identity, finish } = requestContext(extra.authInfo);
          const record =
            args && typeof args === "object" && !Array.isArray(args)
              ? (args as Record<string, unknown>)
              : undefined;
          const innerName = typeof record?.name === "string" ? record.name.trim() : "";
          const invalidProxy = (message: string) => ({
            isError: true as const,
            content: [{ type: "text" as const, text: message }],
            structuredContent: { error: { code: "invalid_input", message } },
          });
          let result: Awaited<ReturnType<OpensteerMcpService["callToolResult"]>>;
          if (innerName.length === 0) {
            result = invalidProxy("name is required.");
          } else if (innerName === TOOL_CALL || innerName === TOOL_SEARCH) {
            result = invalidProxy(`Cannot invoke '${innerName}' via ${TOOL_CALL}.`);
          } else {
            const rawArgs = record?.arguments;
            if (
              rawArgs !== undefined &&
              (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
            ) {
              result = invalidProxy("arguments must be a JSON object.");
            } else {
              const cleanedArgs = stripAntigravityToolSummary(rawArgs ?? {});
              const operationKey = mcpToolCallId(
                caller.key,
                detachedSessionId ?? extra.sessionId,
                extra.requestId,
                innerName,
              );
              result = await this.callToolResult(
                extra.authInfo?.token ?? "",
                innerName,
                cleanedArgs,
                {
                  toModel: true,
                  operationKey,
                  ...identity,
                  signal:
                    disconnected instanceof AbortSignal
                      ? AbortSignal.any([extra.signal, disconnected])
                      : extra.signal,
                  longRequestHold,
                },
              );
              const expected = advertisedByName.get(innerName);
              const innerSpec = toolNamed(innerName, activeCaller);
              // Attach the expected schema as a separate text block only when input parsing failed,
              // keeping the primary JSON error text intact and avoiding noise on semantic refusals.
              if (
                result.isError &&
                expected &&
                innerSpec &&
                !innerSpec.input.safeParse(cleanedArgs).success &&
                Array.isArray(result.content)
              ) {
                const hint = `Expected inputSchema: ${JSON.stringify(expected.inputSchema)}`;
                const currentBytes = result.content.reduce(
                  (total, part) =>
                    total +
                    (part.type === "text" && typeof part.text === "string"
                      ? Buffer.byteLength(part.text, "utf8")
                      : 0),
                  0,
                );
                if (currentBytes + Buffer.byteLength(hint, "utf8") <= MAX_PROXY_SCHEMA_BYTES) {
                  result = {
                    ...result,
                    content: [...result.content, { type: "text" as const, text: hint }],
                  };
                }
              }
            }
          }
          return finish(result, innerName);
        },
      );
      listedTools = [
        ...advertisedTools.filter((tool) => isProxyDirectTool(tool.name)),
        toolSearchDefinition,
        toolCallDefinition,
      ];
    }

    // A grant may imply no tools at all; the list is still served, empty.
    if (!listedTools.length) server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: listedTools,
    }));
    return server;
  }
  /** The Run relay's input check; it has no connected caller, so `discover` is unknown here. */
  validateToolInput(name: string, value: unknown): unknown {
    const tool = toolNamed(name);
    if (!tool) throw unknownTool();
    return tool.input.parse(value);
  }

  async callToolResult(
    bearer: string,
    name: string,
    args: unknown,
    identity: {
      /** Only MCP replies go straight to the model. Scripts can discard their results. */
      readonly toModel?: true;
      readonly operationKey: string;
      readonly signal?: AbortSignal;
      readonly caller?: AgentCaller;
      readonly longRequestHold?: boolean;
      /** Told the key of the operation this call runs, once it is known. */
      readonly keyed?: (key: string) => void;
      readonly observeCommandEffect?: ObserveCommandEffect;
      readonly waiting?: ObserveWaiting;
      /** `false`: return `pending` at once rather than wait for the person's answer. */
      readonly hold?: false;
      /** Refuse a tool that does more than read, as within a surface that only reads. */
      readonly readOnly?: true;
    },
  ) {
    return this.#callToolResult(
      name,
      args,
      bearer ? identity : { operationKey: identity.operationKey },
      () => {
        if (!bearer) throw new Error("MCP authorization is missing");
        return this.options.callers.authenticate(bearer);
      },
    );
  }

  pluginCaller(userId: UserId, connectionId: AgentConnectionId) {
    if (!this.options.callers.plugin) throw unknownTool();
    return this.options.callers.plugin(userId, connectionId);
  }

  async listInternalTools(caller: AgentCaller) {
    const offered = await this.#toolsFor(caller);
    const names = new Set(offered.map(({ name }) => name));
    const tools = [
      ...offered,
      ...agentTools.filter(({ name }) => !names.has(name) && pluginHomeReadOffered(caller, name)),
    ];
    return tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description:
        caller.kind === "connection"
          ? connectionToolDescription(tool, caller.grant)
          : tool.description,
      inputSchema:
        caller.kind === "connection"
          ? advertisedToolInputSchema({
              input: tool.input,
              advertisedInputSchema: connectionToolSchema(tool, caller.grant),
            })
          : advertisedToolInputSchema(tool),
    }));
  }

  callInternalToolResult(
    caller: AgentCaller,
    resolveCaller: () => Promise<AgentCaller>,
    name: string,
    args: unknown,
    identity: {
      readonly operationKey: string;
      readonly signal?: AbortSignal;
      readonly hold?: false;
      /** Refuse a tool that does more than read, as within a surface that only reads. */
      readonly readOnly?: true;
    },
  ) {
    return this.#callToolResult(name, args, { ...identity, caller }, resolveCaller, true);
  }

  /** Every answer to a tool call, given as its caller stands now (`receiptAfterAccessChange`). */
  async #callToolResult(
    name: string,
    args: unknown,
    identity: Parameters<OpensteerMcpService["callToolResult"]>[3],
    resolveCaller: () => Promise<AgentCaller>,
    pluginHome = false,
  ) {
    const call: {
      caller?: AgentCaller;
      commandEffect?: McpCall["commandEffect"];
      operationKey?: string;
    } = {};
    const result = await this.#toolResult(
      name,
      args,
      {
        ...identity,
        keyed: (key) => {
          call.operationKey = key;
          identity.keyed?.(key);
        },
        observeCommandEffect: (type, readStatus) => {
          // Both ways a receipt is made read the same status, once.
          let status: ReturnType<typeof readStatus> | undefined;
          const read = () => (status ??= readStatus());
          call.commandEffect = [type, read];
          identity.observeCommandEffect?.(type, read);
        },
      },
      resolveCaller,
      pluginHome,
      (admitted) => (call.caller = admitted),
    );
    const change = call.caller && (await this.#changeSince(call.caller, name));
    return change
      ? receiptAfterAccessChange(result, change, {
          ...call,
          database: this.options.store.database,
          checkOperation: this.#operationStanding(call.caller, name),
        })
      : result;
  }

  /**
   * What happened to the access a connected agent's call was admitted with; one that can't be
   * read has ended.
   */
  async #changeSince(caller: AgentCaller, tool: string): Promise<AgentAccessChange | null> {
    const database = this.options.store.database;
    if (caller.kind !== "connection" || !database) return null;
    return connectionChangeSince(database, caller.userId, {
      agentConnectionId: caller.connectionId,
      grantRevision: caller.grantRevision,
      accessMode: caller.accessMode,
    }).catch((error: unknown) => {
      this.options.onToolError?.(error, tool);
      return "ended" as const;
    });
  }

  async #toolResult(
    name: string,
    args: unknown,
    identity: Parameters<OpensteerMcpService["callToolResult"]>[3],
    resolveCaller: () => Promise<AgentCaller>,
    pluginHome: boolean,
    admitted: (caller: AgentCaller) => void,
  ) {
    let tool = toolNamed(name);
    const present =
      name === "plugin_call" || name === "plugin_execute" || name === "plugin_resume"
        ? presentPluginToolResult
        : agentToolRecordResult;
    const admittedAt = Date.now();
    const signal = identity.signal ?? new AbortController().signal;
    let failureCaller: AgentCaller | undefined;
    try {
      const currentCaller = identity.caller ?? (await resolveCaller());
      failureCaller = currentCaller;
      tool = toolNamed(name, currentCaller);
      const pluginHold =
        currentCaller.kind === "run" &&
        ["plugin_call", "plugin_execute", "plugin_resume"].includes(name) &&
        this.options.pluginExecutions
          ? {
              caller: currentCaller,
              service: this.options.pluginExecutions,
              steersAtAdmission: (await this.options.requestHold?.admit(currentCaller)) ?? 0,
            }
          : null;
      const hold =
        currentCaller.kind === "run" && requestTools.has(name) && this.options.requestHold
          ? {
              caller: currentCaller,
              service: this.options.requestHold,
              steersAtAdmission: await this.options.requestHold.admit(currentCaller),
            }
          : null;
      const delivery: RequestDelivery | undefined =
        identity.toModel && name === "opensteer_request_read" ? {} : undefined;
      const answered = await abortableToolResult(
        this.#callTool(
          resolveCaller,
          name,
          args,
          {
            caller: currentCaller,
            operationKey: identity.operationKey,
            signal,
            ...(identity.keyed ? { keyed: identity.keyed } : {}),
            ...(identity.observeCommandEffect
              ? { observeCommandEffect: identity.observeCommandEffect }
              : {}),
            ...(identity.waiting ? { waiting: identity.waiting } : {}),
            ...(pluginHome ? { resolveCaller } : {}),
            ...(identity.hold === false ? { hold: false as const } : {}),
            ...(identity.readOnly ? { readOnly: true as const } : {}),
          },
          pluginHome,
          delivery,
          admitted,
        ),
        signal,
      );
      const context = await this.presentationContext(currentCaller, pluginHome);
      const { tools } = context;
      const visible =
        typeof answered === "string" ? answered : withoutUnofferedGuidance(answered, tools, name);
      const result =
        !pluginHome && currentCaller.kind === "connection" && typeof visible !== "string"
          ? pendingGuidance(visible, this.options.linkOrigin)
          : visible;
      // A text result is the whole answer, sent once as written.
      // Each result goes out once, in the shape a model reads best: text as
      // written, a provider's content (text, images, its error) as it came,
      // and a record as JSON with its structured copy.
      if (typeof result === "string") return { content: [{ type: "text" as const, text: result }] };
      if (tool?.output === ComputerUseOutputSchema) {
        const script = ComputerUseOutputSchema.parse(result);
        const structuredContent =
          !pluginHome && currentCaller.kind === "connection" && script.structuredContent
            ? pendingGuidance(script.structuredContent, this.options.linkOrigin)
            : script.structuredContent;
        const { status, operationId, next, ending } = structuredContent ?? {};
        if (
          currentCaller.kind !== "connection" ||
          typeof status !== "string" ||
          typeof operationId !== "string"
        )
          return script;
        const receipt = {
          status,
          operationId,
          ...(typeof next === "string" ? { next } : {}),
          ...(typeof ending === "string" ? { ending } : {}),
        };
        return {
          ...script,
          structuredContent,
          content: [
            ...script.content,
            { type: "text" as const, text: `Receipt: ${JSON.stringify(receipt)}` },
          ],
        };
      }
      if (pluginHold && result.status === "pending" && typeof result.executionId === "string") {
        const held = await whileWaiting(
          identity.waiting,
          pluginHold.service.hold({
            caller: pluginHold.caller,
            record: result,
            admittedAt,
            steersAtAdmission: pluginHold.steersAtAdmission,
            signal,
            limitMs:
              (identity.longRequestHold ??
              (await this.options.longRequestHold?.(pluginHold.caller)))
                ? requestHoldLimitMs
                : shortRequestHoldMs,
          }),
        );
        return present(withoutUnofferedGuidance(held, tools, name));
      }
      if (
        hold &&
        typeof result.requestId === "string" &&
        result.onPending !== "notify" &&
        result.onPending !== "return"
      ) {
        const held = await whileWaiting(
          identity.waiting,
          hold.service.wait({
            caller: hold.caller,
            result,
            tool: name,
            tools,
            admittedAt,
            steersAtAdmission: hold.steersAtAdmission,
            signal,
            limitMs:
              (identity.longRequestHold ?? (await this.options.longRequestHold?.(hold.caller)))
                ? requestHoldLimitMs
                : shortRequestHoldMs,
          }),
        );
        if (held) return present(withoutUnofferedGuidance(held.record, tools, name));
      }
      if (name === "discover" && "error" in result) {
        // A completed inventory read can return a missing item. Its receipt would reveal
        // which lookups reached a device, so conceal it exactly like a refused lookup.
        const error = discover.output.shape.error.parse(result.error);
        if (error?.code === "not_found") return agentToolFailureResult(error, context);
        return { ...present(result), isError: true as const };
      }
      if (delivery?.claim) {
        const delivered = present({ ...result, deliveredHere: true });
        const fallback = present({ ...result, deliveredHere: false });
        return (await delivery.claim()) ? delivered : fallback;
      }
      return present(result);
    } catch (error) {
      const parsed =
        error instanceof OpensteerError && error.reason === "unknown-tool"
          ? undefined
          : tool?.input.safeParse(args);
      const access =
        parsed?.success && tool && "readsOnly" in tool && tool.readsOnly?.(parsed.data as never)
          ? "read"
          : (tool?.access ?? "write");
      const failure = agentToolFailure(
        error instanceof AgentOperationFailure ? error.cause : error,
        access,
        // Only a device's own refusal names a Device; nothing is read for any other failure.
        failureCaller && namesDevice(error instanceof AgentOperationFailure ? error.cause : error)
          ? await this.#visibleDevices(failureCaller)
          : () => false,
        // Under a connection's grant: the connection, or a Run in its lineage (AD11).
        failureCaller ? callerLineage(failureCaller) !== null : false,
      );
      if (failure.code === internalToolFailureCode && !signal.aborted)
        this.options.onToolError?.(error, name);
      // The shape of the tool as this caller is offered it. Work under a connection's grant is told
      // only what was refused: its tools are narrowed in more ways than their schemas say.
      const offered =
        error instanceof z.ZodError &&
        parsed?.success === false &&
        failureCaller &&
        callerLineage(failureCaller) === null
          ? (await this.#toolsFor(failureCaller)).find((spec) => spec.name === name)
          : undefined;
      const expected = offered && inputShape(expectedToolInputSchema(offered), args);
      return agentToolFailureResult(
        expected ? { ...failure, next: `Expected ${expected}` } : failure,
        failureCaller ? await this.presentationContext(failureCaller, pluginHome) : undefined,
        error instanceof AgentOperationFailure || error instanceof ToolBlockedError
          ? error.receipt
          : undefined,
      );
    }
  }

  async callTool(
    bearer: string,
    name: string,
    value: unknown,
    identity: {
      readonly operationKey: string;
      readonly signal?: AbortSignal;
      readonly caller?: AgentCaller;
      /**
       * How the Home re-resolves a caller it holds no bearer for (a messaging bridge): the same
       * live re-check a signed-in caller gets before its effect.
       */
      readonly resolveCaller?: () => Promise<AgentCaller>;
      /** Told the key of the operation this call runs, once it is known. */
      readonly keyed?: (key: string) => void;
      readonly observeCommandEffect?: ObserveCommandEffect;
      readonly waiting?: ObserveWaiting;
      /** `false`: return `pending` at once rather than wait for the person's answer. */
      readonly hold?: false;
      /** Refuse a tool that does more than read, as within a surface that only reads. */
      readonly readOnly?: true;
    },
  ): Promise<Record<string, unknown> | string> {
    return this.#callTool(
      identity.resolveCaller ?? (() => this.options.callers.authenticate(bearer)),
      name,
      value,
      identity,
    );
  }

  async #callTool(
    authenticate: () => Promise<AgentCaller>,
    name: string,
    value: unknown,
    identity: Parameters<OpensteerMcpService["callTool"]>[3],
    pluginHome = false,
    delivery?: RequestDelivery,
    admitted?: (caller: AgentCaller) => void,
  ): Promise<Record<string, unknown> | string> {
    let caller = identity.caller ?? (await authenticate());
    // Stop holds for every call a connected agent makes, a repeat of a finished one included,
    // before anything of the call is read: from the read that signed this call in (`stopped`), or
    // else from its standing read again as the agent acting itself. Either refuses until the
    // person resumes it (`AgentStopped`).
    if (caller.kind === "connection" && this.options.store.database) {
      if (caller.stopped === undefined)
        caller = await connectionAsItStands(this.options.store.database, caller);
      else if (caller.stopped) throw new AgentStopped();
    }
    admitted?.(caller);
    const found = toolNamed(name, caller);
    if (!found) throw await this.#unknownToolFor(caller, name);
    const tool = found;
    const checkOffering = () => {
      if (caller.kind !== "connection") return;
      if (pluginHome && pluginHomeReadOffered(caller, tool.name)) return;
      return this.assertToolOffered(caller, name);
    };
    await checkOffering();
    const input = parseToolInput(tool, caller, value);
    if (!this.options.handlers[tool.name])
      throw new OpensteerError({
        code: "not_found",
        message: "This tool is unavailable on this Host",
      });
    const toolReads =
      tool.access === "read" || ("readsOnly" in tool && tool.readsOnly?.(input as never) === true);
    if (identity.readOnly && !toolReads)
      throw new OpensteerError({
        code: "forbidden",
        reason: "read-only-call",
        message: `${tool.name} may change something, and this plugin call only reads.`,
      });
    let key = toolOperationKey(caller, input, identity.operationKey);
    const database = this.options.store.database;
    let resume: Awaited<ReturnType<typeof findAgentOperation>>;
    const operationId = "operationId" in input ? input.operationId : undefined;
    identity.signal?.throwIfAborted();
    if (operationId && caller.kind !== "connection")
      throw new OpensteerError({
        code: "bad_request",
        message: "operationId is for connected agents only.",
      });
    if (operationId && (!connectionDirectTools.has(name) || !database))
      throw hiddenTarget("Operation is unavailable.", "not_found");
    if (caller.kind === "connection" && connectionDirectTools.has(name) && database) {
      let row = await findAgentOperation(database, {
        userId: caller.userId,
        agentConnectionId: caller.connectionId,
        identity: operationId ? { id: operationId } : { key },
      });
      if (operationId && !row) throw hiddenTarget("Operation is unavailable.", "not_found");
      // A replay is a call: nothing of its row is returned unless the connection may still reach
      // its target under the grant it holds now. Outside it, any replay (by operationId or by
      // operationKey alone) reads exactly as an unknown operation and never reuses the key to run
      // a new effect.
      if (row && !(await this.#reachable(caller, row)))
        throw hiddenTarget("Operation is unavailable.", "not_found");
      if (row) {
        assertOperationArguments(row, operationArgumentDigest(name, input));
        key = row.operationKey;
        identity.keyed?.(key);
        resume = row;
        throwIfMacStopped(row);
        if (row.state === "refused")
          throw new AgentOperationFailure(agentOperationRefusal(row.decision, row.ending), {
            operationId: row.id,
            status: "refused",
            ...(row.ending ? { ending: row.ending } : {}),
          });
        const base = {
          operationId: row.id,
          ...(row.ending ? { ending: row.ending } : {}),
        };
        if (row.state === "unknown" || row.state === "failed" || row.state === "completed") {
          const connection = caller;
          await withAgentOperationReceipt(database, row, () =>
            this.assertToolOffered(connection, name),
          );
          const status = row.state;
          if (
            (status === "failed" || status === "unknown") &&
            tool.output === ComputerUseOutputSchema
          ) {
            const error = storedScriptError(row);
            if (error) {
              const grant = row.target.grant;
              return endedScriptOutput(
                {
                  ...base,
                  status,
                  ...(grant.kind === "browser-profile" ? { profileId: grant.profileId } : {}),
                  next:
                    status === "unknown"
                      ? unknownOperationNext(row.ending, storedUnknownWords(row))
                      : failedScriptNext(row.resultSummary, error),
                },
                error,
              );
            }
          }
          const request =
            status === "completed" && name === "ask_person" && row.requestId
              ? await this.options.store.requests.get(row.requestId)
              : null;
          if (request && !(await operationAccessHeld(database, row)))
            return { ...base, status, next: agentWithheldNext("completed", "changed") };
          const answer =
            request?.status === "fulfilled" && request.response?.kind === "form"
              ? request.response.answers.question_1?.[0]
              : undefined;
          const plugin =
            status === "completed" &&
            (name === "plugin_call" || name === "plugin_execute" || name === "plugin_resume")
              ? await withAgentOperationReceipt(database, row, async () =>
                  this.options.pluginExecutions?.replayOperation?.(
                    connection,
                    row,
                    identity.signal,
                  ),
                )
              : undefined;
          // A filled credential is handed again only while the work it was filled for is open.
          const credential =
            status === "completed" &&
            (name === "saved_login_request" || name === "card_request") &&
            (await agentWorkOpen(database, row))
              ? await withAgentOperationReceipt(database, row, async () =>
                  this.options.savedLogins?.replayAgentCredential(row.id),
                )
              : undefined;
          const receipt = {
            ...plugin,
            ...credential,
            ...(name === "plugin_resume" && plugin?.status === "pending"
              ? {}
              : { operationId: base.operationId }),
            ...(row.ending ? { ending: row.ending } : {}),
            status: plugin?.status ?? status,
            ...(answer !== undefined ? { answer } : {}),
            ...(status === "completed"
              ? {
                  summary:
                    name === "ask_person"
                      ? { answers: answer === undefined ? 0 : 1 }
                      : agentResultSummary(row),
                  ...(name === "ask_person" && row.requestId
                    ? {
                        requestId: row.requestId,
                        link: formatReferenceLink(row.requestId, "Request"),
                        ...(answer === undefined
                          ? { next: "The question closed without an answer." }
                          : {}),
                      }
                    : {}),
                  ...(name === "browser_connect" ? { next: browserConnectCompletedNext } : {}),
                }
              : {
                  next:
                    status !== "unknown"
                      ? "The operation failed. Check the target before repeating a change."
                      : name === "computer_use" && row.effect === "read" && !row.ending
                        ? "Opensteer lost the result of this read, which could not send input to the device."
                        : unknownOperationNext(row.ending, storedUnknownWords(row)),
                }),
          };
          if (tool.output === ComputerUseOutputSchema)
            return {
              content: [
                {
                  type: "text",
                  text: "next" in receipt ? receipt.next : "This script already ran.",
                },
              ],
              structuredContent: receipt,
            };
          return receipt;
        }
      }
    }
    // A rejected replay must never acquire a receipt just by guessing an operation key.
    if (!resume) identity.keyed?.(key);
    const check = async () => {
      identity.signal?.throwIfAborted();
      if (caller.kind === "connection") await checkOffering();
      const access = toolReads ? "read" : tool.access;
      const queue =
        caller.kind === "connection" &&
        tool.name === "opensteer_task_send" &&
        "delivery" in input &&
        input.delivery === "queue";
      const targets = await this.#targets(caller, tool, input, access !== "read" || queue);
      toolAccess[queue ? "read" : access](caller, targets);
      if (
        caller.kind !== "connection" &&
        !(await this.#toolsFor(caller)).some((spec) => spec.name === tool.name)
      )
        throw unavailableTool(caller, tool.name);
      const authorize = this.options.handlers[tool.name]?.authorize as
        ((call: ToolCall<typeof tool.name>) => Promise<void>) | undefined;
      await authorize?.({
        caller,
        input,
        operationKey: key,
        ...(identity.signal ? { signal: identity.signal } : {}),
      });
    };
    const invoke = async () => {
      const liveCaller = async () => {
        identity.signal?.throwIfAborted();
        // A connected agent is re-read by its connection's standing, never by the bearer this
        // call arrived with: that access token may expire or rotate while the work runs.
        caller =
          caller.kind === "connection" && !identity.resolveCaller && database
            ? await connectionAsItStands(database, caller)
            : await authenticate();
        await check();
        return caller;
      };
      const call: ToolCall<typeof tool.name> = {
        ...(delivery ? { delivery } : {}),
        checkLive: async () => {
          await liveCaller();
        },
        ...(tool.name === "discover" || tool.name === "opensteer_request_read"
          ? { liveCaller }
          : {}),
        caller,
        input,
        operationKey: key,
        ...(identity.signal ? { signal: identity.signal } : {}),
        ...(identity.observeCommandEffect
          ? { observeCommandEffect: identity.observeCommandEffect }
          : {}),
        ...(identity.waiting ? { waiting: identity.waiting } : {}),
        // A plugin page waits for the result itself. Only a connected agent can
        // tell the person where to answer and then resume the operation.
        ...(identity.hold === false ||
        (!pluginHome &&
          caller.kind === "connection" &&
          !operationId &&
          name !== "plugin_resume" &&
          connectionDirectTools.has(name))
          ? { hold: false as const }
          : {}),
      };
      // A registry key fixes both schemas and the handler. Parsing above supplies
      // the corresponding member of the input union to the exhaustive map.
      const handler = this.options.handlers[tool.name] as (
        call: ToolCall<typeof tool.name>,
      ) => Promise<unknown>;
      identity.signal?.throwIfAborted();
      const raw = await handler(call).catch((error: unknown) => {
        // The chat bridge accepts only a completed handoff and handles failures itself.
        if (caller.kind === "connection" && caller.chat) throw error;
        const decision = taskChangeReceipt(error);
        if (decision && (name.startsWith("opensteer_task_") || name === "opensteer_request_answer"))
          return decision;
        throw error;
      });
      identity.signal?.throwIfAborted();
      const outputSchema =
        caller.kind === "connection" && name === "plugin_resume"
          ? pluginResumeConnectionOutput
          : tool.output;
      const output = outputSchema.safeParse(
        /^(opensteer_(task|delegation|subagent|request|automation|app)_|person_)/.test(tool.name)
          ? productToolOutput(raw)
          : raw,
      );
      // A result outside the contract is the Host's fault, never the caller's arguments.
      // Field paths only: a value could be anything the tool returned.
      if (!output.success)
        throw new Error(
          `Opensteer produced an invalid result for this tool at ${[
            ...new Set(output.error.issues.map(({ path }) => path.join(".") || "(result)")),
          ].join(", ")}`,
        );
      return (
        caller.kind === "connection" &&
        caller.agentConnection?.principalKind !== "plugin" &&
        name.startsWith("opensteer_task_")
          ? withoutRequestCounts(output.data)
          : output.data
      ) as Record<string, unknown> | string;
    };
    const perform = async () => {
      await check();
      return invoke();
    };
    return resume && database ? withAgentOperationReceipt(database, resume, perform) : perform();
  }

  /** Refuses a tool this caller's current authority does not offer. */
  /**
   * Before an earlier result of this call is returned again: the same checks the call itself
   * passed (tool offered, task targets, the tool's own target authorization), under the caller's
   * authority now.
   */
  async authorizeReplay(caller: AgentCaller, name: string, value: unknown): Promise<void> {
    const found = toolNamed(name, caller);
    if (!found) throw await this.#unknownToolFor(caller, name);
    const tool = found;
    if (caller.kind === "connection") await this.assertToolOffered(caller, name);
    const input = parseToolInput(tool, caller, value);
    const access = "readsOnly" in tool && tool.readsOnly?.(input as never) ? "read" : tool.access;
    const queue =
      caller.kind === "connection" &&
      tool.name === "opensteer_task_send" &&
      "delivery" in input &&
      input.delivery === "queue";
    const targets = await this.#targets(caller, tool, input, access !== "read" || queue);
    toolAccess[queue ? "read" : access](caller, targets);
    if (caller.kind !== "connection") await this.assertToolOffered(caller, name);
    const authorize = this.options.handlers[tool.name]?.authorize as
      ((call: ToolCall<typeof tool.name>) => Promise<void>) | undefined;
    await authorize?.({
      caller,
      input,
      operationKey: toolOperationKey(caller, input, `replay:${name}`),
    });
  }
  async assertToolOffered(caller: AgentCaller, name: string): Promise<void> {
    if (!toolNamed(name, caller)) throw unknownTool();
    if (!(await this.#toolsFor(caller)).some((spec) => spec.name === name))
      throw caller.kind === "connection" ? unknownTool() : unavailableTool(caller, name);
  }
  async #unknownToolFor(caller: AgentCaller, name: string): Promise<OpensteerError> {
    // Kept for 0.1.808: a tool it retired names what replaced it only when this caller is offered
    // that replacement; otherwise it reads identically to a name that never existed.
    const retired = retiredTool(name);
    if (retired) {
      const replacement = toolNamed(retired.now, caller);
      if (
        replacement &&
        (await this.#toolsFor(caller)).some((spec) => spec.name === replacement.name)
      )
        return new OpensteerError({ code: "bad_request", message: retired.message });
    }
    return unknownTool();
  }
  /**
   * The person's Devices a failure may name to this caller: of what its connection lineage is lent
   * now. Without the Home's database to read the rule, a selected grant learns of none.
   */
  async #visibleDevices(caller: AgentCaller): Promise<(deviceId: string) => boolean> {
    const database = this.options.store.database;
    if (database)
      return lentDevice(
        await lentNow(caller, (owner, grant) => shownDeviceThings(database, owner, grant)),
      );
    return callerLineage(caller)?.grant.scope === "selected" ? () => false : () => true;
  }

  /** The catalog used for the call, including the extra reads on the plugin bridge. */
  async presentationContext(caller: AgentCaller, pluginHome = false) {
    const tools = new Set<string>((await this.#toolsFor(caller)).map(({ name }) => name));
    if (pluginHome)
      for (const { name } of agentTools) if (pluginHomeReadOffered(caller, name)) tools.add(name);
    if (caller.kind === "run" && caller.claims?.toolExposure === "deferred-proxy") {
      tools.add(TOOL_SEARCH);
      tools.add(TOOL_CALL);
    }
    return { tools, underGrant: callerLineage(caller) !== null };
  }

  async #toolsFor(caller: AgentCaller) {
    const grant =
      callerLineage(caller)?.grant ?? (caller.kind === "connection" ? caller.grant : undefined);
    const coveredPluginAccess = coveredServerAccess(grant);
    const offered = toolsFor({
      ...caller,
      // The same grant-derived set a lineage Run's dispatch plan carries.
      ...(grant ? { grant } : {}),
      ...(coveredPluginAccess ? { coveredPluginAccess } : {}),
      ...(caller.kind === "run" && caller.claims?.capabilities
        ? { capabilities: caller.claims.capabilities }
        : {}),
      personalContext:
        caller.kind === "run" && caller.claims?.personalContext !== undefined
          ? caller.claims.personalContext
          : caller.kind === "connection" ||
            lineageAllowsPersonalContext(caller.agentConnection ?? null),
    });
    if (caller.kind !== "connection") return offered;
    // Direct work only for a connection whose consent covers it: the same predicate its calls
    // are refused by (B5). A connection with no row read reads as consenting to none.
    const direct = consentAllowsDirectWork(caller.agentConnection?.consentVersion ?? 0);
    return offered.filter(({ name }) => direct || !connectionDirectTools.has(name));
  }
  /**
   * The tasks a call names, read as its caller reads them. For a change (`write`), a task the
   * caller's lineage may not change (with Everything, another connected agent's) reads as one that
   * does not exist, before its state or its mode is looked at: every write tool refuses it the
   * same way, in the words a missing task gets.
   */
  async #targets(
    caller: AgentCaller,
    tool: AgentTool,
    input: object,
    write: boolean,
  ): Promise<Thread[]> {
    const ids: Thread["id"][] = [];
    const record = input as Record<string, unknown>;
    const add = async (value: unknown) => {
      const id = ThreadIdSchema.safeParse(value);
      if (id.success) ids.push(id.data);
    };
    for (const field of tool.targetFields ?? []) await add(record[field]);
    const targets = this.options.handlers[tool.name]?.targets as
      ((call: ToolCall<typeof tool.name>) => Promise<readonly string[]>) | undefined;
    if (targets)
      for (const value of await targets({ caller, input } as ToolCall<typeof tool.name>))
        await add(value);
    const lineage = callerLineage(caller);
    const selected = lineage?.grant.scope === "selected" ? lineage.agentConnectionId : undefined;
    const writableBy =
      write && lineage && selected === undefined ? lineage.agentConnectionId : undefined;
    return Promise.all(
      [...new Set(ids)].map(async (id) => {
        // A task its caller may not read is refused here as a task that does not exist is, in the
        // same words.
        const thread = await this.options.store.readTask(id, caller.userId, {
          ...(selected === undefined ? {} : { lineageConnectionId: selected }),
          ...(writableBy === undefined ? {} : { writableBy }),
        });
        // One refusal; agentToolFailure says it as not_found to every caller under a grant.
        if (!thread) throw hiddenTarget("Task is unavailable");
        return thread;
      }),
    );
  }
  /**
   * One slot for a request that has no held session, taken synchronously, so the bound is atomic.
   * What is being answered or set up counts, on held sessions too; a session held between requests
   * does not, nor does the stream an engine listens on, nor a call that only waits: in a team
   * whose members wait for each other, the ones they wait for must still get in.
   * Connected agents share every slot but the Runs' reserve, each up to its own bound, and the
   * last `maximumConnectionInFlight` of the shared ones only while holding fewer than
   * `lastSharedSlotsShare`.
   */
  #reserve(caller: AgentCaller): boolean {
    const reserved = [...this.#reservations.values()].reduce((sum, count) => sum + count, 0);
    const between = (session: McpSession) =>
      !answering(session) && this.#sessions.get(session.transport.sessionId ?? "") === session;
    const busy = [...this.#activeSessions].filter((s) => !between(s));
    const waiting = Math.min(busy.filter((s) => this.#onlyWaits(s)).length, maximumWaiting);
    const count = busy.length - waiting + reserved;
    const own =
      [...this.#activeSessions].filter((s) => s.key === caller.key).length +
      (this.#reservations.get(caller.key) ?? 0);
    const shared = maximumSessions - reservedForRuns;
    if (
      count >= maximumSessions ||
      (caller.kind === "connection" &&
        (own >= maximumConnectionInFlight ||
          count >= shared ||
          (count >= shared - maximumConnectionInFlight && own >= lastSharedSlotsShare)))
    )
      return false;
    this.#reservations.set(caller.key, (this.#reservations.get(caller.key) ?? 0) + 1);
    return true;
  }
  /**
   * A Run ended, and an engine seldom says goodbye: its sessions are held no longer. One still
   * answering a call, or being set up, goes with its last answer.
   */
  endRun(runId: RunId): void {
    for (const session of this.#activeSessions) {
      if (session.kind !== "run" || session.key !== `run:${runId}`) continue;
      session.runEnded = true;
      if (!answering(session)) this.#letGo(session);
    }
  }
  /** Ends a held session; one that serves a single request ends with it. */
  #letGo(session: McpSession): void {
    if (this.#sessions.get(session.transport.sessionId ?? "") === session)
      void this.#closeSession(session, "ended");
  }
  #onlyWaits(session: McpSession): boolean {
    const calls = [...session.responses].filter((response) => response.req?.method === "POST");
    return calls.length > 0 && calls.every((response) => this.#calls.get(response)?.waiting);
  }
  #release(key: string) {
    const reservation = this.#reservations.get(key);
    if (reservation === 1) this.#reservations.delete(key);
    else if (reservation) this.#reservations.set(key, reservation - 1);
  }
  /**
   * A connected agent's sessions, and those of work in its lineage, end when its authority ends or
   * changes; a new session lists the tools its grant now implies. A standing that could not be
   * read ends nothing: the session is kept and the next such change reads it again, while each
   * hand-off and each command still checks its caller and refuses when it cannot.
   */
  async #revalidateConnections() {
    await Promise.allSettled(
      [...this.#activeSessions]
        .filter((s) => s.kind === "connection" || s.authority !== "")
        .map(async (session) => {
          const current = await this.#standing(session).then(
            (standing) => ({ standing }),
            () => null,
          );
          if (current === null || current.standing === session.authority) return;
          // Still standing: its grant or mode moved, either way. Otherwise, as it stands.
          await this.#closeSession(session, current.standing ? "changed" : undefined);
        }),
    );
  }
  /**
   * Where a session's lineage stands now, as its authority is written: null when its connection
   * is definitely not live; a throw when that could not be read.
   */
  async #standing(session: McpSession): Promise<string | null> {
    const database = this.options.store.database;
    if (session.connectionId && database) {
      // A connected agent's session stands by its connection, never by the access token it
      // opened with: that token expires within the hour and the agent refreshes it.
      // A stopped agent's session stays open: it is refused call by call until the person resumes it.
      const live = await readLiveAgentConnectionRow(
        database,
        session.owner,
        session.connectionId,
        false,
        { acting: false },
      );
      if (!live) return null;
      const standing = `${live.id}:${live.grantRevision}:${live.accessMode}`;
      if (session.kind === "connection") return standing;
      // Work in its lineage holds the least mode in it, which its own credential resolves.
      if (live.grantRevision !== Number(session.authority.split(":")[1])) return standing;
    }
    return sessionAuthority(await this.options.callers.authenticate(session.token));
  }
  /** Closes every session held by a connection or by work in its lineage. */
  async closeLineage(connectionId: string, minimumGrantRevision?: number): Promise<void> {
    await Promise.allSettled(
      [...this.#activeSessions]
        .filter(({ authority }) => {
          const [id, revision] = authority.split(":");
          return (
            id === connectionId &&
            (minimumGrantRevision === undefined || Number(revision) < minimumGrantRevision)
          );
        })
        .map((session) =>
          this.#closeSession(session, minimumGrantRevision !== undefined ? "changed" : undefined),
        ),
    );
  }
  /**
   * A session whose authority ended takes nothing new at once (its credential no longer
   * authenticates, and it is no longer found), and from then on writes only an ending on the calls
   * it is answering (`McpCall.ended`). Streams carry no call's answer and end now.
   */
  async #closeSession(session: McpSession, change?: AgentAccessChange) {
    this.#activeSessions.delete(session);
    for (const [id, held] of this.#sessions) if (held === session) this.#sessions.delete(id);
    this.#retiring.add(session);
    // What happened, as the caller knows it, or as the connection now stands.
    const known = change ? Promise.resolve(change) : this.#changeOf(session);
    for (const response of session.responses) {
      const call = this.#calls.get(response);
      if (call) call.ended ??= known;
      if (response.req?.method !== "POST") response.destroy();
    }
    void this.#retire(session, known).catch(() => undefined);
  }
  /** Whether a connection may still reach a stored operation's target, under its grant now. */
  async #reachable(
    caller: Extract<AgentCaller, { kind: "connection" }>,
    row: { readonly target: AgentOperationTarget },
  ): Promise<boolean> {
    const grantTarget = agentOperationGrantTarget(row.target);
    if (grantTarget.kind === "device") return true;
    const database = this.options.store.database;
    if (!database) return false;
    const execution = await admitExecution(database, {
      ownerUserId: caller.userId,
      subject: { kind: "connection", agentConnectionId: caller.connectionId },
      ...(grantTarget.kind === "browser-profile" ? { grantTarget } : {}),
      allowWhileHomeHeld: true,
    }).catch((error: unknown) => {
      if (error instanceof AgentStopped) throw error;
      return null;
    });
    if (execution === null) return false;
    if (grantTarget.kind === "browser-profile") return true;
    return reachesTarget(database, execution, grantTarget);
  }
  #operationStanding(
    caller: AgentCaller | undefined,
    toolName: string,
  ): CheckOperationStanding | undefined {
    const database = this.options.store.database;
    if (caller?.kind !== "connection" || !database) return undefined;
    return async (identity) => {
      if ("key" in identity && !connectionDirectTools.has(toolName)) return null;
      const row = await findAgentOperation(database, {
        userId: caller.userId,
        agentConnectionId: caller.connectionId,
        identity,
      });
      if (!row) return "id" in identity ? "hidden" : null;
      // A second call may already have sent the work our call saw waiting. Its receipt
      // belongs to this agent, even when the target itself can no longer be named.
      switch (row.state) {
        case "handed-off":
        case "unknown":
          return { operationId: row.id, status: "unknown", next: unknownOperationNext(row.ending) };
        case "completed":
        case "failed":
          return { operationId: row.id, status: row.state };
      }
      return waitingOperationStanding(database, row, {
        offersAskPerson: (grant, mode) => grantOffersTool(grant, "ask_person", mode),
        calledNames: calledPluginToolNames,
        accessTarget: async (id) => {
          const request = await this.options.store.requests.get(id);
          const proposal = request?.command && storedProposal(request.command);
          return proposal?.type === "access.set" ? accessChangeTarget(proposal.change) : null;
        },
      });
    };
  }
  /** What happened to a session's access, read from its connection's standing. */
  async #changeOf(session: McpSession): Promise<AgentAccessChange> {
    const database = this.options.store.database;
    if (!session.connectionId || !database) return "ended";
    const after = await connectionAfterChange(database, session.owner, session.connectionId).catch(
      () => null,
    );
    return after === "live"
      ? "changed"
      : after === "revoked"
        ? "disconnected"
        : after === "expired"
          ? "expired"
          : "ended";
  }
  /**
   * A call that runs an operation the change is stopping (handed off, here) returns that work's
   * own ending within a short grace; every other call (a read, a wait, a request not yet an
   * operation) is ended with the refusal at once; what still does not answer is cut.
   */
  async #retire(session: McpSession, known: Promise<AgentAccessChange>) {
    const change = await known;
    const ended = new OpensteerError({
      code: "forbidden",
      reason: "authority-changed",
      message: agentAccessChangeWords[change].message,
    });
    const answered = async (responses: readonly ServerResponse[], ms: number) => {
      const open = responses.map((response) =>
        response.writableFinished || response.destroyed ? undefined : once(response, "close"),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(open),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    };
    const end = (responses: readonly ServerResponse[]) => {
      for (const response of responses) this.#calls.get(response)?.stop.abort(ended);
    };
    const calls = [...session.responses];
    const keys = calls.flatMap((response) => this.#calls.get(response)?.operationKey ?? []);
    const stopping = new Set(
      keys.length && this.options.store.database
        ? (
            await this.options.store.database
              .selectFrom("agentOperations")
              .select("operationKey")
              .where("operationKey", "in", keys)
              .where("state", "=", "handed-off")
              .execute()
          ).map(({ operationKey }) => operationKey)
        : [],
    );
    const work = calls.filter((response) =>
      stopping.has(this.#calls.get(response)?.operationKey ?? ""),
    );
    end(calls.filter((response) => !work.includes(response)));
    if (work.length) await answered(work, retiringCallGraceMs);
    if (!this.#retiring.has(session)) return;
    end([...session.responses]);
    if (session.responses.size) await answered([...session.responses], retiringRefusalGraceMs);
    if (!this.#retiring.delete(session)) return;
    for (const response of session.responses) response.destroy();
    await session.server.close();
  }
  async #sweep(now = Date.now()): Promise<void> {
    const expired = [...this.#sessions.entries()].filter(
      ([, session]) =>
        (session.expiresAt !== null && session.expiresAt <= now) ||
        (session.responses.size === 0 && now - session.lastSeenAt > sessionIdleLifetimeMs),
    );
    // A session whose credential expired ends as any ended session does: its calls read why.
    for (const [, session] of expired)
      void this.#closeSession(
        session,
        session.expiresAt !== null && session.expiresAt <= now ? "expired" : "ended",
      );
  }
}

const unknownToolMessage = "Unknown Opensteer tool";

function unknownTool() {
  return new OpensteerError({
    code: "not_found",
    reason: "unknown-tool",
    message: unknownToolMessage,
  });
}

/**
 * Why a tool is not offered. A connected agent cannot ask for more access itself: the person
 * widens its grant under Connected agents, and the refusal says so.
 */
function unavailableTool(caller: AgentCaller, name: string): OpensteerError {
  if (
    caller.kind !== "connection" &&
    name === "browser_connect" &&
    (caller.accessMode === "approval-required" || caller.accessMode === "auto-accept-edits")
  )
    return new OpensteerError({
      code: "forbidden",
      message: "Raw browser control cannot pause for approval.",
      next: "Use browser_use to submit a script on one profile for review.",
    });
  const family = agentToolFamilies[name as keyof typeof agentToolFamilies];
  if (caller.kind === "connection" && family === "widen")
    return new OpensteerError({
      code: "forbidden",
      message:
        "A connected agent cannot ask for more access. The person widens what this agent may use under Connected agents.",
    });
  return new OpensteerError({
    code: "forbidden",
    message: "This tool is unavailable to this caller",
  });
}

/**
 * A connected agent's caller as its connection stands now, from the one statement of its standing
 * (`liveAgentConnection`), keyed by its connection: refused once it is revoked, expired or ended,
 * and while the person has it stopped.
 */
async function connectionAsItStands(
  database: NonNullable<OpensteerStore["database"]>,
  caller: Extract<AgentCaller, { kind: "connection" }>,
): Promise<Extract<AgentCaller, { kind: "connection" }>> {
  const live = await liveAgentConnection(database, caller.userId, caller.connectionId, {
    acting: true,
  });
  return {
    ...caller,
    accessMode: live.accessMode,
    grant: live.grant,
    grantRevision: live.grantRevision,
    agentConnection: {
      agentConnectionId: live.agentConnectionId,
      grant: live.grant,
      grantRevision: live.grantRevision,
      consentVersion: live.consentVersion,
      accessMode: live.accessMode,
      // What kind of principal it is decides what it is offered (a plugin's own Home reads).
      ...(live.principalKind ? { principalKind: live.principalKind } : {}),
      bridgeSenders: live.bridgeSenders ?? null,
    },
  };
}

/**
 * The frames after which a session's standing may have moved. Its standing is its connection's
 * row (live, grant revision, mode: `connectionState`), and every change to that row is announced
 * with `host.connections-changed`: a person's connection command (`server.ts`), a refresh token's
 * reuse revoking it (`onRevoked`), a chat's account or computer approval changing
 * (`onConnectionsChanged`, the messaging channels). Expiry and Disconnect also end the lineage
 * directly (`closeLineage`). What a covering resource covers is not part of a session's authority:
 * each admission reads it.
 */
const revalidationFrames: ReadonlySet<string> = new Set(["host.connections-changed"]);

function sessionAuthority(caller: AgentCaller): string {
  const lineage = callerLineage(caller);
  return lineage ? `${lineage.agentConnectionId}:${lineage.revision}:${caller.accessMode}` : "";
}

function coveredServerAccess(grant: AgentGrant | undefined) {
  if (!grant) return;
  const servers = coveredPluginServers(grant);
  return servers.some(({ access }) => access === "read-write")
    ? "read-write"
    : servers.length
      ? "read"
      : undefined;
}

/** Whether a session has a call to answer. The stream an engine listens on carries no answer. */
function answering(session: McpSession): boolean {
  return [...session.responses].some((response) => response.req?.method === "POST");
}

function responseEnded(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const ended = () => {
      response.off("finish", ended);
      response.off("close", ended);
      resolve();
    };
    response.once("finish", ended);
    response.once("close", ended);
  });
}

async function responseLifetime(
  session: McpSession,
  response: ServerResponse,
  ended: Promise<void>,
): Promise<void> {
  session.responses.add(response);
  await ended;
  session.responses.delete(response);
  session.lastSeenAt = Date.now();
}

function assertRequestOrigin(request: IncomingMessage, allowed: URL): void {
  if (singleHeader(request.headers.host) !== allowed.host) {
    throw new Error("MCP request Host is not allowed");
  }
  if (
    request.headers.origin !== undefined &&
    singleHeader(request.headers.origin) !== allowed.origin
  ) {
    throw new Error("MCP request Origin is not allowed");
  }
}

function singleHeader(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === "string" || value === undefined) return value;
  return value.length === 1 ? value[0] : undefined;
}

/**
 * Every slot is taken and nothing was started. A Run's proxy reads a 503 as a gateway that failed
 * with the outcome unknown; under 429 the engine is told what happened, in these words.
 */
function refuseWhileFull(response: ServerResponse, caller: AgentCaller): void {
  sendJsonRpcError(
    response,
    caller.kind === "connection" ? 503 : 429,
    `Opensteer is answering ${maximumSessions} calls, as many as it can at once. This one was not started; try it again in a moment.`,
  );
}

function sendJsonRpcError(response: ServerResponse, status: number, message: string): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ error: { code: -32_000, message }, id: null, jsonrpc: "2.0" }));
}

const safeMessageOptions = { fallback: "Opensteer tool request failed" } as const;

async function abortableToolResult<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    throw signal.reason;
  }
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([work, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** A device's own refusal (its switch, offline, asleep, stopped), which may name the Device. */
function namesDevice(error: unknown): boolean {
  return (
    error instanceof OpensteerError &&
    (error.reason === "device-access-off" ||
      error.reason === "device-offline" ||
      error.reason === "device-asleep" ||
      error.reason === "device-stopped")
  );
}
