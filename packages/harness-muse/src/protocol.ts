import { Connection, MspError, ProtocolError, type DuplexTransport } from "@muse-code/sdk";
import {
  createStderrTailCollector,
  noopProtocolLogger,
  spawnSupervised,
  waitForStderrTail,
  type HarnessProcessLaunchWrapper,
  type ProviderProtocolLogger,
  type StderrTailCollector,
  type SupervisedProcess,
} from "@opensteer/harness";
import { engineDiagnosticSecrets } from "@opensteer/shared/safeMessage";
import { z } from "zod";
import type {
  ApprovalDecideParams,
  ApprovalDecideResult,
  ApprovalListPendingParams,
  ApprovalRequestParams,
  ApprovalUpdatedParams,
  InitializeParams,
  InitializeResult,
  Item,
  ItemReadOutputParams,
  SkillListParams,
  ModelListParams,
  ModelListResult,
  SessionCompactParams,
  SessionForkParams,
  SessionLeaveParams,
  SessionListParams,
  SessionReadParams,
  SessionRenameParams,
  SessionResumeParams,
  SessionResumeResult,
  SessionSetApprovalModeParams,
  SessionSetApprovalModeResult,
  SessionSetModelParams,
  SessionSetReasoningEffortParams,
  SessionStartParams,
  SessionStartResult,
  SubagentOwnerReasonParams,
  SubscriptionUsage,
  TurnCancelParams,
  TurnCompletedParams,
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResult,
  TurnSteerParams,
  TurnSteerResult,
  TurnUnqueueParams,
  UserInputAnswerParams,
  UserInputCancelParams,
  UserInputClarifyParams,
  UserInputInterruptParams,
  UserInputRequestParams,
  ViewPageParams,
  ViewSubscribeParams,
  ViewUnsubscribeParams,
  WorkflowCancelParams,
  WorkflowPauseParams,
  WorkflowResumeParams,
} from "./generated/msp.js";

export type {
  ApprovalChoice,
  ApprovalDecideParams,
  ApprovalDecideResult,
  ApprovalRequestParams,
  ApprovalResolvedParams,
  ApprovalUpdatedParams,
  InitializeParams,
  InitializeResult,
  Item,
  ItemReadOutputParams,
  ModelCatalogEntry,
  ModelListParams,
  ModelListResult,
  ReasoningEffort,
  SessionConfig,
  SessionMcpServerConfig,
  SessionResumeParams,
  SessionResumeResult,
  SessionSetApprovalModeParams,
  SessionSetModelParams,
  SessionStartParams,
  SessionStartResult,
  SubscriptionUsage,
  TokenUsage,
  TurnCompletedParams,
  TurnInputPart,
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResult,
  TurnSteerParams,
  TurnSteerResult,
  TurnUnqueueParams,
  UserInputAnswer,
  UserInputAnswerParams,
  UserInputQuestion,
  UserInputRequestParams,
  UserInputSettledParams,
  ViewGapParams,
  WorkflowCancelParams,
  WorkflowChild,
} from "./generated/msp.js";

export const defaultMuseRequestTimeoutMs = 30_000;
export const defaultMuseInterruptTimeoutMs = 3_000;

/** Strictly typed MSP query/request methods (no `commandId`). */
export interface MuseRequestParamsMap {
  readonly initialize: InitializeParams;
  readonly "approval/listPending": ApprovalListPendingParams;
  readonly "item/readOutput": ItemReadOutputParams;
  readonly "model/list": ModelListParams;
  readonly "skill/list": SkillListParams;
  readonly "session/list": SessionListParams;
  readonly "session/read": SessionReadParams;
  readonly "usage/read": Record<string, never>;
  /** Experimental MSP method (ADR 32563 D6); takes empty params. */
  readonly "usage/refresh": Record<string, never>;
  readonly "view/page": ViewPageParams;
  readonly "view/subscribe": ViewSubscribeParams;
  readonly "view/unsubscribe": ViewUnsubscribeParams;
}

export type MuseRequestMethod = keyof MuseRequestParamsMap;

