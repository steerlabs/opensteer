import { acpAcceptsImages } from "./session-capabilities.js";
import { StringDecoder } from "node:string_decoder";
import {
  createProviderProtocolLogger,
  toolOutputWithImages,
  type ProviderProtocolLogger,
} from "@opensteer/harness";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  engineDiagnosticSecrets,
  networkCredentialSecrets,
  shortNamedSecrets,
  urlCredentialRedaction,
} from "@opensteer/shared/safeMessage";
import {
  OpensteerError,
  createId,
  harnessSessionBrokenFailureCode,
  isShortInterimNarration,
  requestFormAnswersProblem,
  requestTitleMaxLength,
  type HarnessInstanceId,
  type MessageId,
  type PendingRequest,
  type RequestFormAnswers,
  type RequestFormField,
  type RequestId,
  type RequestResponse,
} from "@opensteer/core";
import {
  Deferred,
  GuidanceDelivery,
  HarnessSessionRegistry,
  HarnessSteerDeliveryUnknownError,
  SubagentNodes,
  TurnPublisher,
  assertFreshProviderSessionContext,
  durableHistoryWindowNotice,
  harnessTurnPreamble,
  slashInput,
  planEvents,
  contextMeasurement,
  initialContinuationContextPrompt,
  readVerifiedAttachmentBytes,
  renderHarnessSkillCatalog,
  resolvedInputSequence,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  spawnSupervised,
  toHarnessError,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSteerInput,
  type GuidanceTicket,
  type SupervisedProcess,
  parseElicitationForm,
  untitledQuestionTitle,
  type ElicitationResponse,
} from "@opensteer/harness";
import { sessionToolMetadata } from "./session-tool-metadata.js";
import { isRecord } from "@opensteer/shared/isRecord";
import type {
  AcpElicitationRequest,
  AcpPromptBlock,
  AcpPromptResult,
  AcpProtocolClient,
} from "./protocol.js";
import {
  acpReadTextFileHandler,
  closeAcpSessionBestEffort,
  createAcpProtocolClient,
  sessionOptions,
  sniffImageMimeType,
} from "./protocol.js";
import {
  createAcpMcpOverAcpBridge,
  negotiateAcpMcpServers,
  type AcpMcpOverAcpBridge,
} from "./mcp-bridge.js";
import { createAcpClientTerminals, type AcpClientTerminals } from "./terminals.js";
import type {
  AcpErrorContext,
  AcpHeldAssistantDecision,
  AcpHarnessOptions,
  AcpInspectionSnapshot,
  AcpNormalizedUpdate,
  AcpPermissionChoice,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpPromptOutcomeCheck,
  AcpProtocolVersion,
  AcpSessionConfigOption,
  AcpSessionSnapshot,
  AcpToolCall,
} from "./types.js";
import {
  acpFileChanges,
  acpMcpTool,
  isOpensteerMcpServer,
  acpToolArguments,
  acpToolIdentity,
  isTerminalAcpToolCall,
  parseAcpToolCall,
} from "./tool-calls.js";

import {
  AcpCommandTerminals,
  commandExit,
  commandLabel,
  commandText,
  isCommand,
} from "./command.js";

interface AcpHarnessDependencies {
  readonly createClient?: typeof createAcpProtocolClient;
  readonly spawn?: typeof spawnSupervised;
}

type OpenMode =
  { readonly type: "start" } | { readonly type: "resume"; readonly reference: string };

interface ActivePrompt {
  readonly checkOutcome?: AcpPromptOutcomeCheck;
  readonly sequence: number;
  readonly stderrStart: number;
  readonly steerMessageId?: MessageId;
  acknowledged: boolean;
  settled?:
    | { readonly ok: true; readonly result: AcpPromptResult }
    | { readonly ok: false; readonly error: unknown }
    | undefined;
}

interface RootReply {
  readonly messageId: MessageId;
  readonly text: string;
}

interface ActiveTurn {
  readonly promotedMessageIds: Set<MessageId>;
  completedNoToolReply: MessageId | undefined;
  readonly closingSegments: RootReply[];
  readonly nodeResults: Map<string, string>;
  readonly settledNodes: Set<string>;
  readonly childSessions: Map<string, string>;
  readonly childText: Map<
    string,
    { nodeKey: string; kind: "assistant" | "thought"; blockId: string; text: string }
  >;
  readonly completion: Deferred<void>;
  readonly flushedReasoningIds: Set<string>;
  readonly heldAssistant: {
    readonly messageId?: string;
    readonly text: string;
  }[];
  readonly nodes: SubagentNodes;
  readonly requestedBy: HarnessRunInput["requestedBy"];
  readonly runId: HarnessRunInput["runId"];
  readonly runSignal: AbortSignal;
  /** Calls this turn announced and has not finished, keyed by node scope and call id. */
  waitingForChildren?: boolean;
  readonly tools: Map<string, AcpToolCall>;
  /** Calls whose `tool.started` has already been emitted in this turn. */
  readonly startedTools: Set<string>;
  /** Calls this turn finished. A finished call absorbs every later frame for it. */
  readonly finishedTools: Set<string>;
  /** Prompt sequences whose `session/prompt` RPC has not settled yet. */
  readonly livePrompts: Set<number>;
  /** Prompts tracked for this turn (live or preserved while a follow-up steer is unconfirmed). */
  readonly prompts: Map<number, ActivePrompt>;
  readonly promptWrittenDeferred: Deferred<void>;
  assistantHoldActive: boolean;
  cancelTimer?: NodeJS.Timeout | undefined;
  guidanceTicket?: GuidanceTicket;
  heldAssistantCharacters: number;
  inactivityTimer?: NodeJS.Timeout | undefined;
  interruptRequested: boolean;
  lastProgressAt: number;
  nextPromptSequence: number;
  nextReasoningSegment: number;
  openAssistant: { sourceMessageId: string | null; text: string } | null;
  openReasoning: { readonly blockId: string; sourceMessageId: string | null; text: string } | null;
  pendingSteers: number;
  phase: "turn" | "background";
  backgroundHoldsCompletion: boolean | null;
  promptSequence: number;
  promptWritten: boolean;
  replyEndedDuringSteer: boolean;
  replyStartedTool: boolean;
  started: boolean;
  terminal: boolean;
  stderrStart: number;
  usage?: NonNullable<Awaited<ReturnType<AcpProtocolClient["prompt"]>>["usage"]>;
}

type PendingInteraction = { readonly root: boolean } & (
  | {
      readonly kind: "choice";
      readonly offered: ReadonlySet<string>;
      readonly settlement: Deferred<string | null>;
    }
  | {
      readonly fields: readonly RequestFormField[];
      readonly kind: "permission-question";
      readonly respond: (answers: RequestFormAnswers) => string | null;
      readonly settlement: Deferred<string | null>;
    }
  | {
      readonly fields: readonly RequestFormField[];
      readonly kind: "elicitation";
      readonly respond: (answers: RequestFormAnswers) => ElicitationResponse;
      readonly settlement: Deferred<ElicitationResponse | null>;
    }
);

type SessionConfiguration = Pick<AcpHarnessOptions, "hooks" | "policy">;
type Negotiation = {
  onInitialized?(version: AcpProtocolVersion): void;
  retryInitialization?(error: unknown): SessionConfiguration | undefined;
};

/** Local and registry agents can negotiate a new protocol after updates.
 * Stateful extension handlers live for exactly one ACP connection. */
type AdapterOptions =
  | AcpHarnessOptions
  | (Omit<AcpHarnessOptions, "policy" | "hooks"> & {
      forSession(
        context: HarnessSessionContext,
      ): Promise<SessionConfiguration & Negotiation> | (SessionConfiguration & Negotiation);
    });

/** Shared process and native-session owner for ACP engine drivers. */
export class AcpHarnessAdapter implements HarnessAdapter {
  readonly capabilities: AcpHarnessOptions["capabilities"];
  readonly instanceId: HarnessInstanceId;
  readonly #dependencies: Required<AcpHarnessDependencies>;
  readonly #options: AdapterOptions;
  readonly #sessions: HarnessSessionRegistry<AcpHarnessSession>;

  constructor(
    instanceId: HarnessInstanceId,
    options: AdapterOptions,
    dependencies: AcpHarnessDependencies = {},
  ) {
    this.capabilities = options.capabilities;
    this.instanceId = instanceId;
    this.#options = options;
    this.#dependencies = {
      createClient: dependencies.createClient ?? createAcpProtocolClient,
      spawn: dependencies.spawn ?? spawnSupervised,
    };
    this.#sessions = new HarnessSessionRegistry(options.engineLabel);
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    return this.#sessions.openUnreferenced(() => this.#open(context, { type: "start" }));
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    const reference = providerSessionReference.trim();
    if (!reference || reference.includes("\0")) {
      throw new OpensteerError({ code: "bad_request", message: "Invalid ACP session reference" });
    }
    return this.#sessions.open(reference, () => this.#open(context, { reference, type: "resume" }));
  }

  close(): Promise<void> {
    return this.#sessions.close();
  }

  async #open(context: HarnessSessionContext, mode: OpenMode): Promise<AcpHarnessSession> {
    const options =
      "forSession" in this.#options
        ? { ...this.#options, ...(await this.#options.forSession(context)) }
        : this.#options;
    return AcpHarnessSession.open(options, this.#dependencies, context, mode, (session) =>
      this.#sessions.release(session),
    );
  }
}

interface ReplayState {
  candidateAvailableCommands?: readonly unknown[];
  candidateConfigOptions?: readonly AcpSessionConfigOption[];
  candidateModeId?: string;
  lastActivityAt?: number;
  readonly onActivity: () => void;
  readonly sessionId: string;
}

class AcpHarnessSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  steer?: (input: HarnessSteerInput) => Promise<void>;
  #steerMetadata: Readonly<Record<string, unknown>> | undefined;
  #context: HarnessSessionContext;
  readonly #client: AcpProtocolClient;
  readonly #mcpBridge: AcpMcpOverAcpBridge;
  readonly #terminals: AcpClientTerminals | undefined;
  readonly #protocolLogger: ProviderProtocolLogger;
  readonly #onClose: (session: AcpHarnessSession) => void;
  readonly #options: AcpHarnessOptions;
  readonly #process: SupervisedProcess;
  readonly #publisher: TurnPublisher;
  readonly #pending = new Map<RequestId, PendingInteraction>();
  /** Calls earlier turns announced, so a frame an engine sends late cannot reopen them. */
  readonly #endedTools = new Set<string>();
  readonly #sanitizer: AcpDiagnosticSanitizer;
  readonly #stderrDecoder = new StringDecoder("utf8");
  #stderr = "";
  #stderrLineBuffer = "";
  #stderrDropped = 0;
  #stderrEnded = false;
  readonly #stderrFlushed = new Deferred<void>();
  readonly #lifetime = new AbortController();
  readonly #abortListener: () => void;
  #active: ActiveTurn | undefined;
  #closed = false;
  #opening = true;
  #acceptsImages = false;
  #processEnded = false;
  #expectedProcessExit = false;
  #providerSessionReference: string | undefined;
  #replayState: ReplayState | undefined;
  readonly #stderrWaiters = new Set<() => void>();
  #stopPromise: Promise<void> | undefined;
  readonly #guidance = new GuidanceDelivery();
  #persistentApprovalGranted = false;
  readonly #commandTerminals = new AcpCommandTerminals();
  readonly #background = new Map<string, AcpToolCall>();

  private constructor(
    options: AcpHarnessOptions,
    dependencies: Required<AcpHarnessDependencies>,
    context: HarnessSessionContext,
    process: SupervisedProcess,
    sanitizer: AcpDiagnosticSanitizer,
    onClose: (session: AcpHarnessSession) => void,
  ) {
    this.#options = options;
    this.#context = context;
    this.#process = process;
    this.#sanitizer = sanitizer;
    this.#onClose = onClose;
    this.#publisher = new TurnPublisher();
    this.events = this.#publisher.events;
    this.#protocolLogger = createProviderProtocolLogger({
      directory: context.protocolLogDirectory,
      driver: options.engineLabel,
      secrets: sanitizer.secrets(),
      sessionKey: context.threadId,
    });
    this.#mcpBridge = createAcpMcpOverAcpBridge({
      authorization: `Bearer ${context.agentTools.token}`,
      endpoint: context.agentTools.url,
    });
    this.#terminals =
      options.policy.clientCapabilities.terminal === true
        ? createAcpClientTerminals({
            defaultCwd: () => this.#context.workspacePath,
            environment: () => this.#context.environment,
            shellCommands: true,
            onUpdate: (sessionId, update) => this.#handleUpdate(sessionId, update),
            signal: () => this.#context.signal,
            spawn: dependencies.spawn,
            wrapProcessLaunch: (launch, role) => {
              const wrapped = this.#context.wrapProcessLaunch(launch, role);
              this.#sanitizer.addEnvironment(wrapped.environment);
              return wrapped;
            },
          })
        : undefined;
    this.#client = dependencies.createClient({
      handlers: {
        elicitation: (request, signal) => this.#elicitation(request, signal),
        mcp: this.#mcpBridge,
        permission: (request, signal) => this.#permission(request, signal),
        readTextFile: (path, line, limit) =>
          acpReadTextFileHandler(
            [
              this.#context.workspacePath,
              ...this.#context.writableRoots,
              ...(this.#context.attachmentDirectory ? [this.#context.attachmentDirectory] : []),
            ],
            { cwd: this.#context.workspacePath },
          )(path, line, limit),
        ...(this.#terminals ? { terminal: this.#terminals } : {}),
        update: (sessionId, update) => this.#handleUpdate(sessionId, update),
      },
      ...(options.policy.negotiateProtocol ? { negotiate: true } : {}),
      process,
      protocolLogger: this.#protocolLogger,
      ...(options.policy.rpcTimeoutMs !== undefined
        ? { rpcTimeoutMs: options.policy.rpcTimeoutMs }
        : {}),
      ...(options.policy.sessionLoadTimeoutMs !== undefined
        ? { sessionLoadTimeoutMs: options.policy.sessionLoadTimeoutMs }
        : {}),
      ...(options.hooks.transformStdout
        ? { stdout: options.hooks.transformStdout(process.stdout) }
        : {}),
      version: options.policy.protocolVersion,
    });
    this.#abortListener = () => void this.stop();
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
    process.child.stderr.on("data", (chunk: Buffer | string) => this.#appendStderr(chunk));
    const finishStderr = () => {
      if (this.#stderrEnded) return;
      this.#stderrEnded = true;
      this.#flushStderrDecoder();
      this.#stderrFlushed.resolve();
    };
    process.child.stderr.on("end", finishStderr);
    process.child.stderr.on("close", finishStderr);
    // Nothing awaits this chain: a spawn error surfaces through initialize,
    // and a publish overflow has already latched the session unusable and
    // closed its stream with that error.
    void process.exited.then((exit) => this.#processExited(exit)).catch(() => undefined);
  }

  static async open(
    { retryInitialization, ...options }: AcpHarnessOptions & Negotiation,
    dependencies: Required<AcpHarnessDependencies>,
    context: HarnessSessionContext,
    mode: OpenMode,
    onClose: (session: AcpHarnessSession) => void,
  ): Promise<AcpHarnessSession> {
    context.signal.throwIfAborted();
    const sanitizer = new AcpDiagnosticSanitizer(context.environment, context.agentTools.token);
    let process: SupervisedProcess;
    try {
      const rawLaunch = await options.launch({ accessMode: context.accessMode, context });
      const withUnbuffered: typeof rawLaunch = {
        ...rawLaunch,
        environment: {
          PYTHONUNBUFFERED: "1",
          ...rawLaunch.environment,
        },
      };
      sanitizer.addEnvironment(withUnbuffered.environment);
      const launch = context.wrapProcessLaunch(withUnbuffered);
      sanitizer.addEnvironment(launch.environment);
      process = dependencies.spawn({
        ...launch,
        output: "raw",
        signal: context.signal,
      });
    } catch (error) {
      const classified =
        error instanceof OpensteerError
          ? error
          : options.hooks.classifyError(error, {
              operation: mode.type === "resume" ? "resume" : "new",
              stderrTail: "",
            });
      throw sanitizer.sanitizeError(classified);
    }
    const session = new AcpHarnessSession(
      options,
      dependencies,
      context,
      process,
      sanitizer,
      onClose,
    );
    let inspection: AcpInspectionSnapshot | undefined;
    try {
      inspection = await session.#initialize();
      const negotiatedVersion: AcpProtocolVersion = inspection.protocolVersion === 2 ? 2 : 1;
      options.onInitialized?.(negotiatedVersion);
      await session.#startOrResume(mode, inspection);
      session.#opening = false;
      return session;
    } catch (error) {
      await session.#stop(false);
      // Only the handshake is safe to retry. The replacement gets fresh hooks
      // and no retry callback, so even two incompatible versions stop here.
      if (!inspection && !context.signal.aborted) {
        const fallback = retryInitialization?.(error);
        if (fallback)
          return AcpHarnessSession.open(
            { ...options, ...fallback },
            dependencies,
            context,
            mode,
            onClose,
          );
      }
      throw session.#classifyError(error, {
        operation: mode.type === "resume" ? "resume" : "new",
        stderrTail: session.#stderrTail(),
      });
    }
  }

  get providerSessionReference(): string {
    if (!this.#providerSessionReference) {
      throw new OpensteerError({ code: "internal", message: "ACP session is still opening" });
    }
    return this.#providerSessionReference;
  }

  async execute(run: HarnessRunInput): Promise<void> {
    this.#assertUsable();
    if (this.#active) {
      throw new OpensteerError({
        code: "conflict",
        message: "ACP session already has an active turn",
      });
    }
    assertSameEnvironment(this.#context.environment, run.environment);
    const active: ActiveTurn = {
      promotedMessageIds: new Set(),
      closingSegments: [],
      completedNoToolReply: undefined,
      nodeResults: new Map(),
      settledNodes: new Set(),
      childSessions: new Map(),
      childText: new Map(),
      assistantHoldActive: this.#options.hooks.holdAssistant !== undefined,
      completion: new Deferred<void>(),
      flushedReasoningIds: new Set(),
      heldAssistant: [],
      heldAssistantCharacters: 0,
      interruptRequested: run.signal.aborted,
      nodes: new SubagentNodes((event) => this.#publish(event)),
      requestedBy: run.requestedBy,
      runId: run.runId,
      runSignal: run.signal,
      livePrompts: new Set(),
      prompts: new Map(),
      promptWrittenDeferred: new Deferred<void>(),
      lastProgressAt: Date.now(),
      nextPromptSequence: 0,
      nextReasoningSegment: 0,
      openAssistant: null,
      openReasoning: null,
      pendingSteers: 0,
      phase: "turn",
      backgroundHoldsCompletion: null,
      promptSequence: 0,
      promptWritten: false,
      replyEndedDuringSteer: false,
      replyStartedTool: false,
      started: false,
      terminal: false,
      stderrStart: this.#stderrPosition(),
      tools: new Map(),
      startedTools: new Set(),
      finishedTools: new Set(),
    };
    this.#active = active;
    const abort = () => {
      active.interruptRequested = true;
      void this.#interruptActive(active);
    };
    if (!run.signal.aborted) run.signal.addEventListener("abort", abort, { once: true });
    try {
      if (run.signal.aborted) {
        this.#finish(active, "interrupted");
        return;
      }
      const prepared = await this.#promptBlocks(run);
      if (active.terminal || this.#closed) return;
      if (run.signal.aborted) {
        this.#finish(active, "interrupted");
        return;
      }
      active.guidanceTicket = prepared.ticket;
      const checkOutcome = await this.#options.hooks.watchPromptOutcome?.({
        context: this.#context,
        providerSessionReference: this.providerSessionReference,
      });
      if (active.terminal || this.#closed) return;
      if (run.signal.aborted) {
        this.#finish(active, "interrupted");
        return;
      }
      const sequence = ++active.nextPromptSequence;
      const stderrStart = this.#stderrPosition();
      const entry: ActivePrompt = {
        acknowledged: true,
        ...(checkOutcome ? { checkOutcome } : {}),
        sequence,
        stderrStart,
      };
      active.promptSequence = sequence;
      active.stderrStart = stderrStart;
      active.prompts.set(sequence, entry);
      active.livePrompts.add(sequence);
      // A Run abort is translated through the engine's cancel policy. In
      // particular, resume-based ACP engines keep this RPC alive until their
      // post-cancel prompt outcome arrives. Keep `onWritten` as the fence for
      // when the `session/prompt` frame left the pipe; `run.started` is only
      // published once post-write turn activity or the prompt response arrives.
      const promptPromise = this.#client.prompt(
        this.providerSessionReference,
        prepared.blocks,
        this.#lifetime.signal,
        {
          onWritten: () => {
            active.promptWritten = true;
            active.lastProgressAt = Date.now();
            active.promptWrittenDeferred.resolve();
            this.#startInactivityWatchdog(active);
            if (!active.started && !active.terminal) {
              run.onWorking?.();
            }
          },
        },
      );
      void this.#followPrompt(active, entry, promptPromise);
      await active.completion.promise;
    } catch (error) {
      if (!active.terminal) {
        const heldDecision = await this.#settleHeldAssistant(active);
        if (active.terminal) return;
        if (active.interruptRequested || run.signal.aborted || this.#closed) {
          this.#flushHeldAssistant(active);
          this.#finish(active, "interrupted");
        } else if (heldDecision.status === "failed") {
          if (heldDecision.discardAssistant) active.heldAssistant.length = 0;
          else this.#flushHeldAssistant(active);
          const failure = this.#sanitizeError(heldDecision.error);
          if (failure.code === harnessSessionBrokenFailureCode) {
            this.#publisher.latchUnusable(failure);
          }
          this.#fail(active, failure);
        } else {
          this.#flushHeldAssistant(active);
          const interpretation = this.#classifyError(error, {
            operation: "prompt",
            providerSessionReference: this.providerSessionReference,
            stderrBeforePrompt: this.#stderrBefore(active.stderrStart),
            stderrTail: this.#stderrSince(active.stderrStart),
          });
          if (interpretation.code === harnessSessionBrokenFailureCode) {
            this.#publisher.latchUnusable(interpretation);
          }
          this.#fail(active, interpretation);
        }
      }
    } finally {
      this.#clearTurnTimers(active);
      active.promptWrittenDeferred.resolve();
      run.signal.removeEventListener("abort", abort);
      if (this.#active === active) this.#active = undefined;
      // A call belongs to the Run that announced it; the Host settles any it left open.
      for (const key of [...active.tools.keys(), ...active.finishedTools])
        this.#endedTools.add(key);
    }
  }

  async #followPrompt(
    active: ActiveTurn,
    entry: ActivePrompt,
    promptPromise: Promise<AcpPromptResult>,
  ): Promise<void> {
    try {
      const result = await promptPromise;
      active.livePrompts.delete(entry.sequence);
      if (result.usage && !active.terminal) active.usage = result.usage;
      if (active.terminal) return;
      if (active.promptSequence !== entry.sequence) {
        entry.settled = { ok: true, result };
        return;
      }
      if (active.pendingSteers > 0) {
        // Keep this prompt's outcome in reserve while a follow-up steer is awaiting
        // admission or explicit refusal, so a busy refusal does not discard it.
        entry.settled = { ok: true, result };
        return;
      }
      await this.#completePromptResolution(active, entry, result);
    } catch (error) {
      active.livePrompts.delete(entry.sequence);
      if (active.terminal) return;
      if (active.promptSequence !== entry.sequence) {
        entry.settled = { ok: false, error };
        return;
      }
      if (active.pendingSteers > 0) {
        entry.settled = { ok: false, error };
        return;
      }
      await this.#completePromptRejection(active, entry, error);
    }
  }

  async #completePromptResolution(
    active: ActiveTurn,
    entry: ActivePrompt,
    result: AcpPromptResult,
  ): Promise<void> {
    const superseded = () => active.promptSequence !== entry.sequence;
    const interrupted = () => active.interruptRequested || active.runSignal.aborted || this.#closed;
    if (active.terminal || superseded()) return;
    active.promptWritten = true;
    this.#ensureRunStarted(active);
    if (
      entry.steerMessageId &&
      !entry.acknowledged &&
      !interrupted() &&
      result.stopReason !== "cancelled"
    ) {
      entry.acknowledged = true;
      this.#publish({
        data: { messageId: entry.steerMessageId },
        type: "message.injected",
      });
    }
    const heldDecision = await this.#settleHeldAssistant(active);
    if (active.terminal || superseded()) return;
    if (interrupted()) {
      this.#flushHeldAssistant(active);
      this.#finish(active, "interrupted");
      return;
    }
    if (heldDecision.status === "failed") {
      if (heldDecision.discardAssistant) active.heldAssistant.length = 0;
      else this.#flushHeldAssistant(active);
      const failure = this.#sanitizeError(heldDecision.error);
      if (failure.code === harnessSessionBrokenFailureCode) {
        this.#publisher.latchUnusable(failure);
      }
      this.#fail(active, failure);
      return;
    }
    const outcomeFailure =
      entry.checkOutcome && !interrupted() && !this.#processEnded
        ? await entry.checkOutcome(result, {
            assistantText: this.#heldAssistantText(active),
          })
        : undefined;
    if (active.terminal || superseded()) return;
    if (interrupted()) {
      this.#flushHeldAssistant(active);
      this.#finish(active, "interrupted");
      return;
    }
    if (outcomeFailure) {
      if (outcomeFailure.discardAssistant) active.heldAssistant.length = 0;
      else this.#flushHeldAssistant(active);
      const failure = this.#sanitizeError(outcomeFailure.error);
      if (failure.code === harnessSessionBrokenFailureCode) {
        this.#publisher.latchUnusable(failure);
      }
      this.#fail(active, failure);
      return;
    }
    if (result.error && !interrupted()) {
      this.#flushHeldAssistant(active);
      const failure = this.#classifyError(result.error, {
        operation: "prompt",
        providerSessionReference: this.providerSessionReference,
        stderrBeforePrompt: this.#stderrBefore(entry.stderrStart),
        stderrTail: this.#stderrSince(entry.stderrStart),
      });
      if (failure.code === harnessSessionBrokenFailureCode) {
        this.#publisher.latchUnusable(failure);
      }
      this.#fail(active, failure);
      return;
    }
    if (active.pendingSteers > 0) {
      entry.settled = { ok: true, result };
      return;
    }
    this.#flushHeldAssistant(active);
    const reason = unfinishedPrompt(result.stopReason);
    if (reason) {
      this.#fail(active, new OpensteerError({ code: "harness_error", message: reason }));
      return;
    }
    if (result.stopReason === "cancelled") {
      this.#finish(active, "interrupted");
      return;
    }
    if (!interrupted() && this.#awaitingChildren(active)) {
      this.#flushAssistant(active);
      active.waitingForChildren = true;
      this.#setPhase(active, "background", true);
      return;
    }
    if (active.terminal || superseded()) return;
    if (active.guidanceTicket && !interrupted() && !this.#processEnded) {
      this.#guidance.acknowledge(active.guidanceTicket);
    }
    this.#finish(active, interrupted() ? "interrupted" : "completed");
  }

  async #completePromptRejection(
    active: ActiveTurn,
    entry: ActivePrompt,
    error: unknown,
  ): Promise<void> {
    const superseded = () => active.promptSequence !== entry.sequence;
    const interrupted = () => active.interruptRequested || active.runSignal.aborted || this.#closed;
    if (active.terminal || superseded()) return;
    // A late explicit JSON-RPC refusal on a follow-up steer rolls back to the
    // previous prompt (live or preserved) instead of failing a healthy Run.
    if (entry.steerMessageId && isExplicitAcpSteerRefusal(error) && !interrupted()) {
      active.prompts.delete(entry.sequence);
      const fallback = this.#latestEarlierPrompt(active, entry.sequence);
      if (fallback) {
        active.promptSequence = fallback.sequence;
        active.stderrStart = fallback.stderrStart;
        if (fallback.settled && active.pendingSteers === 0) {
          await this.#resumeSettledPrompt(active, fallback);
        }
        return;
      }
    }
    const heldDecision = await this.#settleHeldAssistant(active);
    if (active.terminal || superseded()) return;
    if (interrupted()) {
      this.#flushHeldAssistant(active);
      this.#finish(active, "interrupted");
      return;
    }
    if (heldDecision.status === "failed") {
      if (heldDecision.discardAssistant) active.heldAssistant.length = 0;
      else this.#flushHeldAssistant(active);
      const failure = this.#sanitizeError(heldDecision.error);
      if (failure.code === harnessSessionBrokenFailureCode) {
        this.#publisher.latchUnusable(failure);
      }
      this.#fail(active, failure);
      return;
    }
    this.#flushHeldAssistant(active);
    const interpretation = this.#classifyError(error, {
      operation: "prompt",
      providerSessionReference: this.providerSessionReference,
      stderrBeforePrompt: this.#stderrBefore(entry.stderrStart),
      stderrTail: this.#stderrSince(entry.stderrStart),
    });
    if (interpretation.code === harnessSessionBrokenFailureCode) {
      this.#publisher.latchUnusable(interpretation);
    }
    this.#fail(active, interpretation);
  }

  async #resumeSettledPrompt(active: ActiveTurn, entry: ActivePrompt): Promise<void> {
    const settled = entry.settled;
    if (!settled || active.terminal || active.promptSequence !== entry.sequence) return;
    entry.settled = undefined;
    if (settled.ok) {
      await this.#completePromptResolution(active, entry, settled.result);
    } else {
      await this.#completePromptRejection(active, entry, settled.error);
    }
  }

  #latestEarlierPrompt(active: ActiveTurn, beforeSequence: number): ActivePrompt | undefined {
    let latest: ActivePrompt | undefined;
    for (const candidate of active.prompts.values()) {
      if (candidate.sequence >= beforeSequence) continue;
      if (!latest || candidate.sequence > latest.sequence) latest = candidate;
    }
    return latest;
  }

  async #steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const active = this.#active;
    if (
      !active ||
      active.terminal ||
      active.interruptRequested ||
      active.promptSequence === 0 ||
      active.livePrompts.size === 0
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "ACP session has no active turn to steer",
      });
    }
    if (this.#pending.size > 0) {
      throw new OpensteerError({
        code: "conflict",
        message: "Cannot steer while an approval or input request is pending",
      });
    }
    if (input.signal?.aborted) {
      throw new OpensteerError({
        code: "conflict",
        message: "ACP steer was cancelled before delivery",
      });
    }
    if (
      this.#options.capabilities.messageAttachments?.nativeImages?.steering !== true &&
      input.input.content.some(
        (part) => part.type === "artifact" && part.mediaType.startsWith("image/"),
      )
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Send this image with the next turn.",
      });
    const blocks = await this.#steerBlocks(input);
    const checkOutcome = await this.#options.hooks.watchPromptOutcome?.({
      context: this.#context,
      providerSessionReference: this.providerSessionReference,
    });
    this.#assertUsable();
    if (
      this.#active !== active ||
      active.terminal ||
      active.interruptRequested ||
      active.livePrompts.size === 0 ||
      this.#pending.size > 0 ||
      input.signal?.aborted
    ) {
      throw new OpensteerError({
        code: "conflict",
        message:
          this.#pending.size > 0
            ? "Cannot steer while an approval or input request is pending"
            : "ACP turn ended before the steer could be delivered",
      });
    }
    if (this.#options.hooks.queueSteer) {
      const controller = new AbortController();
      void active.completion.promise.then(() => controller.abort());
      const signal = AbortSignal.any([
        controller.signal,
        active.runSignal,
        this.#lifetime.signal,
        ...(input.signal ? [input.signal] : []),
      ]);
      try {
        const text = blocks.map((block) => (block.type === "text" ? block.text : "")).join("\n");
        await this.#options.hooks.queueSteer(
          this.#client,
          this.providerSessionReference,
          text,
          signal,
        );
        if (!active.terminal) {
          active.lastProgressAt = Date.now();
          this.#flushAssistant(active);
          this.#flushReasoning(active);
          this.#resetReplies(active);
        }
      } catch (error) {
        if (
          isExplicitAcpSteerRefusal(error) ||
          (error instanceof OpensteerError && error.code === "conflict")
        ) {
          throw error;
        }
        throw new HarnessSteerDeliveryUnknownError(
          "The agent did not confirm delivery of the queued message.",
          { cause: error },
        );
      } finally {
        controller.abort();
      }
      return;
    }
    if (active.heldAssistant.length > 0) {
      const heldDecision = this.#heldAssistantDecision(active);
      if (heldDecision.status === "failed") {
        if (heldDecision.discardAssistant) active.heldAssistant.length = 0;
        else this.#flushHeldAssistant(active);
        const failure = this.#sanitizeError(heldDecision.error);
        if (failure.code === harnessSessionBrokenFailureCode) {
          this.#publisher.latchUnusable(failure);
        }
        this.#fail(active, failure);
        throw new OpensteerError({
          code: "conflict",
          message: "ACP turn failed before the steer could be delivered",
        });
      }
      this.#flushHeldAssistant(active);
    }
    active.assistantHoldActive =
      this.#options.hooks.holdAssistant !== undefined &&
      active.openAssistant === null &&
      active.openReasoning === null &&
      active.tools.size === 0 &&
      active.finishedTools.size === 0;
    const sequence = ++active.nextPromptSequence;
    const stderrStart = this.#stderrPosition();
    const entry: ActivePrompt = {
      acknowledged: false,
      ...(checkOutcome ? { checkOutcome } : {}),
      sequence,
      stderrStart,
      steerMessageId: input.input.messageId,
    };
    active.prompts.set(sequence, entry);
    active.livePrompts.add(sequence);
    const startedInBackground = active.phase === "background";
    active.pendingSteers += 1;
    const written = new Deferred<void>();
    const promptPromise = this.#client.prompt(
      this.providerSessionReference,
      blocks,
      this.#lifetime.signal,
      {
        ...(this.#steerMetadata ? { metadata: this.#steerMetadata } : {}),
        onWritten: () => {
          active.lastProgressAt = Date.now();
          written.resolve();
        },
      },
    );
    // Write-fence admission: confirm prompt-based steering as soon as the
    // JSON-RPC frame is flushed to stdin (yielding one microtask so any
    // immediate refusal or write error wins before declaring admission).
    type SteerWindowOutcome =
      | { readonly kind: "resolved"; readonly result: AcpPromptResult }
      | { readonly kind: "rejected"; readonly error: unknown }
      | { readonly kind: "aborted" }
      | { readonly kind: "admitted" };
    const outcome = await new Promise<SteerWindowOutcome>((resolve) => {
      let done = false;
      const finish = (value: SteerWindowOutcome) => {
        if (done) return;
        done = true;
        input.signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = () => finish({ kind: "aborted" });
      if (input.signal) {
        if (input.signal.aborted) {
          finish({ kind: "aborted" });
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
      void promptPromise.then(
        (result) => finish({ kind: "resolved", result }),
        (error: unknown) => finish({ kind: "rejected", error }),
      );
      void written.promise.then(async () => {
        await Promise.resolve();
        finish({ kind: "admitted" });
      });
      void active.completion.promise.then(() => finish({ kind: "aborted" }));
    });
    active.pendingSteers -= 1;

    if (outcome.kind === "resolved") {
      active.livePrompts.delete(sequence);
      if (outcome.result.usage && !active.terminal) active.usage = outcome.result.usage;
      active.promptSequence = sequence;
      active.stderrStart = stderrStart;
      const interrupted =
        active.interruptRequested ||
        active.runSignal.aborted ||
        this.#closed ||
        Boolean(input.signal?.aborted) ||
        outcome.result.stopReason === "cancelled";
      if (interrupted) {
        void this.#completePromptResolution(active, entry, outcome.result);
        throw new HarnessSteerDeliveryUnknownError(
          "ACP follow-up steer was interrupted after delivery began",
        );
      }
      active.replyEndedDuringSteer = false;
      this.#setPhase(active, "turn");
      this.#flushAssistant(active);
      this.#flushReasoning(active);
      this.#resetReplies(active);
      entry.acknowledged = true;
      void this.#completePromptResolution(active, entry, outcome.result);
      return;
    }

    if (outcome.kind === "rejected") {
      active.livePrompts.delete(sequence);
      active.prompts.delete(sequence);
      const interrupted =
        active.interruptRequested ||
        active.runSignal.aborted ||
        this.#closed ||
        Boolean(input.signal?.aborted);
      if (isExplicitAcpSteerRefusal(outcome.error) && !interrupted) {
        const current = active.prompts.get(active.promptSequence);
        if (current?.settled && active.pendingSteers === 0 && !active.terminal) {
          void this.#resumeSettledPrompt(active, current);
        } else if (active.replyEndedDuringSteer && active.pendingSteers === 0 && !active.terminal) {
          active.replyEndedDuringSteer = false;
          this.#promoteClosingSegments(active);
          this.#enterBackgroundIfIdle(active);
        }
        const detail =
          outcome.error instanceof Error && outcome.error.message
            ? `ACP rejected the follow-up steer: ${outcome.error.message}`
            : "ACP rejected the follow-up steer";
        throw new OpensteerError({
          cause: outcome.error,
          code: "conflict",
          message: this.#sanitizePublicMessage(detail),
        });
      }
      if (!active.terminal && active.livePrompts.size === 0) {
        if (interrupted) {
          this.#finish(active, "interrupted");
        } else {
          const interpretation = this.#classifyError(outcome.error, {
            operation: "prompt",
            providerSessionReference: this.providerSessionReference,
            stderrBeforePrompt: this.#stderrBefore(stderrStart),
            stderrTail: this.#stderrSince(stderrStart),
          });
          if (interpretation.code === harnessSessionBrokenFailureCode) {
            this.#publisher.latchUnusable(interpretation);
          }
          this.#fail(active, interpretation);
        }
      }
      const detail =
        outcome.error instanceof Error && outcome.error.message
          ? `ACP follow-up steer delivery could not be confirmed: ${outcome.error.message}`
          : "ACP follow-up steer delivery could not be confirmed";
      throw new HarnessSteerDeliveryUnknownError(this.#sanitizePublicMessage(detail), {
        cause: outcome.error,
      });
    }

    if (
      outcome.kind === "aborted" ||
      active.terminal ||
      active.interruptRequested ||
      active.runSignal.aborted ||
      this.#closed
    ) {
      active.promptSequence = sequence;
      active.stderrStart = stderrStart;
      void this.#followPrompt(active, entry, promptPromise);
      throw new HarnessSteerDeliveryUnknownError(
        "ACP follow-up steer was cancelled after delivery began",
      );
    }

    // Accepted without refusal: flush pre-steer trace above `message.injected`
    // and let this prompt own turn completion. If a fast steer reply already
    // ended during the admission window, re-evaluate background entry once the
    // steer is acknowledged.
    const replyEnded = active.replyEndedDuringSteer;
    active.replyEndedDuringSteer = false;
    this.#setPhase(active, "turn");
    this.#flushAssistant(active);
    this.#flushReasoning(active);
    this.#resetReplies(active);
    entry.acknowledged = true;
    active.promptSequence = sequence;
    active.stderrStart = stderrStart;
    void this.#followPrompt(active, entry, promptPromise);
    if (startedInBackground && replyEnded && active.pendingSteers === 0) {
      this.#enterBackgroundIfIdle(active);
    }
    return;
  }

  async #steerBlocks(input: HarnessSteerInput): Promise<readonly AcpPromptBlock[]> {
    const parts = resolvedInputSequence(input.input, input.attachments);
    const blocks = await this.#inputBlocks(parts);
    const rewrite = this.#options.hooks.rewritePromptText;
    const rewritten = rewrite
      ? await Promise.all(
          blocks.map(async (block) =>
            block.type === "text"
              ? { ...block, text: await rewrite(block.text, this.#context) }
              : block,
          ),
        )
      : blocks;
    return filterEmptyPromptTextBlocks(rewritten);
  }

  async interrupt(): Promise<void> {
    const active = this.#active;
    if (!active || active.terminal) return;
    active.interruptRequested = true;
    await this.#interruptActive(active);
  }

  rebind(context: HarnessSessionContext): void {
    this.#assertUsable();
    context.signal.throwIfAborted();
    if (this.#active || this.#pending.size)
      throw new Error("An ACP session cannot be rebound during a Run");
    if (this.#context.voiceCall || context.voiceCall)
      throw new Error("A voice call cannot reuse a session");
    assertSameEnvironment(this.#context.environment, context.environment);
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    this.#context = context;
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  async releaseForReuse(): Promise<boolean> {
    return (
      !this.#closed &&
      !this.#publisher.unusable &&
      !this.#processEnded &&
      !this.#active &&
      this.#pending.size === 0 &&
      !this.#persistentApprovalGranted
    );
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    const interaction = this.#pending.get(requestId);
    if (!interaction) {
      throw new OpensteerError({ code: "not_found", message: "ACP Request is no longer pending" });
    }
    if (interaction.kind === "choice") {
      if (response.kind !== "choice" || !interaction.offered.has(response.optionId)) {
        throw invalidRequestResponse();
      }
      this.#pending.delete(requestId);
      if (this.#active) this.#active.lastProgressAt = Date.now();
      interaction.settlement.resolve(response.optionId);
      return;
    }
    if (response.kind !== "form") throw invalidRequestResponse();
    const problem = requestFormAnswersProblem(
      interaction.fields,
      response.answers,
      response.attachments,
    );
    if (problem !== null) {
      throw new OpensteerError({ code: "bad_request", message: problem });
    }
    if (interaction.kind === "permission-question") {
      const optionId = interaction.respond(response.answers);
      if (optionId === null) throw invalidRequestResponse();
      this.#pending.delete(requestId);
      if (this.#active) this.#active.lastProgressAt = Date.now();
      interaction.settlement.resolve(optionId);
      return;
    }
    const wire = interaction.respond(response.answers);
    if (wire.action !== "accept") {
      throw new OpensteerError({
        code: "bad_request",
        message: "Answers did not fit the requested form",
      });
    }
    this.#pending.delete(requestId);
    if (this.#active) this.#active.lastProgressAt = Date.now();
    interaction.settlement.resolve(wire);
  }

  stop(): Promise<void> {
    return (this.#stopPromise ??= this.#stop(true));
  }

  async #initialize(): Promise<AcpInspectionSnapshot> {
    const inspection = await this.#client.initialize({
      capabilities: this.#options.policy.clientCapabilities,
      deadlineMs: this.#options.policy.initializeDeadlineMs,
      info: this.#options.policy.clientInfo,
      ...(this.#options.policy.initializeMetadata
        ? { metadata: this.#options.policy.initializeMetadata }
        : {}),
      signal: this.#lifetime.signal,
    });
    if (this.#options.policy.negotiateProtocol) {
      if (inspection.protocolVersion !== 1 && inspection.protocolVersion !== 2) {
        throw new OpensteerError({
          code: "harness_error",
          message: `ACP engine negotiated unsupported protocol version ${inspection.protocolVersion}`,
        });
      }
    } else if (inspection.protocolVersion !== this.#options.policy.protocolVersion) {
      throw new OpensteerError({
        code: "harness_error",
        message: `ACP engine negotiated protocol ${inspection.protocolVersion}, expected ${this.#options.policy.protocolVersion}`,
      });
    }
    return inspection;
  }

  async #startOrResume(mode: OpenMode, inspection: AcpInspectionSnapshot): Promise<void> {
    this.#acceptsImages = acpAcceptsImages(inspection);
    if (inspection.protocolVersion === 1) {
      this.#steerMetadata = this.#options.hooks.steerPromptMetadata?.(inspection);
      if (
        this.#options.policy.steering === "prompt" ||
        this.#steerMetadata ||
        this.#options.hooks.queueSteer
      )
        this.steer = (input) => this.#steer(input);
    }
    let authenticated = false;
    if (this.#options.policy.eagerAuthentication) {
      const method = this.#options.hooks.authenticationMethod?.(this.#context, inspection);
      if (method) {
        authenticated = true;
        await this.#client.authenticate(method, this.#lifetime.signal);
      }
    }
    const { servers } = await negotiateAcpMcpServers({
      ...(this.#options.policy.acceptsUnadvertisedHttpMcp !== undefined
        ? { acceptsUnadvertisedHttpMcp: this.#options.policy.acceptsUnadvertisedHttpMcp }
        : {}),
      authorization: `Bearer ${this.#context.agentTools.token}`,
      bridgeDirectory: this.#context.threadStateDirectory,
      endpoint: this.#context.agentTools.url,
      inspection,
    });
    const toolMeta = sessionToolMetadata(inspection.agentInfo, servers);
    const hookMeta = this.#options.hooks.sessionMetadata?.(inspection, servers, this.#context);
    const metadata = toolMeta || hookMeta ? { ...toolMeta, ...hookMeta } : undefined;
    const environment = {
      additionalDirectories: this.#context.writableRoots.filter(
        (root) => root !== this.#context.workspacePath,
      ),
      cwd: this.#context.workspacePath,
      mcpServers: servers,
      ...(metadata ? { metadata } : {}),
    };

    const openNativeSession = async (): Promise<AcpSessionSnapshot> => {
      if (mode.type === "start") {
        return this.#client.newSession(environment, this.#lifetime.signal);
      }
      let resume = this.#options.policy.resume;
      if (resume === "discover") {
        const capabilities = inspection.agentCapabilities;
        const sessions = capabilities.sessionCapabilities;
        if (inspection.protocolVersion === 2 || (isRecord(sessions) && isRecord(sessions.resume))) {
          resume = { method: "resume", suppressReplay: false };
        } else if (capabilities.loadSession === true) {
          resume = { method: "load", suppressReplay: true };
        } else {
          // The Host can reconstruct the thread from its portable history.
          throw new OpensteerError({
            code: harnessSessionBrokenFailureCode,
            retryable: true,
            message: "This ACP agent cannot reopen a previous session.",
          });
        }
      }
      if (!resume.suppressReplay) {
        return this.#client.resumeSession(
          mode.reference,
          environment,
          resume,
          this.#lifetime.signal,
        );
      }

      const replayIdleEnabled =
        this.#options.policy.sessionLoadReplayIdleReadiness ?? resume.method === "load";
      const replayIdleGapMs =
        this.#options.policy.sessionLoadReplayIdleGapMs ?? defaultSessionLoadReplayIdleGapMs;
      let idleTimer: NodeJS.Timeout | undefined;
      const idleReady = new Deferred<AcpSessionSnapshot>();
      const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const replayState: ReplayState = {
        onActivity: () => {
          if (!replayIdleEnabled) return;
          clearIdleTimer();
          idleTimer = setTimeout(() => {
            idleTimer = undefined;
            this.#protocolLogger.logMeta("session.load.replay_idle_ready", {
              sessionId: mode.reference,
            });
            idleReady.resolve({
              configOptions: replayState.candidateConfigOptions ?? [],
              metadata: {
                ...(replayState.candidateAvailableCommands
                  ? { availableCommands: replayState.candidateAvailableCommands }
                  : {}),
                replayIdleReady: true,
              },
              ...(replayState.candidateModeId
                ? {
                    modes: {
                      availableModes: [],
                      currentModeId: replayState.candidateModeId,
                    },
                  }
                : {}),
              sessionId: mode.reference,
            });
          }, replayIdleGapMs);
          idleTimer.unref?.();
        },
        sessionId: mode.reference,
      };
      this.#replayState = replayState;
      try {
        const loadPromise = this.#client.resumeSession(
          mode.reference,
          environment,
          resume,
          this.#lifetime.signal,
        );
        const settled = await Promise.race([
          loadPromise.then((value) => ({ provisional: false as const, value })),
          idleReady.promise.then((value) => ({ provisional: true as const, value })),
        ]);
        if (settled.provisional) {
          // Drain the late RPC cleanly without risking an unhandled rejection.
          void loadPromise.catch(() => undefined);
          return settled.value;
        }
        return mergeReplayMetadata(settled.value, replayState);
      } finally {
        clearIdleTimer();
        this.#replayState = undefined;
      }
    };

    let snapshot: AcpSessionSnapshot;
    try {
      snapshot = await openNativeSession();
    } catch (error) {
      if (!authenticated && isAuthRequiredRpcError(error) && !this.#lifetime.signal.aborted) {
        const method =
          this.#options.hooks.authenticationMethod?.(this.#context, inspection) ??
          selectHeadlessAuthMethod(inspection);
        if (method) {
          authenticated = true;
          this.#protocolLogger.logMeta("session.auto_authenticate", { method });
          await this.#client.authenticate(method, this.#lifetime.signal);
          snapshot = await openNativeSession();
        } else {
          throw error;
        }
      } else if (
        mode.type === "resume" &&
        isBrokenAcpResumeRpcError(error, this.#lifetime.signal)
      ) {
        const classified = this.#classifyError(error, {
          operation: "resume",
          stderrTail: this.#stderrTail(),
        });
        if (classified.code === "harness_error") {
          throw new OpensteerError({
            cause: error,
            code: harnessSessionBrokenFailureCode,
            message: classified.message,
            retryable: true,
          });
        }
        throw classified;
      } else {
        throw error;
      }
    }

    if (mode.type === "resume" && snapshot.sessionId !== mode.reference) {
      throw new OpensteerError({
        code: "harness_error",
        message: `ACP resumed ${snapshot.sessionId} instead of ${mode.reference}`,
      });
    }
    if (!snapshot.sessionId.trim()) {
      throw new OpensteerError({ code: "harness_error", message: "ACP returned no session id" });
    }
    this.#providerSessionReference = snapshot.sessionId;
    await this.#configureSession(snapshot);
  }

  async #configureSession(snapshot: AcpSessionSnapshot): Promise<void> {
    const signal = this.#lifetime.signal;
    const sessionId = snapshot.sessionId;
    const policy = this.#options.policy.model;
    if (policy.type === "discovered") {
      return policy.configure(this.#client, snapshot, this.#context, signal);
    }
    const modeId = this.#options.policy.accessModeIds?.[this.#context.accessMode];
    if (
      modeId &&
      snapshot.modes?.availableModes.some((mode) => mode.id === modeId) &&
      snapshot.modes.currentModeId !== modeId
    ) {
      await this.#client.setMode(sessionId, modeId, signal);
    }
    const selection = this.#context.modelSelection;
    const modelId = selection.nativeModelId ?? selection.modelId;
    if (policy.type === "set-model") {
      const effort = policy.effortOptionId ? selection.options[policy.effortOptionId] : undefined;
      await this.#client.setModel(
        sessionId,
        modelId,
        typeof effort === "string" && policy.effortMetadataKey
          ? { [policy.effortMetadataKey]: effort }
          : undefined,
        signal,
      );
      return;
    }
    const modelOption = snapshot.configOptions.find(
      (option) => option.category === policy.modelCategory,
    );
    const offeredModels = modelOption?.type === "select" ? (modelOption.options ?? []) : [];
    const offered = offeredModels.some((option) => option.value === modelId);
    const legacy = policy.legacyModelSuffixes?.some((suffix) =>
      offeredModels.some((option) => modelId === `${option.value}-${suffix}`),
    );
    if (!modelOption || (!offered && !legacy)) {
      throw new OpensteerError({
        code: "bad_request",
        message: `${this.#options.engineLabel} does not offer model ${modelId} in this session`,
      });
    }
    const configured =
      modelOption.currentValue === modelId
        ? snapshot.configOptions
        : await this.#client.setConfigOption(
            sessionId,
            { id: modelOption.id, type: "select", value: modelId },
            signal,
          );
    const effort = selection.options[policy.effortOptionId];
    const effortOption = configured.find((option) => option.category === policy.effortCategory);
    if (
      effortOption &&
      typeof effort === "string" &&
      effortOption.options?.some((option) => option.value === effort)
    ) {
      if (effortOption.currentValue !== effort) {
        await this.#client.setConfigOption(
          sessionId,
          { id: effortOption.id, type: "select", value: effort },
          signal,
        );
      }
    } else if (typeof effort === "string") {
      throw new OpensteerError({
        code: "bad_request",
        message: `${this.#options.engineLabel} does not offer effort ${effort} for this model`,
      });
    }
  }

  async #inputBlocks(parts: ReturnType<typeof resolvedInputSequence>) {
    const blocks: AcpPromptBlock[] = [];
    for (const part of parts) {
      if (part.type === "text") {
        if (part.text.length > 0) {
          blocks.push({ type: "text", text: part.text });
        }
      } else {
        // A self-updating agent can change between inspection and launch.
        if (this.#options.policy.model.type === "discovered" && !this.#acceptsImages)
          throw new OpensteerError({
            code: "bad_request",
            message:
              "This agent did not advertise image input. Refresh the account or choose an image-capable agent.",
          });
        const bytes = await readVerifiedAttachmentBytes(part.attachment);
        const mimeType = sniffImageMimeType(bytes) ?? part.attachment.attachment.mediaType;
        blocks.push({
          data: bytes.toString("base64"),
          mimeType,
          type: "image",
        });
      }
    }
    return blocks;
  }

  async #promptBlocks(run: HarnessRunInput): Promise<{
    blocks: readonly AcpPromptBlock[];
    ticket: GuidanceTicket;
  }> {
    const parts = run.inputs.flatMap((input) => resolvedInputSequence(input, run.attachments));
    const blocks = await this.#inputBlocks(parts);
    const guidance = [
      this.#context.platformGuide,
      this.#context.instructions,
      durableHistoryWindowNotice(this.#context),
      await renderHarnessSkillCatalog(this.#context.skills),
    ]
      .filter(Boolean)
      .join("\n\n");
    const facts = [
      initialContinuationContextPrompt(this.#context),
      `## This Run's computers\n${this.#context.machineAccessNotice}`,
      harnessTurnPreamble(run, (input) =>
        resolvedInputSequence(input, run.attachments)
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
      ),
    ]
      .filter(Boolean)
      .join("\n\n");
    const rewrite = this.#options.hooks.rewritePromptText;
    const rewritten = await Promise.all(
      [
        { type: "text" as const, text: guidance },
        { type: "text" as const, text: facts },
        ...blocks,
      ].map(async (block) =>
        block.type === "text" && rewrite
          ? { ...block, text: await rewrite(block.text, this.#context) }
          : block,
      ),
    );
    const stable = rewritten[0]!;
    const ticket = this.#guidance.prepare(stable.type === "text" ? stable.text : "");
    const selected = ticket.send === undefined ? rewritten.slice(1) : rewritten.slice();
    if (slashInput(run.inputs[0])) {
      const [command] = selected.splice(selected.length - blocks.length, 1);
      if (command) selected.unshift(command);
    }
    return { blocks: filterEmptyPromptTextBlocks(selected), ticket };
  }

  #handleUpdate(sessionId: string, update: unknown): void {
    const replay = this.#replayState;
    if (replay) {
      if (sessionId === replay.sessionId) {
        replay.lastActivityAt = Date.now();
        replay.onActivity();
        if (isStartupMetadataUpdate(update)) {
          if (
            update.sessionUpdate === "config_option_update" &&
            Array.isArray(update.configOptions)
          ) {
            replay.candidateConfigOptions = sessionOptions(update.configOptions);
          } else if (
            update.sessionUpdate === "current_mode_update" &&
            typeof update.currentModeId === "string"
          ) {
            replay.candidateModeId = update.currentModeId;
          } else if (
            update.sessionUpdate === "available_commands_update" &&
            Array.isArray(update.availableCommands)
          ) {
            replay.candidateAvailableCommands = update.availableCommands;
          }
          this.#options.hooks.normalizeUpdate?.(update, sessionId);
        }
      }
      return;
    }
    const normalized =
      this.#options.hooks.normalizeUpdate?.(update, sessionId) ?? normalizeAcpUpdate(update);
    for (const entry of normalized) {
      if (
        entry.kind !== "compaction" ||
        entry.nodeKey ||
        sessionId !== this.#providerSessionReference
      )
        continue;
      this.#guidance.compacted(entry.compactionId);
    }
    if (this.#closed) return;
    const active = this.#active;
    if (sessionId === this.#providerSessionReference) {
      if (isRecord(update) && !active?.interruptRequested)
        this.#commandTerminals.update(
          update,
          (call, ended) => {
            const background = this.#background.get(call.id);
            if (background && !this.#commandTerminals.listed(call.id)) {
              this.#trackCommand({
                ...background,
                ...call,
                ...(ended
                  ? { status: commandExit(call) === undefined ? "failed" : "completed" }
                  : {}),
              });
            } else if (active && !active.terminal) this.#applyTool(active, call);
          },
          (call) => this.#trackCommand(call),
        );
      for (const entry of normalized) {
        if (entry.kind !== "tool" || entry.nodeKey) continue;
        const previous = this.#background.get(entry.toolCall.id);
        if (previous && !this.#commandTerminals.listed(entry.toolCall.id))
          this.#trackCommand({ ...previous, ...entry.toolCall });
      }
      if (
        active &&
        !active.terminal &&
        !active.interruptRequested &&
        isRecord(update) &&
        update.sessionUpdate === "usage_update" &&
        typeof update.used === "number" &&
        Number.isSafeInteger(update.used) &&
        update.used >= 0
      ) {
        this.#publish(
          contextMeasurement(
            update.used,
            typeof update.size === "number" ? update.size : undefined,
          ),
        );
      }
    }
    if (!active || active.terminal || active.interruptRequested) return;
    active.lastProgressAt = Date.now();
    const foreign = sessionId !== this.#providerSessionReference;
    const sessionKey = active.childSessions.get(sessionId);
    if (foreign && !sessionKey) return;
    if (sessionKey && isRecord(update) && update.sessionUpdate === "state_update") {
      if (update.state === "idle") {
        const error =
          isRecord(update.error) && typeof update.error.message === "string"
            ? update.error.message
            : unfinishedPrompt(update.stopReason);
        this.#applyUpdate(active, {
          kind: "subagent",
          key: sessionKey,
          state:
            update.stopReason === "cancelled"
              ? "interrupted"
              : error || update.stopReason === "error"
                ? "failed"
                : "completed",
          ...(error ? { result: error } : {}),
        });
      } else if (update.state === "running") {
        active.nodes.update(sessionKey, { awaited: true });
      }
      return;
    }
    for (const entry of normalized) {
      const nodeKey = foreign ? sessionKey : entry.nodeKey;
      if (nodeKey && !active.nodes.nodeId(nodeKey)) continue;
      if (isTurnActivityUpdate(entry)) this.#ensureRunStarted(active);
      this.#applyUpdate(active, { ...entry, ...(nodeKey ? { nodeKey } : {}) });
    }
  }

  #applyUpdate(active: ActiveTurn, update: AcpNormalizedUpdate): void {
    if ((update.kind === "assistant" || update.kind === "thought") && update.nodeKey) {
      const blockId = update.messageId ?? update.kind;
      const key = JSON.stringify([update.nodeKey, update.kind, blockId]);
      const previous = active.childText.get(key);
      active.childText.set(key, {
        nodeKey: update.nodeKey,
        kind: update.kind,
        blockId,
        text: (previous?.text ?? "") + update.text,
      });
      if (update.kind === "assistant") active.nodes.progress(update.nodeKey, update.text);
      return;
    }
    if (update.kind === "reply-ended" && update.nodeKey) {
      this.#flushChild(active, update.nodeKey);
      return;
    }
    if (active.assistantHoldActive && update.kind !== "assistant" && update.kind !== "plan") {
      this.#flushHeldAssistant(active);
      active.assistantHoldActive = false;
    }
    switch (update.kind) {
      case "assistant": {
        if (active.assistantHoldActive) {
          active.heldAssistant.push({
            ...(update.messageId ? { messageId: update.messageId } : {}),
            text: update.text,
          });
          active.heldAssistantCharacters += update.text.length;
          if (
            active.heldAssistantCharacters > (this.#options.hooks.holdAssistant?.maxCharacters ?? 0)
          ) {
            this.#flushHeldAssistant(active);
            active.assistantHoldActive = false;
          }
          return;
        }
        if (!update.text) return;
        this.#resumeReply(active);
        active.replyEndedDuringSteer = false;
        this.#setPhase(active, "turn");
        // Model prose after a tool call implies earlier open tools are async,
        // so a single reply-ended after tool_call + status text still enters background.
        active.replyStartedTool = false;
        this.#flushReasoning(active);
        const sourceMessageId = update.messageId || null;
        if (
          active.openAssistant !== null &&
          sourceMessageId !== null &&
          active.openAssistant.sourceMessageId !== null &&
          active.openAssistant.sourceMessageId !== sourceMessageId
        ) {
          this.#flushAssistant(active);
        }
        if (active.openAssistant === null) {
          active.openAssistant = { sourceMessageId, text: "" };
        } else if (active.openAssistant.sourceMessageId === null && sourceMessageId !== null) {
          active.openAssistant.sourceMessageId = sourceMessageId;
        }
        active.openAssistant.text += update.text;
        this.#publish({ data: { text: update.text }, type: "assistant.delta" });
        return;
      }
      case "thought": {
        if (!update.text) return;
        this.#resumeReply(active);
        active.replyEndedDuringSteer = false;
        this.#setPhase(active, "turn");
        this.#flushAssistant(active);
        const sourceMessageId = update.messageId || null;
        if (
          active.openReasoning !== null &&
          sourceMessageId !== null &&
          active.openReasoning.sourceMessageId !== null &&
          active.openReasoning.sourceMessageId !== sourceMessageId
        ) {
          this.#flushReasoning(active);
        }
        if (active.openReasoning === null) {
          const segmentIndex = active.nextReasoningSegment++;
          const blockId =
            sourceMessageId !== null && !active.flushedReasoningIds.has(sourceMessageId)
              ? sourceMessageId
              : sourceMessageId !== null
                ? `${sourceMessageId}:${segmentIndex}`
                : segmentIndex === 0
                  ? "reasoning"
                  : `reasoning:${segmentIndex}`;
          active.openReasoning = { blockId, sourceMessageId, text: "" };
        } else if (active.openReasoning.sourceMessageId === null && sourceMessageId !== null) {
          active.openReasoning.sourceMessageId = sourceMessageId;
        }
        active.openReasoning.text += update.text;
        this.#publish({
          data: { blockId: active.openReasoning.blockId, text: update.text },
          type: "reasoning.delta",
        });
        return;
      }
      case "tool":
        if (update.nodeKey) this.#flushChild(active, update.nodeKey);
        this.#applyTool(active, update.toolCall, update.nodeKey);
        return;
      case "subagent": {
        update = { ...update, key: active.childSessions.get(update.key) ?? update.key };
        if (active.settledNodes.has(update.key)) return;
        if (update.state === "started") {
          if (!active.nodes.nodeId(update.key) && !update.nodeKey && !update.parentKey) {
            active.replyEndedDuringSteer = false;
            this.#setPhase(active, "turn");
          }
          active.nodes.ensure(update.key, {
            awaited: update.awaited ?? true,
            parentKey: update.parentKey ?? null,
            originCallId: update.originCallId ?? null,
            nativeRef: update.key,
            ...(update.model ? { model: update.model } : {}),
            ...(update.prompt ? { prompt: update.prompt } : {}),
            ...(update.sessionReference ? { sessionRef: update.sessionReference } : {}),
            ...(update.title ? { title: update.title } : {}),
          });
          active.nodes.update(update.key, {
            ...update,
            originCallId: active.nodes.originCallId(update.key) ?? update.originCallId ?? null,
          });
          if (update.sessionReference)
            active.childSessions.set(update.sessionReference, update.key);
          if (update.result) {
            active.nodes.noteResult(update.key, update.result);
            active.nodeResults.set(update.key, update.result);
          }
        } else {
          this.#flushChild(active, update.key);
          active.settledNodes.add(update.key);
          const result = update.result ?? active.nodeResults.get(update.key);
          active.nodes.complete(update.key, update.state, result ? { result } : {});
          if (result) active.nodeResults.set(update.key, result);
          if (active.waitingForChildren) queueMicrotask(() => this.#resumeAfterChildren(active));
        }
        return;
      }
      case "usage":
        active.usage = update;
        return;
      case "reply-ended": {
        this.#flushReasoning(active);
        const reply = this.#flushAssistant(active);
        const startedTool = active.replyStartedTool;
        active.replyStartedTool = false;
        if (startedTool) return;
        if (active.pendingSteers > 0) {
          active.replyEndedDuringSteer = true;
          return;
        }
        this.#promoteClosingSegments(active);
        if (
          reply &&
          active.phase !== "background" &&
          active.tools.size === 0 &&
          active.nodes.liveKeys().length === 0 &&
          this.#pending.size === 0 &&
          reply.text.length >= 180 &&
          !isShortInterimNarration(reply.text)
        ) {
          active.completedNoToolReply = reply.messageId;
        }
        this.#enterBackgroundIfIdle(active);
        return;
      }
      case "plan":
        if (update.steps && !update.nodeKey)
          for (const event of planEvents("acp", update.steps)) this.#publish(event);
        return;
      case "compaction":
      case "ignore":
        return;
    }
  }

  #flushChild(active: ActiveTurn, nodeKey: string): void {
    for (const [key, block] of active.childText) {
      if (block.nodeKey !== nodeKey) continue;
      if (block.kind === "assistant") active.nodes.message(nodeKey, block.text);
      else active.nodes.reasoning(nodeKey, block.blockId, block.text);
      active.childText.delete(key);
    }
  }

  /**
   * Turns an engine's tool frames into exactly one `tool.started` and at most
   * one `tool.completed` per call. Engines resend frames for calls they
   * already closed: Antigravity fails every open call on an unrelated step
   * error and then announces those calls again, and carries background
   * commands into later turns. So the first frame of a call starts it, a
   * terminal frame finishes it, and a finished call, or one an earlier Run
   * announced, takes nothing more.
   */
  #applyTool(active: ActiveTurn, call: AcpToolCall, nodeKey?: string): void {
    const nodeId = nodeKey ? active.nodes.nodeId(nodeKey) : undefined;
    if (nodeKey && !nodeId) return;
    const toolKey = JSON.stringify([nodeKey ?? null, call.id]);
    if (active.finishedTools.has(toolKey) || this.#endedTools.has(toolKey)) return;
    const earlier = active.tools.get(toolKey);
    if (!nodeKey) call = this.#commandTerminals.bind(call);
    const merged = { ...earlier, ...call };
    const terminal = isTerminalAcpToolCall(merged);
    if (!nodeKey && !earlier) {
      this.#resumeReply(active);
      this.#flushAssistant(active);
      this.#resetReplies(active);
      active.replyEndedDuringSteer = false;
      active.replyStartedTool = true;
    }
    if (terminal) {
      active.tools.delete(toolKey);
      active.finishedTools.add(toolKey);
    } else {
      active.tools.set(toolKey, merged);
    }
    const tool =
      this.#options.hooks.toolIdentity?.(merged, this.#context) ?? acpToolIdentity(merged);
    const waitingForProxyInput =
      tool.namespace === "opensteer" &&
      tool.name === "tool_call" &&
      merged.rawInput === undefined &&
      !terminal;
    if (!active.startedTools.has(toolKey) && !waitingForProxyInput) {
      active.startedTools.add(toolKey);
      if (!nodeKey) {
        this.#setPhase(active, "turn");
        this.#flushAssistant(active);
        this.#flushReasoning(active);
      }
      if (nodeKey) active.nodes.progress(nodeKey, merged.title ?? "Running tool");
      this.#publish({
        data: {
          ...(nodeId ? { nodeId } : {}),
          arguments: acpToolArguments(merged, tool),
          callId: merged.id,
          tool,
        },
        type: "tool.started",
      });
    }
    if (!terminal && isCommand(merged)) {
      const previous = earlier ? commandText(earlier) : "";
      const current = commandText(merged);
      const text = current.startsWith(previous) ? current.slice(previous.length) : current;
      if (text) this.#publish({ type: "tool.delta", data: { callId: merged.id, text } });
    }
    if (terminal) {
      const cancelled =
        merged.status === "cancelled" || this.#options.hooks.isCancelledToolCall?.(merged) === true;
      const exitCode = !cancelled && isCommand(merged) ? commandExit(call) : undefined;
      this.#publish({
        data: {
          callId: merged.id,
          ...(nodeId ? { nodeId } : {}),
          isError: !cancelled && (merged.status === "failed" || Boolean(exitCode)),
          // A cancelled call never returned: what it did is unknown.
          ...(cancelled ? { outcome: "cancelled" as const } : {}),
          output: {
            ...toolOutputWithImages(
              acpFileChanges(merged) ?? merged.rawOutput ?? merged.content,
              this.#context.imageStore,
              merged.rawOutput !== undefined ? merged.content : undefined,
            ),
            ...(exitCode === undefined ? {} : { exitCode }),
          },
        },
        type: "tool.completed",
      });
    }
    for (const update of this.#options.hooks.toolUpdates?.(merged) ?? [])
      this.#applyUpdate(
        active,
        update.kind === "subagent" && nodeKey ? { ...update, parentKey: nodeKey } : update,
      );
  }

  #resetReplies(active: ActiveTurn): void {
    active.closingSegments.length = 0;
    active.completedNoToolReply = undefined;
  }

  #promote(active: ActiveTurn, messageId: MessageId): void {
    if (active.promotedMessageIds.has(messageId) || active.pendingSteers > 0) return;
    active.promotedMessageIds.add(messageId);
    this.#publish({ type: "assistant.message.phase", data: { messageId, phase: "final_answer" } });
  }

  // Only promote earlier segments once a no-tool closing boundary is confirmed
  // (`reply-ended` or turn finish), so pre-tool progress notes are never promoted.
  #promoteClosingSegments(active: ActiveTurn): void {
    if (active.closingSegments.length < 2) return;
    const lastIndex = active.closingSegments.length - 1;
    for (let index = 0; index < lastIndex; index += 1) {
      const candidate = active.closingSegments[index]!;
      const supersededNarration =
        candidate.text.length < 180 &&
        isShortInterimNarration(candidate.text) &&
        active.closingSegments
          .slice(index + 1)
          .some((later) => later.text.length > 2 * candidate.text.length);
      if (!supersededNarration) {
        this.#promote(active, candidate.messageId);
      }
    }
    const last = active.closingSegments[lastIndex]!;
    active.closingSegments.length = 0;
    active.closingSegments.push(last);
  }

  // A substantive reply ended without tools, yet the same prompt resumed
  // (for example a Stop hook requested a follow-up edit).
  #resumeReply(active: ActiveTurn): void {
    if (active.completedNoToolReply) this.#promote(active, active.completedNoToolReply);
    active.completedNoToolReply = undefined;
  }

  #flushAssistant(active: ActiveTurn): RootReply | undefined {
    const segment = active.openAssistant;
    active.openAssistant = null;
    if (!segment?.text) return;
    const messageId = createId("message");
    this.#publish({
      data: { content: [{ text: segment.text, type: "text" }], messageId },
      type: "assistant.message",
    });
    const text = segment.text.trim();
    if (!text) return;
    const reply: RootReply = { messageId, text };
    active.closingSegments.push(reply);
    return reply;
  }

  #flushReasoning(active: ActiveTurn): void {
    const segment = active.openReasoning;
    active.openReasoning = null;
    if (!segment?.text) return;
    active.flushedReasoningIds.add(segment.blockId);
    if (segment.sourceMessageId) active.flushedReasoningIds.add(segment.sourceMessageId);
    this.#publish({
      data: { blockId: segment.blockId, text: segment.text },
      type: "reasoning.completed",
    });
  }

  /**
   * Saves what the turn streamed as durable events. Every terminal path runs
   * it: clients drop live text at the terminal event, so a failed or stopped
   * turn would otherwise lose the partial reply the person already saw.
   */
  #flushTurn(active: ActiveTurn): void {
    for (const key of active.nodes.liveKeys()) this.#flushChild(active, key);
    this.#flushAssistant(active);
    this.#flushReasoning(active);
    this.#flushPendingTools(active);
  }

  #flushPendingTools(active: ActiveTurn): void {
    for (const [toolKey, merged] of active.tools) {
      if (active.startedTools.has(toolKey)) continue;
      active.startedTools.add(toolKey);
      const [nodeKey] = JSON.parse(toolKey) as [string | null, string];
      const nodeId = nodeKey ? active.nodes.nodeId(nodeKey) : undefined;
      if (nodeKey && !nodeId) continue;
      const tool =
        this.#options.hooks.toolIdentity?.(merged, this.#context) ?? acpToolIdentity(merged);
      if (nodeKey) active.nodes.progress(nodeKey, merged.title ?? "Running tool");
      this.#publish({
        data: {
          ...(nodeId ? { nodeId } : {}),
          arguments: acpToolArguments(merged, tool),
          callId: merged.id,
          tool,
        },
        type: "tool.started",
      });
    }
  }

  #flushHeldAssistant(active: ActiveTurn): void {
    active.assistantHoldActive = false;
    const held = active.heldAssistant.splice(0);
    active.heldAssistantCharacters = 0;
    for (const update of held) {
      this.#applyUpdate(active, { ...update, kind: "assistant" });
    }
  }

  async #settleHeldAssistant(active: ActiveTurn): Promise<AcpHeldAssistantDecision> {
    const hold = this.#options.hooks.holdAssistant;
    if (!hold) return { status: "succeeded" };
    const deadline = Date.now() + hold.deadlineMs;
    let decision = this.#heldAssistantDecision(active);
    while (
      decision.status !== "failed" &&
      (active.heldAssistant.length > 0 || decision.status === "pending") &&
      !this.#processEnded &&
      !active.terminal
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await this.#waitForStderrOrProcessExit(remaining);
      decision = this.#heldAssistantDecision(active);
    }
    return decision;
  }

  #heldAssistantText(active: ActiveTurn): string {
    return this.#redactSecrets(active.heldAssistant.map((update) => update.text).join("")).trim();
  }

  #heldAssistantDecision(active: ActiveTurn): AcpHeldAssistantDecision {
    const hold = this.#options.hooks.holdAssistant;
    if (!hold) return { status: "succeeded" };
    return hold.settle({
      assistantText: this.#heldAssistantText(active),
      providerSessionReference: this.providerSessionReference,
      stderrBeforePrompt: this.#stderrBefore(active.stderrStart),
      stderrTail: this.#stderrSince(active.stderrStart),
    });
  }

  #waitForStderrOrProcessExit(deadlineMs: number): Promise<void> {
    if (this.#processEnded) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = () => {
        if (timer) clearTimeout(timer);
        this.#stderrWaiters.delete(done);
        resolve();
      };
      this.#stderrWaiters.add(done);
      timer = setTimeout(done, deadlineMs);
    });
  }

  #clearTurnTimers(active: ActiveTurn): void {
    if (active.cancelTimer !== undefined) {
      clearTimeout(active.cancelTimer);
      active.cancelTimer = undefined;
    }
    if (active.inactivityTimer !== undefined) {
      clearTimeout(active.inactivityTimer);
      active.inactivityTimer = undefined;
    }
  }

  #startInactivityWatchdog(active: ActiveTurn): void {
    const timeoutMs = this.#options.policy.inactivityTimeoutMs ?? defaultInactivityTimeoutMs;
    if (timeoutMs <= 0 || active.terminal) return;
    if (active.inactivityTimer !== undefined) {
      clearTimeout(active.inactivityTimer);
      active.inactivityTimer = undefined;
    }
    const schedule = () => {
      if (active.terminal || active.interruptRequested || this.#closed) return;
      const now = Date.now();
      const remaining = active.lastProgressAt + timeoutMs - now;
      if (remaining > 0) {
        const sleepMs = Math.min(remaining, maxInactivityCheckIntervalMs);
        const scheduledAt = now;
        active.inactivityTimer = setTimeout(() => {
          active.inactivityTimer = undefined;
          if (active.terminal || active.interruptRequested || this.#closed) return;
          const wokeAt = Date.now();
          // Absorb OS sleep/wake jumps so closing a laptop lid doesn't kill a live turn.
          if (wokeAt - scheduledAt > sleepMs + sleepJumpThresholdMs) {
            active.lastProgressAt = wokeAt;
          }
          schedule();
        }, sleepMs);
        active.inactivityTimer.unref?.();
        return;
      }
      // Pause watchdog while waiting on user interactions, active tools, or active subagents.
      if (this.#pending.size > 0 || active.tools.size > 0 || active.nodes.liveKeys().length > 0) {
        active.lastProgressAt = Date.now();
        schedule();
        return;
      }
      void this.#retireInactiveTurn(active, timeoutMs);
    };
    schedule();
  }

  async #retireInactiveTurn(active: ActiveTurn, timeoutMs: number): Promise<void> {
    if (active.terminal || active.interruptRequested || this.#closed) return;
    this.#clearTurnTimers(active);
    this.#protocolLogger.logMeta("turn.inactivity_timeout", {
      sessionId: this.#providerSessionReference,
      timeoutMs,
    });
    const check = this.#options.hooks.checkInactivityCompletion;
    const outcome =
      check && this.#providerSessionReference
        ? await withTimeout(
            Promise.resolve(
              check({
                assistantText: this.#heldAssistantText(active),
                context: this.#context,
                providerSessionReference: this.#providerSessionReference,
              }),
            ),
            inactivityOutcomeCheckTimeoutMs,
            {
              timeoutError: () => new Error("Inactivity completion check timed out"),
            },
          ).catch(() => undefined)
        : undefined;
    if (active.terminal || active.interruptRequested || this.#closed) return;
    this.#expectedProcessExit = true;
    if (outcome === "completed") {
      this.#flushHeldAssistant(active);
      this.#publisher.latchUnusable(
        new OpensteerError({
          code: "timeout",
          message: `${this.#options.engineLabel} stopped responding after finishing the turn.`,
          retryable: true,
        }),
      );
      this.#finish(active, "completed");
      void this.#process.terminate(0).catch(() => undefined);
      return;
    }
    if (outcome) {
      if (outcome.discardAssistant) active.heldAssistant.length = 0;
      else this.#flushHeldAssistant(active);
      const failure = this.#sanitizeError(outcome.error);
      this.#publisher.latchUnusable(failure);
      this.#fail(active, failure);
      void this.#process.terminate(0).catch(() => undefined);
      return;
    }
    this.#flushHeldAssistant(active);
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
    const timeoutError = new OpensteerError({
      code: "timeout",
      message: `${this.#options.engineLabel} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so Opensteer stopped the turn and restarted the agent.`,
      retryable: true,
    });
    this.#publisher.latchUnusable(timeoutError);
    this.#fail(active, timeoutError);
    void this.#process.terminate(0).catch(() => undefined);
  }

  async #interruptActive(active: ActiveTurn): Promise<void> {
    if (active.terminal) return;
    const cancelPolicy = this.#options.policy.cancel;
    if (active.cancelTimer !== undefined) return;
    const timeout = cancelPolicy?.timeoutMs ?? defaultCancelTimeoutMs;
    active.cancelTimer = setTimeout(() => {
      active.cancelTimer = undefined;
      if (active.terminal) return;
      this.#protocolLogger.logMeta("session.cancel_timeout", {
        sessionId: this.#providerSessionReference,
        timeoutMs: timeout,
      });
      this.#expectedProcessExit = true;
      this.#publisher.latchUnusable(
        new OpensteerError({
          code: "timeout",
          message: `${this.#options.engineLabel} did not finish cancellation within ${Math.max(1, Math.round(timeout / 1_000))}s; its process was stopped.`,
          retryable: true,
        }),
      );
      this.#flushHeldAssistant(active);
      this.#finish(active, "interrupted");
      void this.#process.terminate(0).catch(() => undefined);
    }, timeout);
    active.cancelTimer.unref?.();
    if (!active.promptWritten) await active.promptWrittenDeferred.promise;
    if (active.terminal) return;
    try {
      await this.#client.cancel(this.providerSessionReference, cancelPolicy?.metadata);
    } catch (error) {
      if (!this.#closed && !active.terminal)
        this.#publisher.latchUnusable(
          this.#classifyError(error, {
            operation: "cancel",
            stderrTail: this.#stderrTail(),
          }),
        );
    }
  }

  #awaitingChildren(active: ActiveTurn) {
    return active.nodes.liveKeys().some((key) => active.nodes.state(key)?.awaited);
  }

  #resumeAfterChildren(active: ActiveTurn) {
    if (
      !active.waitingForChildren ||
      this.#awaitingChildren(active) ||
      active.terminal ||
      active.interruptRequested ||
      active.pendingSteers ||
      active.livePrompts.size
    )
      return;
    active.waitingForChildren = false;
    this.#setPhase(active, "turn");
    const sequence = ++active.nextPromptSequence;
    const entry: ActivePrompt = {
      sequence,
      stderrStart: this.#stderrPosition(),
      acknowledged: true,
    };
    active.promptSequence = sequence;
    active.prompts.set(sequence, entry);
    active.livePrompts.add(sequence);
    const results = Array.from(active.nodeResults.values()).join("\n").slice(-8000);
    void this.#followPrompt(
      active,
      entry,
      this.#client.prompt(
        this.providerSessionReference,
        [
          {
            type: "text",
            text: "The background agents finished. Report their results.\n" + results,
          },
        ],
        this.#lifetime.signal,
      ),
    );
  }

  #trackCommand(call: AcpToolCall) {
    const label = commandLabel(call);
    const output = commandText(call).slice(-4096);
    if (!isTerminalAcpToolCall(call)) {
      this.#background.set(call.id, call);
      this.#context.onBackgroundWork?.({
        type: "running",
        id: call.id,
        kind: "command",
        label,
        output,
        callId: call.id,
      });
      return;
    }
    this.#background.delete(call.id);
    const code = commandExit(call);
    const outcome =
      call.status === "cancelled" || this.#options.hooks.isCancelledToolCall?.(call)
        ? "cancelled"
        : call.status === "failed" || code
          ? "failed"
          : "completed";
    const exit = code === undefined ? "" : " (exit " + code + ")";
    this.#context.onBackgroundWork?.({
      type: "ended",
      id: call.id,
      outcome,
      output,
      ...(outcome !== "cancelled" && !this.#closed && !this.#active?.interruptRequested
        ? { wake: "Background command " + outcome + exit + ": " + label + "\n" + output }
        : {}),
    });
  }

  async #permission(request: AcpPermissionRequest, signal: AbortSignal): Promise<string | null> {
    const active = this.#active;
    if (!active || active.terminal || active.interruptRequested) return null;
    active.lastProgressAt = Date.now();
    const nodeKey =
      request.nodeKey ??
      (request.sessionId ? active.childSessions.get(request.sessionId) : undefined);
    if (request.sessionId && request.sessionId !== this.#providerSessionReference && !nodeKey)
      return null;
    const nodeId = nodeKey ? active.nodes.nodeId(nodeKey) : undefined;
    if (nodeKey && !nodeId) return null;
    this.#ensureRunStarted(active);
    const offered = new Set(request.options.map((option) => option.id));
    // Engine-specific user questions riding on `session/request_permission` must
    // always reach the person, even when access mode auto-approves tool permissions.
    const question = this.#options.hooks.extractPermissionQuestion?.(request);
    if (question) {
      const settlement = new Deferred<string | null>();
      const requestId = createId("request");
      const fields = [question.field];
      this.#pending.set(requestId, {
        fields,
        kind: "permission-question",
        respond: (answers) => {
          const optionId = question.respond(answers);
          return optionId !== null && offered.has(optionId) ? optionId : null;
        },
        root: !nodeKey,
        settlement,
      });
      if (!nodeKey) this.#setPhase(active, "turn");
      this.#publish({
        data: {
          request: {
            ...pendingRequest(requestId, active, this.#context, request.toolCall.id, {
              fields,
              kind: "form",
              title: question.title ?? untitledQuestionTitle,
            }),
            ...(nodeId ? { originatingNodeId: nodeId } : {}),
          },
        },
        type: "request.opened",
      });
      return this.#awaitInteraction(requestId, settlement, signal);
    }
    // Opensteer resolves and reviews each effect itself. A tool title is not proof of its server.
    const mcp = acpMcpTool(request.toolCall);
    const decision = this.#options.hooks.permissionDisposition?.(request, this.#context) ?? "ask";
    const disposition =
      decision === "ask" && mcp && isOpensteerMcpServer(mcp.server) ? "allow" : decision;
    if (disposition === "allow" || disposition === "deny") {
      const selected = selectAutoPermissionOption(request.options, disposition);
      if (selected) return selected.id;
      if (disposition === "deny") return null;
    }
    const choices = this.#options.hooks
      .permissionChoices(request)
      .filter((choice) => offered.has(choice.optionId));
    if (choices.length === 0) return null;
    const settlement = new Deferred<string | null>();
    const requestId = createId("request");
    this.#pending.set(requestId, {
      kind: "choice",
      offered: new Set(choices.map((choice) => choice.optionId)),
      root: !nodeKey,
      settlement,
    });
    if (!nodeKey) this.#setPhase(active, "turn");
    this.#publish({
      data: {
        request: {
          ...pendingRequest(requestId, active, this.#context, request.toolCall.id, {
            detail: permissionDetail(request.toolCall),
            kind: "choice",
            options: choices.map(requestChoice),
            risk: "medium",
            title: request.toolCall.title ?? request.toolCall.name ?? "Allow this action?",
          }),
          ...(nodeId ? { originatingNodeId: nodeId } : {}),
        },
      },
      type: "request.opened",
    });
    const answer = await this.#awaitInteraction(requestId, settlement, signal);
    const choice = choices.find((choice) => choice.optionId === answer);
    const native = request.options.find((option) => option.id === answer);
    // ACP names an approval that outlives the call `allow_always`; the session keeps it.
    if (choice?.hint === "allow-for-run" || native?.kind === "allow_always")
      this.#persistentApprovalGranted = true;
    return answer;
  }

  async #elicitation(
    request: AcpElicitationRequest,
    signal: AbortSignal,
  ): Promise<ElicitationResponse> {
    const active = this.#active;
    if (!active || active.terminal || active.interruptRequested) {
      return { action: "cancel" };
    }
    active.lastProgressAt = Date.now();
    if (request.mode !== "form") return { action: "decline" };
    const nodeKey = request.sessionId ? active.childSessions.get(request.sessionId) : undefined;
    if (request.sessionId && request.sessionId !== this.#providerSessionReference && !nodeKey) {
      return { action: "cancel" };
    }
    const nodeId = nodeKey ? active.nodes.nodeId(nodeKey) : undefined;
    if (nodeKey && !nodeId) return { action: "cancel" };
    this.#ensureRunStarted(active);
    const form =
      this.#options.hooks.extractElicitationForm?.(request) ??
      parseElicitationForm(request.requestedSchema, request.message, {
        allowOther: request.meta?.["cognition.ai/allowOther"] === true,
        foldOther: true,
      });
    if (!form || form.fields.length === 0) return { action: "decline" };
    const settlement = new Deferred<ElicitationResponse | null>();
    const requestId = createId("request");
    const rawTitle = form.title ?? request.message.trim();
    const title = rawTitle ? rawTitle.slice(0, requestTitleMaxLength) : untitledQuestionTitle;
    this.#pending.set(requestId, {
      fields: form.fields,
      kind: "elicitation",
      respond: form.respond,
      root: !nodeKey,
      settlement,
    });
    if (!nodeKey) this.#setPhase(active, "turn");
    this.#publish({
      data: {
        request: {
          ...pendingRequest(
            requestId,
            active,
            this.#context,
            request.toolCallId ?? `elicitation:${requestId}`,
            { fields: [...form.fields], kind: "form", title },
          ),
          ...(nodeId ? { originatingNodeId: nodeId } : {}),
        },
      },
      type: "request.opened",
    });
    const response = await this.#awaitInteraction(requestId, settlement, signal);
    return response ?? { action: "cancel" };
  }

  async #awaitInteraction<T>(
    requestId: RequestId,
    settlement: { readonly promise: Promise<T | null>; resolve(value: T | null): void },
    signal: AbortSignal,
  ): Promise<T | null> {
    const abort = () => settlement.resolve(null);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await settlement.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      this.#pending.delete(requestId);
    }
  }

  #finish(active: ActiveTurn, status: "completed" | "interrupted"): void {
    if (!this.#publisher.claimTerminal(active)) return;
    this.#clearTurnTimers(active);
    this.#flushTurn(active);
    this.#promoteClosingSegments(active);
    if (status === "completed" && this.#context.onBackgroundWork) {
      for (const call of this.#openRootTools(active))
        if (isCommand(call) && !this.#commandTerminals.listed(call.id)) this.#trackCommand(call);
    }
    active.nodes.endAll(status === "completed" ? "completed" : "interrupted");
    this.#cancelPending("run-ended");
    this.#publishUsage(active);
    this.#publish(runEndedEvent(status));
    active.completion.resolve();
  }

  #fail(active: ActiveTurn, error: OpensteerError): void {
    if (!this.#publisher.claimTerminal(active)) return;
    this.#clearTurnTimers(active);
    this.#flushTurn(active);
    active.nodes.endAll("failed");
    this.#cancelPending("run-ended");
    this.#publishUsage(active);
    const failure = acpFailure(error);
    this.#publish(
      runFailedEvent({
        ...failure,
        message: this.#sanitizePublicMessage(failure.message),
        ...(failure.ownerMessage
          ? { ownerMessage: this.#sanitizePublicMessage(failure.ownerMessage) }
          : {}),
      }),
    );
    active.completion.resolve();
  }

  #publishUsage(active: ActiveTurn): void {
    if (active.usage) this.#publish({ data: active.usage, type: "run.usage" });
  }

  #cancelPending(reason: "run-ended" | "source-closed" | "process-lost"): void {
    for (const [requestId, interaction] of this.#pending) {
      interaction.settlement.resolve(null);
      this.#publish({ data: { reason, requestId }, type: "request.cancelled" });
    }
    this.#pending.clear();
  }

  async #waitForStderrFlush(timeoutMs = stderrFlushTimeoutMs): Promise<void> {
    if (this.#stderrEnded || timeoutMs <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.#stderrFlushed.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }

  async #processExited(exit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }): Promise<void> {
    this.#processEnded = true;
    for (const call of this.#background.values()) {
      this.#trackCommand({
        ...call,
        status: this.#closed || this.#expectedProcessExit ? "cancelled" : "failed",
        rawOutput:
          "The agent exited before reporting the command result. Check the command before retrying.",
      });
    }
    if (this.#expectedProcessExit || this.#closed || this.#opening) {
      this.#wakeStderrWaiters();
      this.#protocolLogger.logMeta("process.exited", {
        code: exit.code,
        expected: this.#expectedProcessExit,
        signal: exit.signal,
      });
      return;
    }
    await this.#waitForStderrFlush();
    this.#wakeStderrWaiters();
    this.#protocolLogger.logMeta("process.exited", {
      code: exit.code,
      expected: this.#expectedProcessExit,
      signal: exit.signal,
    });
    if (this.#expectedProcessExit || this.#closed || this.#opening) return;
    const tail = this.#stderrTail().trim();
    const detail = tail ? `: ${tail}` : "";
    const error = this.#sanitizeError(
      new OpensteerError({
        code: "harness_error",
        message: `${this.#options.engineLabel} ACP process exited (${exit.code ?? exit.signal ?? "unknown"})${detail}`,
      }),
    );
    this.#publisher.latchUnusable(error);
    const active = this.#active;
    if (active && !active.terminal) {
      const heldDecision = this.#heldAssistantDecision(active);
      if (heldDecision.status === "failed" && heldDecision.discardAssistant) {
        active.heldAssistant.length = 0;
      } else {
        this.#flushHeldAssistant(active);
      }
      this.#fail(active, heldDecision.status === "failed" ? heldDecision.error : error);
    }
    this.#cancelPending("process-lost");
    this.#publisher.closeStream(error);
  }

  #openRootTools(active: ActiveTurn): readonly AcpToolCall[] {
    const tools: AcpToolCall[] = [];
    for (const [key, call] of active.tools) {
      if (key.startsWith("[null,")) tools.push(call);
    }
    return tools;
  }

  #hasRootPendingInteraction(): boolean {
    for (const interaction of this.#pending.values()) {
      if (interaction.root) return true;
    }
    return false;
  }

  #enterBackgroundIfIdle(active: ActiveTurn): void {
    const rootTools = this.#openRootTools(active);
    if (
      !active.started ||
      (rootTools.length === 0 && active.nodes.liveKeys().length === 0) ||
      this.#hasRootPendingInteraction() ||
      active.pendingSteers > 0 ||
      active.interruptRequested ||
      active.runSignal.aborted
    ) {
      return;
    }
    const toolHolds = this.#options.hooks.toolHoldsCompletion;
    const holdsCompletion =
      this.#awaitingChildren(active) || rootTools.some((call) => toolHolds?.(call) ?? true);
    this.#setPhase(active, "background", holdsCompletion);
  }

  #setPhase(active: ActiveTurn, phase: "turn" | "background", holdsCompletion?: boolean): void {
    if (active.terminal || !active.started) return;
    if (phase === "turn") {
      if (active.phase === "turn") return;
      active.phase = "turn";
      active.backgroundHoldsCompletion = null;
      this.#publish({ data: { phase: "turn" }, type: "run.phase" });
      return;
    }
    const nextHolds = holdsCompletion ?? active.backgroundHoldsCompletion ?? true;
    if (active.phase === "background" && active.backgroundHoldsCompletion === nextHolds) return;
    this.#resetReplies(active);
    active.phase = "background";
    active.backgroundHoldsCompletion = nextHolds;
    this.#publish({
      data:
        holdsCompletion !== undefined
          ? { holdsCompletion, phase: "background" }
          : { phase: "background" },
      type: "run.phase",
    });
  }

  #ensureRunStarted(active: ActiveTurn): void {
    if (!active.promptWritten || active.started || active.terminal) return;
    active.started = true;
    this.#publish(runStartedEvent());
  }

  #appendStderr(chunk: Buffer | string): void {
    const decoded = typeof chunk === "string" ? chunk : this.#stderrDecoder.write(chunk);
    if (!decoded) return;
    this.#appendDecodedStderr(decoded);
  }

  #flushStderrDecoder(): void {
    const trailing = this.#stderrDecoder.end();
    if (trailing) this.#appendDecodedStderr(trailing);
    if (this.#stderrLineBuffer.trim().length > 0) {
      this.#protocolLogger.logStderr(this.#stderrLineBuffer);
      this.#stderrLineBuffer = "";
    }
  }

  #appendDecodedStderr(decoded: string): void {
    // Mirror complete stderr lines into the rotating protocol logger.
    this.#stderrLineBuffer += decoded;
    let newline = this.#stderrLineBuffer.indexOf("\n");
    while (newline !== -1) {
      this.#protocolLogger.logStderr(this.#stderrLineBuffer.slice(0, newline));
      this.#stderrLineBuffer = this.#stderrLineBuffer.slice(newline + 1);
      newline = this.#stderrLineBuffer.indexOf("\n");
    }
    if (this.#stderrLineBuffer.length > 4_096) {
      this.#protocolLogger.logStderr(this.#stderrLineBuffer.slice(0, 4_096));
      this.#stderrLineBuffer = this.#stderrLineBuffer.slice(4_096);
    }
    // Store raw incrementally-decoded UTF-8 text so prompt boundaries stay
    // exact and redaction always runs over complete text before any slice is
    // exposed. When evicting the ring buffer past 16 KiB, advance past any
    // secret crossing the eviction boundary so no partial tail can remain.
    this.#stderr += decoded;
    this.#wakeStderrWaiters();
    if (this.#stderr.length <= 16_000) return;
    const removed = this.#sanitizer.advancePastCutSecret(
      this.#stderr,
      this.#stderr.length - 16_000,
    );
    this.#stderr = this.#stderr.slice(removed);
    this.#stderrDropped += removed;
  }

  #wakeStderrWaiters(): void {
    for (const wake of this.#stderrWaiters) wake();
  }

  #stderrTail(): string {
    return this.#sanitizer.redactText(this.#stderr);
  }

  #stderrPosition(): number {
    return this.#stderrDropped + this.#stderr.length;
  }

  #stderrSince(position: number): string {
    return this.#sanitizer.redactWithBoundary(
      this.#stderr,
      Math.max(0, position - this.#stderrDropped),
    ).after;
  }

  #stderrBefore(position: number): string {
    return this.#sanitizer.redactWithBoundary(
      this.#stderr,
      Math.max(0, position - this.#stderrDropped),
    ).before;
  }

  #redactSecrets(value: string): string {
    return this.#sanitizer.redactText(value);
  }

  #sanitizePublicMessage(value: string): string {
    return this.#sanitizer.sanitizePublicMessage(value);
  }

  #sanitizeError(error: OpensteerError): OpensteerError {
    return this.#sanitizer.sanitizeError(error);
  }

  #classifyError(error: unknown, context: AcpErrorContext): OpensteerError {
    if (error instanceof OpensteerError && error.code === harnessSessionBrokenFailureCode) {
      return this.#sanitizer.sanitizeError(error);
    }
    return this.#sanitizer.sanitizeError(this.#options.hooks.classifyError(error, context));
  }

  #publish(event: HarnessEvent): void {
    if (this.#publisher.streamClosed) return;
    try {
      this.#publisher.publish(event);
    } catch (error) {
      const failure = toHarnessError(error, "ACP event buffer failed");
      this.#publisher.latchUnusable(failure);
      void this.#process.terminate();
      throw failure;
    }
  }

  async #stop(notifyOwner: boolean): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    const active = this.#active;
    if (active && !active.terminal) {
      active.interruptRequested = true;
      await this.#client
        .cancel(this.providerSessionReference, this.#options.policy.cancel?.metadata)
        .catch(() => undefined);
      const heldDecision = await this.#settleHeldAssistant(active);
      if (heldDecision.status === "failed") {
        if (heldDecision.discardAssistant) active.heldAssistant.length = 0;
        else this.#flushHeldAssistant(active);
        this.#fail(active, heldDecision.error);
      } else {
        this.#flushHeldAssistant(active);
        this.#finish(active, "interrupted");
      }
    }
    this.#cancelPending("source-closed");
    this.#lifetime.abort(new Error("ACP session stopped"));
    if (this.#providerSessionReference) {
      await closeAcpSessionBestEffort(this.#client, this.#providerSessionReference);
    }
    this.#client.close();
    await Promise.allSettled([this.#mcpBridge.dispose(), this.#terminals?.dispose()]);
    await this.#process.terminate().catch(() => undefined);
    await this.#process.exited.catch(() => undefined);
    await this.#waitForStderrFlush();
    await this.#protocolLogger.close().catch(() => undefined);

    this.#publisher.closeStream();
    if (notifyOwner && this.#providerSessionReference) this.#onClose(this);
  }

  #assertUsable(): void {
    if (this.#closed) {
      throw new OpensteerError({ code: "harness_error", message: "ACP session is closed" });
    }
    if (this.#publisher.unusable) throw this.#publisher.unusable;
    if (this.#processEnded) {
      throw new OpensteerError({ code: "harness_error", message: "ACP process has ended" });
    }
  }
}

function acpFailure(error: OpensteerError): {
  readonly code: string;
  readonly message: string;
  readonly ownerMessage?: string;
  readonly retryable: boolean;
} {
  const nativeCode = error.details?.acpFailureCode;
  const ownerMessage =
    "ownerMessage" in error && typeof error.ownerMessage === "string"
      ? error.ownerMessage
      : undefined;
  return {
    code: typeof nativeCode === "string" ? nativeCode : error.code,
    message: error.message,
    ...(ownerMessage ? { ownerMessage } : {}),
    retryable: error.retryable,
  };
}

const defaultCancelTimeoutMs = 10_000;
const defaultInactivityTimeoutMs = 15 * 60_000;
const maxInactivityCheckIntervalMs = 60_000;
const sleepJumpThresholdMs = 10_000;
const inactivityOutcomeCheckTimeoutMs = 5_000;
const defaultSessionLoadReplayIdleGapMs = 2_000;
const stderrFlushTimeoutMs = 250;
const maxPublicDiagnosticLength = 2_000;
const suppressedDiagnosticMessage =
  "This Run failed; details were withheld because the error contained a credential.";

interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

const diagnosticRegexPatterns: readonly {
  readonly pattern: RegExp;
  readonly replacement: (match: RegExpExecArray) => string;
}[] = [
  {
    pattern: urlCredentialRedaction.pattern,
    replacement: (match) => `${match[1] ?? ""}[REDACTED]@`,
  },
  {
    pattern: /Bearer\s+\S+/giu,
    replacement: () => "Bearer [REDACTED]",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/gu,
    replacement: () => "[REDACTED]",
  },
  {
    pattern: /\b(api[ _-]?key|authorization|credential|password|secret|token)\s*[:=]\s*[^,\s]+/giu,
    replacement: (match) => `${match[1] ?? "credential"}=[REDACTED]`,
  },
];

function applyReplacementTrackingSplit(
  text: string,
  split: number,
  spans: readonly RedactionSpan[],
): { readonly text: string; readonly split: number } {
  if (spans.length === 0) return { text, split };
  let result = "";
  let cursor = 0;
  let nextSplit = split;
  for (const span of spans) {
    if (span.start < cursor) continue;
    result += text.slice(cursor, span.start) + span.replacement;
    if (span.end <= split) {
      nextSplit += span.replacement.length - (span.end - span.start);
    } else if (span.start < split && span.end > split) {
      // Snap a secret straddling the prompt boundary cleanly to the start of
      // its replacement so neither side ever exposes a prefix or suffix.
      nextSplit = result.length - span.replacement.length;
    }
    cursor = span.end;
  }
  result += text.slice(cursor);
  return { text: result, split: Math.max(0, Math.min(result.length, nextSplit)) };
}

function findLiteralSpans(text: string, literal: string): readonly RedactionSpan[] {
  if (!literal) return [];
  const spans: RedactionSpan[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(literal, from);
    if (start < 0) break;
    const end = start + literal.length;
    spans.push({ start, end, replacement: "[REDACTED]" });
    from = end;
  }
  return spans;
}

function findRegexSpans(
  text: string,
  pattern: RegExp,
  replacement: (match: RegExpExecArray) => string,
): readonly RedactionSpan[] {
  const regex = new RegExp(pattern.source, pattern.flags);
  const spans: RedactionSpan[] = [];
  for (;;) {
    const match = regex.exec(text);
    if (!match || match[0].length === 0) break;
    spans.push({
      start: match.index,
      end: match.index + match[0].length,
      replacement: replacement(match),
    });
  }
  return spans;
}

class AcpDiagnosticSanitizer {
  readonly #networkSecrets = new Set<string>();
  readonly #diagnosticSecrets = new Set<string>();
  readonly #shortSecrets = new Set<string>();

  constructor(environment: Readonly<Record<string, string | undefined>>, agentToolsToken: string) {
    if (agentToolsToken.length >= 4) {
      this.#diagnosticSecrets.add(agentToolsToken);
    } else if (agentToolsToken.length > 0) {
      this.#shortSecrets.add(agentToolsToken);
    }
    this.addEnvironment(environment);
  }

  addEnvironment(environment: Readonly<Record<string, string | undefined>> | undefined): void {
    if (!environment) return;
    for (const secret of networkCredentialSecrets(environment)) {
      this.#networkSecrets.add(secret);
    }
    for (const secret of engineDiagnosticSecrets(environment, 4)) {
      this.#diagnosticSecrets.add(secret);
    }
    for (const secret of shortNamedSecrets(environment, 4)) {
      this.#shortSecrets.add(secret);
    }
  }

  #orderedLiterals(): readonly string[] {
    const networkList = [...this.#networkSecrets].sort((left, right) => right.length - left.length);
    const diagnosticList = [...this.#diagnosticSecrets]
      .filter((secret) => !this.#networkSecrets.has(secret))
      .sort((left, right) => right.length - left.length);
    return [...networkList, ...diagnosticList];
  }

  secrets(): readonly string[] {
    return this.#orderedLiterals();
  }

  advancePastCutSecret(raw: string, cutIndex: number): number {
    let adjusted = cutIndex;
    let advanced = true;
    while (advanced && adjusted < raw.length) {
      advanced = false;
      for (const secret of this.#orderedLiterals()) {
        for (const span of findLiteralSpans(raw, secret)) {
          if (span.start < adjusted && span.end > adjusted) {
            adjusted = span.end;
            advanced = true;
          }
        }
      }
      for (const { pattern, replacement } of diagnosticRegexPatterns) {
        for (const span of findRegexSpans(raw, pattern, replacement)) {
          if (span.start < adjusted && span.end > adjusted) {
            adjusted = span.end;
            advanced = true;
          }
        }
      }
    }
    return adjusted;
  }

  redactWithBoundary(
    value: string,
    splitIndex: number,
  ): { readonly before: string; readonly after: string; readonly full: string } {
    let state = {
      text: value,
      split: Math.max(0, Math.min(value.length, splitIndex)),
    };
    for (const secret of this.#orderedLiterals()) {
      state = applyReplacementTrackingSplit(
        state.text,
        state.split,
        findLiteralSpans(state.text, secret),
      );
    }
    for (const { pattern, replacement } of diagnosticRegexPatterns) {
      state = applyReplacementTrackingSplit(
        state.text,
        state.split,
        findRegexSpans(state.text, pattern, replacement),
      );
    }
    return {
      before: state.text.slice(0, state.split),
      after: state.text.slice(state.split),
      full: state.text,
    };
  }

  redactText(value: string): string {
    return this.redactWithBoundary(value, 0).full;
  }

  sanitizePublicMessage(value: string): string {
    const redacted = this.redactText(value);
    for (const secret of this.#shortSecrets) {
      if (redacted.includes(secret)) return suppressedDiagnosticMessage;
    }
    const cleaned = stripControlCharacters(redacted).trim();
    return cleaned.length > maxPublicDiagnosticLength
      ? `${cleaned.slice(0, maxPublicDiagnosticLength - 1)}…`
      : cleaned;
  }

  sanitizeError(error: OpensteerError): OpensteerError {
    const message = this.sanitizePublicMessage(error.message);
    if (message === error.message) return error;
    return new OpensteerError({
      cause: error.cause,
      code: error.code,
      ...(error.details === undefined ? {} : { details: error.details }),
      message,
      ...(error.next === undefined ? {} : { next: error.next }),
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      retryable: error.retryable,
    });
  }
}

function stripControlCharacters(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const isDisallowedControl =
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127;
    result += isDisallowedControl ? " " : value[index]!;
  }
  return result;
}

function isExplicitAcpSteerRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { readonly code?: unknown }).code;
  if (typeof code !== "number" || !Number.isInteger(code)) return false;
  // Only standard JSON-RPC protocol non-admission codes (-32700, -32600,
  // -32601, -32602) prove the request could not run. ACP v1 -32002 ("Resource
  // not found"), implementation-defined server errors (e.g. -32042, -32000),
  // -32800 (requestCancelled), -32603 (internalError), and plain transport
  // errors do not prove non-admission and stay unknown.
  return code === -32700 || code === -32600 || code === -32601 || code === -32602;
}

export function normalizeAcpUpdate(update: unknown): readonly AcpNormalizedUpdate[] {
  if (!isRecord(update) || typeof update.sessionUpdate !== "string") return [];
  const content = isRecord(update.content) ? update.content : undefined;
  switch (update.sessionUpdate) {
    case "compaction_update":
      return update.status === "completed"
        ? [
            {
              kind: "compaction",
              ...(typeof update.compactionId === "string"
                ? { compactionId: update.compactionId }
                : {}),
            },
          ]
        : [];
    case "agent_message_chunk":
      return content?.type === "text" && typeof content.text === "string"
        ? [{ kind: "assistant", text: content.text }]
        : [];
    case "agent_thought_chunk":
      return content?.type === "text" && typeof content.text === "string"
        ? [{ kind: "thought", text: content.text }]
        : [];
    case "tool_call":
    case "tool_call_update": {
      const toolCall = parseAcpToolCall(update);
      return toolCall ? [{ kind: "tool", toolCall }] : [];
    }
    case "usage_update": {
      const usage = isRecord(update.usage) ? update.usage : update;
      const inputTokens = numberValue(usage.inputTokens);
      const outputTokens = numberValue(usage.outputTokens);
      if (inputTokens === undefined || outputTokens === undefined) return [];
      return [
        {
          kind: "usage",
          inputTokens,
          outputTokens,
          ...(numberValue(usage.cachedReadTokens) === undefined
            ? {}
            : { cachedInputTokens: numberValue(usage.cachedReadTokens)! }),
          ...(numberValue(usage.cachedWriteTokens) === undefined
            ? {}
            : { cacheWriteTokens: numberValue(usage.cachedWriteTokens)! }),
          ...(numberValue(usage.thoughtTokens) === undefined
            ? {}
            : { reasoningTokens: numberValue(usage.thoughtTokens)! }),
        },
      ];
    }
    case "plan":
      return [
        {
          kind: "plan",
          ...(Array.isArray(update.entries)
            ? {
                steps: update.entries.filter(isRecord).flatMap((entry) =>
                  typeof entry.content === "string"
                    ? [
                        {
                          step: entry.content,
                          status: typeof entry.status === "string" ? entry.status : "pending",
                        },
                      ]
                    : [],
                ),
              }
            : {}),
        },
      ];
    default:
      return [];
  }
}

function isTurnActivityUpdate(update: AcpNormalizedUpdate): boolean {
  return (
    update.kind === "assistant" ||
    update.kind === "thought" ||
    update.kind === "tool" ||
    update.kind === "subagent" ||
    update.kind === "plan"
  );
}

function filterEmptyPromptTextBlocks(blocks: readonly AcpPromptBlock[]): readonly AcpPromptBlock[] {
  return blocks.filter((block) => block.type !== "text" || block.text.length > 0);
}

function isAuthRequiredRpcError(error: unknown): boolean {
  return isRecord(error) && error.code === -32000;
}

function selectHeadlessAuthMethod(inspection: AcpInspectionSnapshot): string | undefined {
  return inspection.authMethods.find((method) => !method.terminal && !method.environment)?.id;
}

function isStartupMetadataUpdate(
  update: unknown,
): update is Readonly<Record<string, unknown>> & { readonly sessionUpdate: string } {
  if (!isRecord(update) || typeof update.sessionUpdate !== "string") return false;
  return (
    update.sessionUpdate === "config_option_update" ||
    update.sessionUpdate === "current_mode_update" ||
    update.sessionUpdate === "available_commands_update"
  );
}

function mergeReplayMetadata(
  snapshot: AcpSessionSnapshot,
  replay: ReplayState,
): AcpSessionSnapshot {
  const configOptions =
    snapshot.configOptions.length > 0
      ? snapshot.configOptions
      : (replay.candidateConfigOptions ?? []);
  const modes =
    replay.candidateModeId !== undefined
      ? snapshot.modes
        ? { ...snapshot.modes, currentModeId: replay.candidateModeId }
        : { availableModes: [], currentModeId: replay.candidateModeId }
      : snapshot.modes;
  const metadata =
    replay.candidateAvailableCommands !== undefined && !("availableCommands" in snapshot.metadata)
      ? { ...snapshot.metadata, availableCommands: replay.candidateAvailableCommands }
      : snapshot.metadata;
  return {
    ...snapshot,
    configOptions,
    metadata,
    ...(modes ? { modes } : {}),
  };
}

function pendingRequest(
  id: RequestId,
  active: ActiveTurn,
  context: HarnessSessionContext,
  callId: string,
  presentation: PendingRequest["presentation"],
): PendingRequest {
  return {
    callId,
    cancellationReason: null,
    createdAt: new Date().toISOString(),
    id,
    kind: presentation.kind === "form" ? "harness.input" : "harness.approval",
    mode: "live",
    originatingOccurrenceId: null,
    originatingRunId: active.runId,
    originatingThreadId: context.threadId,
    payload: { kind: presentation.kind === "form" ? "harness.input" : "harness.approval" },
    presentation,
    requestedBy: active.requestedBy,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  };
}

function requestChoice(choice: AcpPermissionChoice) {
  return {
    ...(choice.description ? { description: choice.description.slice(0, 2_000) } : {}),
    hint: choice.hint,
    id: choice.optionId,
    label: choice.label.slice(0, 160),
  };
}

function permissionDetail(call: AcpToolCall): string | undefined {
  const value = call.rawInput ?? call.content;
  if (value === undefined) return undefined;
  return toolOutput(value).slice(0, 20_000);
}

function toolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? "");
  } catch {
    return String(value);
  }
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function assertSameEnvironment(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>,
): void {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new OpensteerError({
      code: "conflict",
      message: "ACP Run environment changed after the native session opened",
    });
  }
}