/** Strictly typed MSP command methods (auto-supplied `commandId`). */
export interface MuseCommandParamsMap {
  readonly "approval/decide": Omit<ApprovalDecideParams, "commandId">;
  readonly "session/compact": Omit<SessionCompactParams, "commandId">;
  readonly "session/fork": Omit<SessionForkParams, "commandId">;
  readonly "session/leave": Omit<SessionLeaveParams, "commandId">;
  readonly "session/rename": Omit<SessionRenameParams, "commandId">;
  readonly "session/resume": Omit<SessionResumeParams, "commandId">;
  readonly "session/setApprovalMode": Omit<SessionSetApprovalModeParams, "commandId">;
  readonly "session/setModel": Omit<SessionSetModelParams, "commandId">;
  readonly "session/setReasoningEffort": Omit<SessionSetReasoningEffortParams, "commandId">;
  readonly "session/start": Omit<SessionStartParams, "commandId">;
  readonly "subagent/interrupt": Omit<SubagentOwnerReasonParams, "commandId">;
  readonly "subagent/stop": Omit<SubagentOwnerReasonParams, "commandId">;
  readonly "turn/cancel": Omit<TurnCancelParams, "commandId">;
  readonly "turn/interrupt": Omit<TurnInterruptParams, "commandId">;
  readonly "turn/start": Omit<TurnStartParams, "commandId">;
  readonly "turn/steer": Omit<TurnSteerParams, "commandId">;
  readonly "turn/unqueue": Omit<TurnUnqueueParams, "commandId">;
  readonly "userInput/answer": Omit<UserInputAnswerParams, "commandId">;
  readonly "userInput/cancel": Omit<UserInputCancelParams, "commandId">;
  readonly "userInput/clarify": Omit<UserInputClarifyParams, "commandId">;
  readonly "userInput/interrupt": Omit<UserInputInterruptParams, "commandId">;
  readonly "workflow/cancel": Omit<WorkflowCancelParams, "commandId">;
  readonly "workflow/pause": Omit<WorkflowPauseParams, "commandId">;
  readonly "workflow/resume": Omit<WorkflowResumeParams, "commandId">;
}

export type MuseCommandMethod = keyof MuseCommandParamsMap;

export class MuseRequestTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number, message = `Muse Code ${method} timed out`) {
    super(message);
    this.name = "MuseRequestTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

const nonEmptyString = z.string().min(1);
const nonnegativeInteger = z.number().int().nonnegative();

export const MuseInitializeResultSchema = z.looseObject({
  grantedCapabilities: z.array(z.string()),
  museHome: z.string(),
  schema: z.looseObject({ version: z.number().int() }),
  serverInfo: z.looseObject({ name: z.string(), version: z.string() }),
});

export const MuseModelListResultSchema = z.looseObject({
  models: z.array(
    z.looseObject({
      contextLimit: z.number().int().positive().nullable(),
      defaultReasoningEffort: z.string().optional(),
      description: z.string().nullable(),
      displayLabel: z.string(),
      isActive: z.boolean(),
      isDefault: z.boolean(),
      modelId: nonEmptyString,
      outputLimit: z.number().int().positive().nullable(),
      providerId: z.string(),
      reasoningEffortVariants: z
        .array(z.looseObject({ description: z.string().optional(), tier: z.string() }))
        .optional(),
      variants: z.union([z.array(z.string()), z.literal("unknown")]).optional(),
    }),
  ),
  profileId: z.string().nullable(),
  providerId: z.string(),
  source: z.string(),
});

const museSessionSchema = z.looseObject({
  activeTurnId: z.string().nullable(),
  modelId: z.string().nullable().optional(),
  sessionId: nonEmptyString,
  status: z.string(),
  workspaceRoot: z.string().optional(),
});

export const MuseSessionStartResultSchema = z.looseObject({
  session: museSessionSchema,
  viewCursor: z.string(),
});

export const MuseSessionResumeResultSchema = z.looseObject({
  history: z.looseObject({
    mode: z.string().optional(),
    noneReason: z.string().optional(),
  }),
  pendingRequests: z.array(z.unknown()),
  session: museSessionSchema,
  viewCursor: z.string(),
});

export const MuseTurnStartResultSchema = z.looseObject({
  commandId: nonEmptyString,
  disposition: nonEmptyString,
  startedNewTurn: z.boolean(),
  status: z.string(),
  turnId: nonEmptyString,
});

export const MuseTurnSteerResultSchema = z.looseObject({
  commandId: nonEmptyString,
  status: z.string(),
  turnId: nonEmptyString,
});

export const MuseSetApprovalModeResultSchema = z.looseObject({
  applyOutcome: z.string(),
  commandId: nonEmptyString,
  effectiveMode: z.looseObject({ mode: z.string() }),
  status: z.string(),
});

export const MuseApprovalDecideResultSchema = z.looseObject({
  approvalId: nonEmptyString,
  commandId: nonEmptyString,
  status: z.string(),
  terminal: z.boolean(),
});

export const MuseItemSchema = z.looseObject({
  args: z.string().optional(),
  callId: z.string().optional(),
  childSessionId: z.string().optional(),
  children: z
    .array(
      z.looseObject({
        attempt: z.number().int().positive(),
        childId: nonEmptyString,
        durationMs: z.number().finite().optional(),
        failureKind: z.string().optional(),
        failureReason: z.string().optional(),
        label: z.string().optional(),
        phase: z.string().optional(),
        resultRef: z.string().optional(),
        status: z.string(),
        terminal: z.string().optional(),
      }),
    )
    .optional(),
  commandText: z.string().optional(),
  controlStatus: z.string().optional(),
  entryId: z.string().optional(),
  exitCode: z.number().int().optional(),
  failureReason: z.string().optional(),
  fallbackText: z.string().optional(),
  finalSummary: z.string().optional(),
  itemId: nonEmptyString,
  kind: nonEmptyString,
  objective: z.string().optional(),
  result: z.looseObject({ summary: z.string(), text: z.string().optional() }).optional(),
  revision: z.number().int().positive(),
  role: z.string().optional(),
  status: nonEmptyString,
  subagentId: z.string().optional(),
  summary: z.array(z.string()).optional(),
  text: z.string().optional(),
  tool: z.string().optional(),
  turnId: z.string().nullable().optional(),
  visibleOutput: z.string().optional(),
  workflowRunId: z.string().optional(),
  scriptId: z.string().optional(),
  message: z.string().optional(),
});

export const MuseItemReadOutputSchema = z.object({
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]),
});

export const MuseItemEventSchema = z.looseObject({ item: MuseItemSchema });
export const MuseItemDeltaSchema = z.looseObject({
  delta: z.string(),
  field: z.string().optional(),
  itemId: nonEmptyString,
  sessionId: nonEmptyString,
});

const museTokenUsageSchema = z.looseObject({
  cacheReadTokens: nonnegativeInteger.optional(),
  cacheWriteTokens: nonnegativeInteger.optional(),
  cachedTokens: nonnegativeInteger,
  inputTokens: nonnegativeInteger,
  outputTokens: nonnegativeInteger,
  reasoningTokens: nonnegativeInteger,
});

export const MuseSessionTokenUsageSchema = z.looseObject({
  promptTokens: nonnegativeInteger,
  sessionId: nonEmptyString,
  totalTokens: nonnegativeInteger,
  turnId: nonEmptyString,
  usage: museTokenUsageSchema,
});

export const MuseTurnCompletedSchema = z.looseObject({
  error: z
    .looseObject({
      kind: z.string(),
      message: z.string(),
      quota: z.looseObject({ resetsAtMs: z.number().finite() }).optional(),
      retryable: z.boolean(),
    })
    .optional(),
  reason: z.string().optional(),
  sessionId: nonEmptyString,
  terminal: z.string(),
  turnId: nonEmptyString,
  usage: museTokenUsageSchema.optional(),
});

const museApprovalChoiceSchema = z.looseObject({
  acceptsFeedback: z.boolean().optional(),
  choiceId: nonEmptyString,
  decision: nonEmptyString,
  label: z.string(),
  scope: z.string(),
});

const museApprovalRequirementRefSchema = z.looseObject({
  approvalId: nonEmptyString,
  sourceIndex: nonnegativeInteger,
});

const museApprovalSubagentOriginSchema = z.looseObject({
  childRunId: nonEmptyString,
  childSessionId: nonEmptyString,
  subagentId: nonEmptyString,
});