function selectAutoPermissionOption(
  options: readonly AcpPermissionOption[],
  disposition: "allow" | "deny",
): AcpPermissionOption | undefined {
  const target = disposition === "allow" ? "allow_once" : "reject_once";
  return options.find((option) => option.kind.toLowerCase() === target);
}

function invalidRequestResponse(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Response does not match the pending ACP Request",
  });
}

/**
 * When a live, initialized & authenticated ACP agent explicitly rejects
 * `session/load` or `session/resume` with a JSON-RPC error (excluding auth
 * required `-32000`, timeouts, in-use/busy, and quota errors), classify it as
 * `harness_session_broken` so the Host can transparently recover into a fresh
 * session with portable Thread context.
 */
const nonBrokenAcpResumeRpcErrorPattern =
  /\b(?:timed?\s*out|timeout|in\s+use|already\s+(?:running|loaded|active)|busy|locked|unauth(?:orized|enticated)|auth(?:entication|orization)?|login|credential|api[\s_-]?key|rate[\s_-]?limit|quota|usage[\s_-]?limit|resource.?exhausted|billing)\b/iu;

function isBrokenAcpResumeRpcError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  if (!isRecord(error) || typeof error.code !== "number") return false;
  if (error.code === -32000) return false;
  const message = typeof error.message === "string" ? error.message : "";
  return !nonBrokenAcpResumeRpcErrorPattern.test(message);
}

function unfinishedPrompt(reason: unknown): string | undefined {
  switch (reason) {
    case "refusal":
      return "The agent refused this request. Rephrase the request and send it again.";
    case "max_tokens":
      return "The agent reached its output token limit. Ask it to continue from the last reply.";
    case "max_turn_requests":
      return "The agent reached its request limit for this turn. Send another message to continue.";
    case "error":
      return "The agent ended the turn with an error without giving a reason. Check its connection and retry.";
    default:
      return undefined;
  }
}