const museApprovalSubjectSchema = z.looseObject({
  access: z.string().optional(),
  command: z.string().optional(),
  host: z.string().optional(),
  kind: z.string(),
  path: z.string().optional(),
  target: z.string().optional(),
});

export const MuseApprovalRequestSchema = z.looseObject({
  approvalId: nonEmptyString,
  availableChoices: z.array(museApprovalChoiceSchema),
  currentRequirementId: museApprovalRequirementRefSchema,
  itemId: nonEmptyString,
  rawArgs: z.string(),
  sessionId: nonEmptyString,
  subagentOrigin: museApprovalSubagentOriginSchema.optional(),
  subject: museApprovalSubjectSchema,
  toolCallId: nonEmptyString,
  toolName: nonEmptyString,
  turnId: nonEmptyString,
});

export const MuseApprovalUpdatedSchema = z.looseObject({
  approvalId: nonEmptyString,
  availableChoices: z.array(museApprovalChoiceSchema),
  change: z.looseObject({ kind: z.string() }).optional(),
  currentRequirementId: museApprovalRequirementRefSchema,
  sessionId: nonEmptyString,
  subagentOrigin: museApprovalSubagentOriginSchema.optional(),
  subject: museApprovalSubjectSchema,
});

export const MuseApprovalResolvedSchema = z.looseObject({
  approvalId: nonEmptyString,
  decision: z.string().optional(),
  sessionId: nonEmptyString.optional(),
  turnId: z.string().optional(),
});

export const MuseUserInputRequestSchema = z.looseObject({
  itemId: nonEmptyString,
  questions: z.array(
    z.looseObject({
      header: z.string(),
      id: nonEmptyString,
      options: z.array(
        z.looseObject({ description: z.string().optional(), label: nonEmptyString }),
      ),
      question: z.string(),
      selection: z.looseObject({
        maxSelections: z.number().int().positive().optional(),
        minSelections: z.number().int().nonnegative().optional(),
        mode: z.enum(["single", "multiple"]),
      }),
    }),
  ),
  sessionId: nonEmptyString,
  toolCallId: nonEmptyString,
  toolName: nonEmptyString,
  turnId: nonEmptyString,
  userInputId: nonEmptyString,
});

export const MuseUserInputSettledSchema = z.looseObject({
  outcome: z.string().optional(),
  sessionId: nonEmptyString.optional(),
  userInputId: nonEmptyString,
});

export const MuseViewGapSchema = z.looseObject({
  after: z.string(),
  next: z.string(),
  sessionId: nonEmptyString,
});

export const MuseSessionViewHealthChangedSchema = z.looseObject({
  health: nonEmptyString,
  noneReason: z.string().optional(),
  sessionId: nonEmptyString,
});

export const MuseSubscriptionUsageSchema = z.looseObject({
  observedAtMs: z.number().positive().finite(),
  tier: z.string(),
  weekly: z.looseObject({
    resetsAtMs: z.number().positive().finite(),
    usedPercent: z.number().nonnegative().finite(),
  }),
  window: z.looseObject({
    resetsAtMs: z.number().positive().finite(),
    usedPercent: z.number().nonnegative().finite(),
    windowDurationMins: z.number().positive().finite(),
  }),
});

/**
 * `usage/refresh` (experimental, ADR 32563 D6). `subscriptionActive: false` is a Meta login with no
 * subscription — pay-as-you-go or none — so it never says the account cannot run. `usage` is read
 * separately and leniently: an unreadable observation is simply absent.
 */
export const MuseUsageRefreshResultSchema = z.looseObject({
  subscriptionActive: z.boolean().optional(),
  tierDisplayName: z.string().optional(),
  usage: z.unknown().optional(),
});

export interface MuseHostOptions {
  readonly maxOutputBytes?: number;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly interruptTimeoutMs?: number;
  readonly protocolLogger?: ProviderProtocolLogger;
  readonly requestedCapabilities?: readonly string[];
  readonly requestTimeoutMs?: number;
  /** Opts this connection into experimental MSP methods (`usage/refresh`). */
  readonly experimentalApi?: boolean;
  readonly signal?: AbortSignal;
  readonly onNotification: (method: string, params: unknown) => void;
  readonly onProtocolError: (error: ProtocolError) => void;
  readonly onServerRequest: (method: string, params: unknown) => Promise<Record<string, unknown>>;
  readonly startupTimeoutMs: number;
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
}

/** A supervised Muse host using the SDK's transport-only connection with typed, bounded RPCs. */
export class MuseHost {
  readonly connection: Connection;
  readonly exited: SupervisedProcess["exited"];
  readonly initializeResult: InitializeResult;
  readonly stderrTail: StderrTailCollector;
  readonly #process: SupervisedProcess;
  readonly #requestTimeoutMs: number;
  readonly #interruptTimeoutMs: number;
  readonly #protocolLogger: ProviderProtocolLogger;
  readonly #markForceClose: () => void;
  #closePromise: Promise<void> | undefined;

  private constructor(
    process: SupervisedProcess,
    connection: Connection,
    initializeResult: InitializeResult,
    stderrTail: StderrTailCollector,
    options: {
      readonly interruptTimeoutMs: number;
      readonly markForceClose: () => void;
      readonly protocolLogger: ProviderProtocolLogger;
      readonly requestTimeoutMs: number;
    },
  ) {
    this.#process = process;
    this.connection = connection;
    this.initializeResult = initializeResult;
    this.stderrTail = stderrTail;
    this.exited = process.exited;
    this.#requestTimeoutMs = options.requestTimeoutMs;
    this.#interruptTimeoutMs = options.interruptTimeoutMs;
    this.#protocolLogger = options.protocolLogger;
    this.#markForceClose = options.markForceClose;
  }

  static async open(options: MuseHostOptions): Promise<MuseHost> {
    const protocolLogger = options.protocolLogger ?? noopProtocolLogger;
    const requestTimeoutMs = options.requestTimeoutMs ?? defaultMuseRequestTimeoutMs;
    const interruptTimeoutMs = options.interruptTimeoutMs ?? defaultMuseInterruptTimeoutMs;
    const launch = options.wrapProcessLaunch({
      args: options.args,
      cwd: options.cwd,
      environment: options.environment,
      executable: options.executable,
    });
    const process =
      launch.start?.(options.signal) ??
      spawnSupervised({
        ...launch,
        ...(options.maxOutputBytes === undefined
          ? { output: "raw" }
          : { maxOutputBytes: options.maxOutputBytes }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    process.child.stdin.on("error", () => undefined);
    const stderrTail = createStderrTailCollector(process.stderr, {
      protocolLogger,
      secrets: engineDiagnosticSecrets(launch.environment),
    });
    let forceClose = false;
    const transport = supervisedTransport(process, () => forceClose);
    const connection = new Connection(transport);
    connection.onNotification((notification) => {
      if (notification.method !== "item/delta") {
        protocolLogger.logIncoming(notification.method, notification.params);
      }
      try {
        options.onNotification(notification.method, notification.params);
      } catch (error) {
        protocolLogger.logMeta("notification.handler_error", {
          error: error instanceof Error ? error.message : String(error),
          method: notification.method,
          params: notification.params,
        });
      }
    });
    connection.onServerRequest(async (request) => {
      protocolLogger.logIncoming(request.method, request.params);
      return options.onServerRequest(request.method, request.params);
    });
    connection.onProtocolError((error) => {
      protocolLogger.logMeta("protocol.error", {
        ...(error.line === undefined ? {} : { line: error.line }),
        message: error.message,
      });
      options.onProtocolError(error);
    });
    try {
      const initParams: InitializeParams = {
        capabilities: {
          ...(options.experimentalApi ? { experimentalApi: true } : {}),
          requestedCapabilities: [...(options.requestedCapabilities ?? ["sessionMcp"])],
        },
        clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
      };
      protocolLogger.logOutgoing("initialize", initParams);
      const raw = await deadline(
        connection.request("initialize", toWireRecord(initParams)),
        options.startupTimeoutMs,
        () =>
          new MuseRequestTimeoutError(
            "initialize",
            options.startupTimeoutMs,
            "Muse Code initialization timed out",
          ),
      );
      const initializeResult = MuseInitializeResultSchema.parse(raw) as unknown as InitializeResult;
      if (initializeResult.schema.version !== 1) {
        throw new ProtocolError("Muse Code returned an unsupported MSP schema version");
      }
      protocolLogger.logOutgoing("initialized");
      connection.notify("initialized");
      await deadline(
        connection.flush(),
        options.startupTimeoutMs,
        () =>
          new MuseRequestTimeoutError(
            "initialized",
            options.startupTimeoutMs,
            "Muse Code initialization flush timed out",
          ),
      );
      return new MuseHost(process, connection, initializeResult, stderrTail, {
        interruptTimeoutMs,
        markForceClose: () => {
          forceClose = true;
        },
        protocolLogger,
        requestTimeoutMs,
      });
    } catch (error) {
      forceClose = true;
      await connection.close().catch(() => undefined);
      await process.terminate(0).catch(() => undefined);
      const stderr = await waitForStderrTail(stderrTail, 250);
      const detail = collapseStderrTail(stderr);
      if (detail && error instanceof Error && !(error instanceof MspError)) {
        protocolLogger.logMeta("startup.failed", {
          error: error.message,
          stderr: detail,
        });
        if (!error.message.includes(detail)) {
          if (error instanceof MuseRequestTimeoutError) {
            throw new MuseRequestTimeoutError(
              error.method,
              error.timeoutMs,
              `${error.message}: ${detail}`,
            );
          }
          if (error instanceof ProtocolError) {
            throw new ProtocolError(`${error.message}: ${detail}`, error.line);
          }
          throw new Error(`${error.message}: ${detail}`, { cause: error });
        }
      }
      throw error;
    }
  }

  mintCommandId(): string {
    return this.connection.mintCommandId();
  }

  async request<M extends MuseRequestMethod>(
    method: M,
    params: MuseRequestParamsMap[M],
    options?: { readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
    this.#protocolLogger.logOutgoing(method, params);
    return deadline(this.connection.request(method, toWireRecord(params)), timeoutMs, () => {
      this.#protocolLogger.logMeta("rpc.timeout", { method, timeoutMs });
      return new MuseRequestTimeoutError(method, timeoutMs);
    });
  }

  async command<M extends MuseCommandMethod>(
    method: M,
    params: MuseCommandParamsMap[M],
    options?: { readonly commandId?: string; readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const commandId = options?.commandId ?? this.mintCommandId();
    const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
    this.#protocolLogger.logOutgoing(method, { ...params, commandId });
    return deadline(
      this.connection.command(method, toWireRecord(params), {
        commandId,
        maxAttempts: 1,
      }),
      timeoutMs,
      () => {
        this.#protocolLogger.logMeta("rpc.timeout", { method, timeoutMs });
        return new MuseRequestTimeoutError(method, timeoutMs);
      },
    );
  }

  async startTurn(
    params: Omit<TurnStartParams, "commandId">,
    options?: { readonly commandId?: string; readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const commandId = options?.commandId ?? this.mintCommandId();
    const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs;
    this.#protocolLogger.logOutgoing("turn/start", { ...params, commandId });
    return deadline(
      this.connection.command("turn/start", toWireRecord(params), {
        commandId,
        maxAttempts: 3,
        retryDelay: async () => undefined,
      }),
      timeoutMs,
      () => {
        this.#protocolLogger.logMeta("rpc.timeout", { method: "turn/start", timeoutMs });
        return new MuseRequestTimeoutError("turn/start", timeoutMs);
      },
    );
  }

  unqueueTurn(
    params: Omit<TurnUnqueueParams, "commandId">,
    options?: { readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    return this.command("turn/unqueue", params, {
      timeoutMs: options?.timeoutMs ?? this.#interruptTimeoutMs,
    });
  }

  interruptTurn(
    params: Omit<TurnInterruptParams, "commandId">,
    options?: { readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    return this.command("turn/interrupt", params, {
      timeoutMs: options?.timeoutMs ?? this.#interruptTimeoutMs,
    });
  }

  close(options?: { readonly force?: boolean }): Promise<void> {
    if (options?.force) {
      this.#markForceClose();
      void this.#process.terminate(0).catch(() => undefined);
    }
    this.#closePromise ??= this.connection
      .close()
      .catch(() => undefined)
      .then(() => this.#process.terminate(0).catch(() => undefined));
    return this.#closePromise;
  }
}

function toWireRecord<T extends object>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value));
}

function supervisedTransport(
  process: SupervisedProcess,
  isForceClose: () => boolean,
): DuplexTransport {
  return {
    incoming: decodeUtf8(process.stdout),
    write: async (chunk) => {
      if (process.child.stdin.destroyed) throw new ProtocolError("Muse Code stdin is closed");
      await new Promise<void>((resolve, reject) => {
        process.child.stdin.write(chunk, "utf8", (error) => (error ? reject(error) : resolve()));
      });
    },
    close: async (flushed) => {
      if (!isForceClose()) {
        await deadline(
          flushed ?? Promise.resolve(),
          2_000,
          () => new Error("Muse Code output did not flush"),
        ).catch(() => undefined);
      }
      if (!process.child.stdin.destroyed && !process.child.stdin.writableEnded) {
        await new Promise<void>((resolve) => {
          process.child.stdin.end(() => resolve());
        }).catch(() => undefined);
      }
      if (isForceClose()) {
        await process.terminate(0);
        return;
      }
      await deadline(process.exited, 2_000, () => new Error("Muse Code did not exit")).catch(
        async () => {
          await process.terminate(0);
        },
      );
    },
  };
}

async function* decodeUtf8(output: AsyncIterable<Buffer>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  for await (const chunk of output) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) yield text;
  }
  const trailing = decoder.decode();
  if (trailing) yield trailing;
}

async function deadline<T>(
  task: Promise<T>,
  timeoutMs: number,
  createError: () => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(createError()), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function collapseStderrTail(stderr: string, maxChars = 1_000): string {
  const collapsed = stderr.replace(/[\r\n]+/gu, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > maxChars ? collapsed.slice(-maxChars) : collapsed;
}

export function parseMuseModelList(value: unknown): ModelListResult {
  return MuseModelListResultSchema.parse(value) as unknown as ModelListResult;
}

export function parseMuseSessionStart(value: unknown): SessionStartResult {
  return MuseSessionStartResultSchema.parse(value) as unknown as SessionStartResult;
}

export function parseMuseSessionResume(value: unknown): SessionResumeResult {
  return MuseSessionResumeResultSchema.parse(value) as unknown as SessionResumeResult;
}

export function parseMuseTurnStart(value: unknown): TurnStartResult {
  return MuseTurnStartResultSchema.parse(value);
}

export function parseMuseTurnSteer(value: unknown): TurnSteerResult {
  return MuseTurnSteerResultSchema.parse(value) as TurnSteerResult;
}

export function parseMuseSetApprovalMode(value: unknown): SessionSetApprovalModeResult {
  return MuseSetApprovalModeResultSchema.parse(value) as unknown as SessionSetApprovalModeResult;
}

export function parseMuseApprovalDecide(value: unknown): ApprovalDecideResult {
  return MuseApprovalDecideResultSchema.parse(value) as ApprovalDecideResult;
}

export function parseMuseItem(value: unknown): Item {
  return MuseItemSchema.parse(value) as unknown as Item;
}

export function parseMuseTurnCompleted(value: unknown): TurnCompletedParams {
  return MuseTurnCompletedSchema.parse(value) as unknown as TurnCompletedParams;
}

export function parseMuseApprovalRequest(value: unknown): ApprovalRequestParams {
  return MuseApprovalRequestSchema.parse(value) as unknown as ApprovalRequestParams;
}

export function parseMuseApprovalUpdated(value: unknown): ApprovalUpdatedParams {
  return MuseApprovalUpdatedSchema.parse(value) as unknown as ApprovalUpdatedParams;
}

export function parseMuseUserInputRequest(value: unknown): UserInputRequestParams {
  return MuseUserInputRequestSchema.parse(value) as unknown as UserInputRequestParams;
}

/** A usage observation, or `undefined` when the value is not one: usage is optional data. */
export function readMuseSubscriptionUsage(value: unknown): SubscriptionUsage | undefined {
  const parsed = MuseSubscriptionUsageSchema.safeParse(value);
  return parsed.success ? (parsed.data as SubscriptionUsage) : undefined;
}

export function isMuseMspError(error: unknown): error is MspError {
  return error instanceof MspError;
}
