import {
  type HarnessWorkerContext,
  type HarnessWorkerLaunch,
  type WorkerEngine,
  EngineInstallationResolver,
  engineFileIdentity,
  workerEligibility,
} from "@opensteer/harness";
import { toolOutputWithImages } from "@opensteer/harness";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { CodexAdditionalContext, legacyCodexContextKeys } from "./additional-context.js";
import { requestToolNames } from "@opensteer/agent-tools";
import { tmpdir } from "node:os";
import { backgroundLightModels, harnessMinimumVersion, voiceCallSeed } from "@opensteer/core";
import {
  forwardLoopbackOAuthCallback,
  parseLoopbackOAuthAuthorizationUrl,
  resolveLightModel,
  validateLoopbackOAuthCallbackUrl,
} from "@opensteer/harness";
import { startRealtime } from "./voice.js";
import {
  CodexHostSignIn,
  codexTokenUsable,
  readCodexHostTokens,
  renewCodexHostSignIn,
  type CodexRenewal,
} from "./worker-sign-in.js";
import { examineCodexHostTokens, noLongerTakesTokens } from "./worker-check.js";
import { codexWorkerConfigToml } from "./worker-config.js";
import {
  readPrivateFileText,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import {
  engineDiagnosticSecrets,
  networkCredentialSecrets,
  redactNetworkCredentials,
} from "@opensteer/shared/safeMessage";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { isRecord } from "@opensteer/shared/isRecord";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { constants, type Dirent } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hostCommandPlatform, resolveCommand } from "@opensteer/shared/command";
import {
  utf8Tail,
  attachmentMaxBytes,
  attachmentImageMaxPixels,
  attachmentNativeImageMediaTypes,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
  type ExecutionNodeId,
  RequestFormAnswersSchema,
  canonicalModelReference,
  createId,
  harnessSessionBrokenFailureCode,
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  harnessUsageLimitFailureCode,
  heldToolCallTimeoutMs,
  normalizeToolOutput,
  createToolOutput,
  imageGenerationToolName,
  parseUsageLimitResetAt,
  type HarnessInstanceId,
  type ModelSelection,
  type PendingRequest,
  type RequestFormAnswers,
  type RequestFormField,
  type RequestId,
  type RequestOption,
  type RequestResponse,
  type RunUsage,
  type ThreadAccessMode,
  type ToolIdentity,
  type UserId,
} from "@opensteer/core";
import { maxHarnessModelsPerCatalog, VoiceSdpSchema } from "@opensteer/protocol";
import {
  Deferred,
  createProviderProtocolLogger,
  generatedImage,
  type ProviderProtocolLogger,
  withBackgroundTextDirectory,
  backgroundTextResult,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  HarnessSteerDeliveryUnknownError,
  HarnessStopUnprovenError,
  HarnessSessionRegistry,
  type CompletedSubagent,
  SubagentNodes,
  TurnPublisher,
  assertFreshProviderSessionContext,
  markOpenStopProven,
  initialContinuationContextPrompt,
  boundedDenialNote,
  compatibleModelDescriptors,
  compatibleModelHint,
  compatibleEndpointHost,
  harnessSentLine,
  harnessThreadContextPrompt,
  harnessTurnPreamble,
  slashInput,
  nativeImageBase64Budget,
  nativeImageNeedsPreparation,
  prepareNativeImage,
  resolvedInputParts,
  resolvedInputSequence,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  clampConnectionLabel,
  renderHarnessSkillCatalog,
  durableHistoryWindowNotice,
  opensteerToolIdentity,
  ProviderRetryTracker,
  formatRetryBudgetMessage,
  providerSecretFile,
  type ProviderRetryRecord,
  reasoningEffortLabel,
  runHarnessCliLogout,
  secretInputAuthentication,
  spawnSupervised,
  titleCase,
  toHarnessError,
  engineCommands,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessEvent,
  type HarnessLog,
  type HarnessSharedEngineLaunch,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessInput,
  type HarnessLogoutSelection,
  type HarnessMcpServers,
  type HarnessModelDescriptor,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessModelCommandContext,
  type HarnessProcessLaunchWrapper,
  type HarnessProviderState,
  type HarnessProviderStoreScope,
  type HarnessObservedConnection,
  type HarnessObservedUsage,
  type HarnessObservedUsageWindow,
  type HarnessSourceDescriptor,
  type HarnessSteerInput,
  type HarnessRunInput,
  type ResolvedAttachment,
  type SupervisedProcess,
  linkDirectory,
  linkNames,
} from "@opensteer/harness";
import { z } from "zod";
import { CodexHarnessConfigSchema, type CodexHarnessConfig } from "./config.js";
import {
  codexThreadRuntimeDefaults,
  codexTitleFeatureArgs,
  codexTitleFeatureOverrides,
  type CodexFeatureOverrides,
} from "./features.js";
import {
  CodexAppServer,
  initializeCodexClient,
  type CodexRateLimitsSnapshot,
  type CodexThreadOwner,
} from "./app-server.js";
import {
  codexCanLeaveOutMcpServer,
  CodexMcpSignIns,
  listCodexMcpServers,
  signInToCodexMcpServer,
} from "./mcp-servers.js";
import { CodexStdioClient, codexTransportDefaults, type CodexTransport } from "./process.js";
import {
  optionalString,
  protocolError,
  requestKey,
  requireObject,
  requireString,
  type CodexMethodMessage,
  type JsonObject,
  type JsonRpcId,
} from "./protocol.js";
import {
  CodexTokenLedger,
  addTokenCounts,
  codexRunUsage,
  parseCodexTokenUsageUpdate,
  type CodexTokenCounts,
  type CodexTokenUsageUpdate,
} from "./usage.js";

type SessionMode =
  { readonly type: "start" } | { readonly reference: string; readonly type: "resume" };

/**
 * The output budget Codex gives `computer_use`, in its own approximate tokens
 * (UTF-8 bytes / 4), before its 20% allowance.
 *
 * A computer-use observation is one text block of up to about 33,000 bytes
 * (a 32,000-byte tree plus its header and notes) and one image, which Codex
 * does not count. Codex cuts each model's tool output to that model's policy:
 * 10,000 tokens for most, but 10,000 *bytes* for gpt-5.2 and for any slug its
 * catalog does not know, which would cut the middle out of the tree. A per-tool limit
 * replaces the policy with tokens. 10,000 is the budget the token-policy
 * models already have, so it raises only the byte-policy ones and lowers
 * nothing.
 */
const codexComputerUseOutputTokenLimit = 10_000;

const codexAuthenticationTimeoutMs = 10 * 60_000;

/** The longest a stopped conversation has to close before its process is ended instead. */
const codexThreadCloseMaxMs = 10_000;

// Codex answers turn/steer with this JSON-RPC code for every precondition it
// owns: no active turn, an expectedTurnId mismatch, and a review or compact
// turn that cannot accept injected input.
const codexInvalidRequestCode = -32_600;

/** Notifications a Run cannot go on without reading; any other unreadable one is dropped. */
const codexRunEndingNotifications: ReadonlySet<string> = new Set([
  "thread/tokenUsage/updated",
  "turn/completed",
  "turn/started",
]);

/** Frames of a child held while nothing has yet said which agent started it. */
const childFramesHeldMax = 64;

interface CodexChildContext {
  selection?: Promise<void>;
  finishing?: boolean;
  stopRequested?: boolean;
  stopDeferred?: PromiseWithResolvers<void>;
  parentKey?: string | null;
  model: string | null;
  effort: string | null;
  title: string | null;
  originCallId?: string;
  readonly pending: (
    { method: string; params: JsonObject } | { method: "parentEnd"; report: () => void }
  )[];
  readonly seen: Set<string>;
  readonly completedTurns: Map<string, CompletedSubagent | undefined>;
  /** The most recently closed invocation, also before its native id is known. */
  lastEnd?: CompletedSubagent;
  /** Parent observed completion before we received a native turn id. */
  unboundEnd?: boolean;
}

function hasChildWork(active: ActiveTurn): boolean {
  return (
    active.childTurns.size > 0 ||
    Array.from(active.children.values()).some((child) => child.finishing)
  );
}

interface RunningCommand {
  readonly itemId: string;
  readonly threadId: string;
  readonly label: string;
  output: string;
  readonly processId?: string | undefined;
  readonly nodeId?: ExecutionNodeId | undefined;
}

interface ActiveTurn {
  readonly manualCompact: boolean;
  compacting?: boolean;
  capacityRetries: number;
  lateRetries: number;
  promptRecorded: boolean;
  modelOutput: boolean;
  retryPending?: boolean;
  childResults: string[];
  stopReason?: string;
  /**
   * The root gave what Codex marks as its final answer in this turn. When the
   * turn goes on anyway, a message steered in has opened a turn of its own.
   */
  answered: boolean;
  readonly imageGenerations: Map<string, ExecutionNodeId | undefined>;
  readonly finishedImageGenerations: Set<string>;
  /** Child agent threads this turn started, by thread id, with their current turn. */
  readonly childTurns: Map<string, string>;
  /**
   * Where the Run's own agent is: in a turn, starting one for a message
   * steered in between turns, or between turns while only its children run.
   * The Run ends only from `idle`, once no child runs.
   */
  root: "executing" | "idle" | "starting";
  /**
   * Settles once a turn the root is starting has started — announced or
   * answered, whichever comes first — or failed to, or the Run has ended.
   */
  rootStart: Deferred<void> | undefined;
  readonly completion: Deferred<void>;
  readonly idReady: Deferred<void>;
  /** This turn's subagents, keyed by child thread id. */
  readonly nodes: SubagentNodes;
  readonly children: Map<string, CodexChildContext>;
  readonly toolLifetime: AbortController;
  interruptPromise?: Promise<void>;
  interruptRequested: boolean;
  /** True once `#performInterrupt` has finished dispatching interrupts to every known child turn. */
  childInterruptsDispatched?: boolean;
  /** True while the initial `turn/start` request is awaiting its reply. */
  turnStartInFlight: boolean;
  providerTurnId?: string;
  /** Codex is running the root's turn: it started and has not completed. */
  providerTurnOpen: boolean;
  readonly requestedBy: UserId;
  readonly retry: ProviderRetryTracker;
  latestError?: { readonly message: string; readonly codexErrorInfo?: unknown };
  stalledCleanup?: Promise<void>;
  /** True while settling briefly awaits in-flight unclaimed subagent discovery. */
  awaitingDiscovery?: boolean;
  /** True once the bounded end-of-turn unclaimed discovery flush has run. */
  discoveryFlushed?: boolean;
  /** True while settling reconciles exited `backgroundTerminals/list` commands. */
  reconcilingTerminals?: boolean;
  /** True once end-of-turn `backgroundTerminals/list` reconciliation has run. */
  terminalsReconciled?: boolean;
  /** True while a failed turn queries `account/rateLimits/read` before publishing. */
  resolvingFailure?: boolean;
  /** Running `commandExecution` items that have started and not yet completed. */
  readonly runningCommands: Map<string, RunningCommand>;
  readonly runId: HarnessRunInput["runId"];
  started: boolean;
  terminal: boolean;
  /** What this Run consumed: its own turns' and its subagents'; unset until Codex stated any. */
  tokens: CodexTokenCounts | undefined;
  /** Each running subagent invocation's own share of `tokens`, by child thread id. */
  readonly nodeTokens: Map<string, CodexTokenCounts>;
  /** Every turn this Run ran, by thread id: the root's and each subagent's. */
  readonly turns: Map<string, Set<string>>;
}

interface PendingApproval {
  readonly id: JsonRpcId;
  readonly kind: "command" | "file" | "permissions" | "mcp-elicitation";
  readonly providerKey: string;
  readonly responses: ReadonlyMap<string, unknown>;
  readonly type: "approval";
}

interface PendingInput {
  readonly id: JsonRpcId;
  readonly providerKey: string;
  readonly questionIds: readonly string[];
  readonly type: "input";
}

interface PendingElicitationFormField {
  readonly id: string;
  readonly kind: "boolean" | "integer" | "multi-enum" | "number" | "string";
  readonly required: boolean;
}

interface PendingElicitationForm {
  readonly id: JsonRpcId;
  readonly fields: readonly PendingElicitationFormField[];
  readonly providerKey: string;
  readonly type: "elicitation-form";
}

type PendingServerRequest = PendingApproval | PendingInput | PendingElicitationForm;

export interface CodexHarnessDependencies {
  readonly transport?: Partial<CodexTransport>;
  /** How a foreign endpoint's model list is fetched; injected by tests. */
  readonly fetchModels?: typeof fetch;
  readonly launch: CodexLaunch;
  /** Wall-clock retry budget override; injected by tests. */
  readonly retryBudgetMs?: number;
  readonly spawnAuthenticationProcess?: typeof spawnSupervised;
  /** Upper bound on waiting for a conversation to close on Stop; tests may shorten it. */
  readonly threadCloseMaxMs?: number;
}

export interface CodexLaunch {
  /** Runner-owned cache shared with installation and update checks. */
  readonly versions?: EngineInstallationResolver | undefined;
  readonly executable: string;
  readonly arguments: readonly string[];
}

/** Every Codex adapter runs with the same provider capabilities. */
const codexHarnessCapabilities: HarnessCapabilities = Object.freeze({
  voiceCalls: true,
  warmSelection: { options: ["effort"] },
  approvals: true,
  attachments: true,
  messageAttachments: {
    nativeImages: {
      maxBytes: attachmentMaxBytes,
      maxPixels: attachmentImageMaxPixels,
      mediaTypes: attachmentNativeImageMediaTypes,
      steering: true,
    },
  },
  interruption: true,
  subagentStop: true,
  longRequestHold: true,
  // Codex renders an MCP image content block to the model.
  mcpImageContent: true,
  // Codex loads the working folder's AGENTS.md as its own project doc.
  readsWorkingFolderInstructions: true,
  resume: true,
  steering: true,
  toolCalls: true,
  userInput: true,
  // One app-server serves a session's Runs; its tokens are the Runner proxy's,
  // which the Runner points at each Run, and each Run's leftovers are cleaned.
  warmReuse: true,
  sharedEngineProcess: true,
});

/** OpenAI itself: a ChatGPT plan or an OpenAI API key, through Codex's own sign-in. */
const codexOpenAiSourceId = "openai";
/** Any endpoint that speaks OpenAI's Responses API — OpenRouter, a proxy, a local runtime. */
const codexCompatibleSourceId = "openai-compatible";

/** The Request schema's own bound on a denial note, measured the same way. */
const codexDenialNoteMaxBytes = 20_000;

const codexSources: readonly HarnessSourceDescriptor[] = [
  {
    detail: "A ChatGPT plan or an OpenAI API key.",
    fields: [],
    kind: "first-party",
    label: "OpenAI",
    quota: "windows",
    sourceId: codexOpenAiSourceId,
    stateKinds: ["ambient", "isolated"],
  },
  {
    detail: "OpenRouter, a proxy, or a local runtime that speaks OpenAI's Responses API.",
    fields: [
      {
        detail: "Must serve the Responses API; Codex no longer speaks Chat Completions.",
        id: "baseUrl",
        kind: "url",
        label: "Base URL",
        placeholder: "https://openrouter.ai/api/v1",
      },
    ],
    kind: "compatible-endpoint",
    label: "OpenAI-compatible endpoint",
    quota: "none",
    sourceId: codexCompatibleSourceId,
    stateKinds: ["isolated"],
  },
] as const satisfies readonly HarnessSourceDescriptor[];

export class CodexHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("codex");
  readonly sources = codexSources;
  /** Every mode has its own permission profile and sandbox policy below. */
  readonly accessModes = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = codexHarnessCapabilities;
  readonly configSchema = CodexHarnessConfigSchema;
  readonly environmentVariables = ["CODEX_HOME", "CODEX_SQLITE_HOME"] as const;
  /** Codex's sandbox blocks AF_UNIX connect() outside `full-access` (dangerFullAccess). */
  readonly machineAccessRequiresFullAccess = true;
  /**
   * Codex conversations live in rollout files that carry no account identity,
   * so every Codex profile on one execution environment reads and writes one
   * store. That is what lets a Thread move between two ChatGPT accounts and
   * still resume natively; the credentials stay in each profile's own home.
   */
  readonly providerStoreScope: HarnessProviderStoreScope = {
    kind: "driver-shared",
    ambientHome: { environmentVariable: "CODEX_HOME", relativeHomePath: ".codex" },
  };
  readonly #dependencies: CodexHarnessDependencies;
  readonly #transport: CodexTransport;

  constructor(dependencies: CodexHarnessDependencies) {
    this.#dependencies = dependencies;
    this.#transport = { ...codexTransportDefaults, ...dependencies.transport };
  }

  /**
   * Replays the command sandbox a Run's model commands get, through the
   * `codex sandbox` subcommand with the same process settings and sandbox mode
   * the app-server would apply. Full access is `dangerFullAccess`, which has no
   * sandbox to replay.
   */
  async modelCommandLaunch(
    context: HarnessModelCommandContext,
  ): Promise<HarnessProcessLaunchWrapper> {
    if (context.accessMode === "full-access") {
      return (launch) => launch;
    }
    const environment = await codexProcessEnvironment(
      context.environment,
      context.providerState,
      undefined,
      {
        transport: this.#transport,
        launch: this.#dependencies.launch,
        signal: new AbortController().signal,
        workingDirectory: context.workspacePath,
      },
    );
    const processArgs = codexProcessArgs(context.providerState);
    const selection = [
      "-c",
      `sandbox_mode=${JSON.stringify(
        context.accessMode === "approval-required" ? "read-only" : "workspace-write",
      )}`,
    ];
    const launch = this.#dependencies.launch;
    // The command's own environment wins (machine access puts its shims first
    // on PATH); only the profile's home variables are the driver's to set.
    const providerVariables = Object.fromEntries(
      this.environmentVariables.flatMap((name) =>
        environment[name] === undefined ? [] : [[name, environment[name]]],
      ),
    );
    return (command) => ({
      args: [
        ...launch.arguments,
        ...processArgs,
        ...selection,
        "sandbox",
        "--",
        command.executable,
        ...command.args,
      ],
      cwd: command.cwd,
      environment: { ...command.environment, ...providerVariables },
      executable: launch.executable,
    });
  }

  async tryPrepareFast(context: HarnessInspectionContext): Promise<boolean> {
    const config = CodexHarnessConfigSchema.parse(context.config);
    const source = codexSourceSelection(config, context.sourceId);
    if (source.sourceId === codexCompatibleSourceId) {
      await codexProcessEnvironment(context.environment, context.providerState, source, {
        ...context,
        transport: this.#transport,
        launch: this.#dependencies.launch,
      });
      return true;
    }
    const expected = await expectedCodexInitializedMarker(
      context.providerState,
      context.environment,
      this.#dependencies.launch,
    );
    if (!expected) return false;
    if (
      context.providerState.kind === "isolated" &&
      providerHomesAwaitingSeed.has(expected.effectiveCodexHome)
    ) {
      return false;
    }
    if (!(await hasMatchingCodexInitializedMarker(context.providerState, expected))) {
      return false;
    }
    const sqliteEntries = await readdir(expected.sqliteHome, { withFileTypes: true }).catch(
      () => [] as Dirent[],
    );
    if (!sqliteEntries.some((entry) => entry.isFile() && /^state_.*\.sqlite$/u.test(entry.name))) {
      return false;
    }
    if (context.providerState.kind === "isolated") {
      if (expected.storeDirectory !== expected.effectiveCodexHome) {
        const linkedEntries = await Promise.all(
          codexStoreLinkedEntries.map((entry) =>
            lstat(join(expected.effectiveCodexHome, entry)).catch(() => undefined),
          ),
        );
        if (linkedEntries.some((entry) => !entry)) return false;
      }
      await codexProcessEnvironment(context.environment, context.providerState, source, {
        ...context,
        transport: this.#transport,
        launch: this.#dependencies.launch,
      });
    }
    return true;
  }

  async prepare(context: HarnessInspectionContext): Promise<void> {
    const config = CodexHarnessConfigSchema.parse(context.config);
    const source = codexSourceSelection(config, context.sourceId);
    const environment = await codexProcessEnvironment(
      context.environment,
      context.providerState,
      source,
      { ...context, transport: this.#transport, launch: this.#dependencies.launch },
    );
    // A foreign endpoint is reached over HTTP, never through the app-server's
    // own indexing handshake, so preparation ends at the configured home.
    if (source.sourceId === codexCompatibleSourceId) return;
    // Existing homes and new Codex database versions may still need indexing;
    // the registry owns this cancellable handshake, not a catalog deadline.
    // Capture the launch/home fingerprint BEFORE initializing so a binary swapped
    // mid-initialization is never certified as already initialized.
    const beforeMarker = await expectedCodexInitializedMarker(
      context.providerState,
      environment,
      this.#dependencies.launch,
    );
    await initializeCodexHome(context.providerState, environment, {
      ...context,
      transport: this.#transport,
      launch: this.#dependencies.launch,
    });
    if (beforeMarker) {
      await recordCodexHomeInitialized(
        context.providerState,
        environment,
        this.#dependencies.launch,
        beforeMarker,
      );
    }
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection = { methodId: "codex-subscription" },
  ): Promise<HarnessAuthenticationStart> {
    const config = CodexHarnessConfigSchema.parse(context.config);
    if (selection.connectionSlot && selection.connectionSlot !== "primary") {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Codex connection" });
    }
    if (context.sourceId === codexCompatibleSourceId) {
      if (selection.methodId !== codexCompatibleApiKeySetupMethod.methodId) {
        throw new OpensteerError({ code: "bad_request", message: "Unknown Codex setup method" });
      }
      return authenticateCodexCompatibleEndpoint(config, context);
    }
    if (selection.methodId === "codex-subscription") {
      return authenticateCodexHarness(
        config,
        context,
        this.#dependencies.launch,
        "chatgptDeviceCode",
        this.#transport,
      );
    }
    if (selection.methodId === "codex-subscription-browser") {
      return authenticateCodexHarness(
        config,
        context,
        this.#dependencies.launch,
        "chatgpt",
        this.#transport,
      );
    }
    if (selection.methodId === "codex-api-key") {
      return authenticateCodexApiKey(config, context, this.#dependencies);
    }
    throw new OpensteerError({ code: "bad_request", message: "Unknown Codex setup method" });
  }

  readonly mcpServers: HarnessMcpServers = {
    stateKinds: ["ambient"],
    list: async (context, off) => {
      const { client, close } = await this.#openMcpServers(context);
      try {
        return await listCodexMcpServers(client, { off, ownNames: codexOwnMcpServerNames });
      } finally {
        await close();
      }
    },
    signIn: async (context, name) => {
      const signIns = new CodexMcpSignIns();
      const { client, close, lost } = await this.#openMcpServers(context, signIns);
      return signInToCodexMcpServer(client, { close, lost, name, signIns });
    },
  };

  /** An app-server that holds no conversation: only the person's MCP servers are asked of it. */
  async #openMcpServers(context: HarnessInspectionContext, signIns?: CodexMcpSignIns) {
    const lifetime = new AbortController();
    const abort = () => lifetime.abort(context.signal.reason);
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });
    const lost = Promise.withResolvers<never>();
    lost.promise.catch(() => undefined);
    let client: CodexStdioClient | undefined;
    const close = async () => {
      context.signal.removeEventListener("abort", abort);
      lifetime.abort(new Error("Codex's MCP servers are no longer needed"));
      await client?.close().catch(() => undefined);
    };
    try {
      const { launch } = this.#dependencies;
      const config = CodexHarnessConfigSchema.parse(context.config);
      client = await CodexStdioClient.start({
        // The account's ChatGPT apps are no server of the person's, and take longest to list.
        appServerArgs: [...codexProcessArgs(context.providerState), "-c", "features.apps=false"],
        cwd: context.workingDirectory,
        environment: await codexProcessEnvironment(
          context.environment,
          context.providerState,
          codexSourceSelection(config, context.sourceId),
          { ...context, launch, transport: this.#transport },
        ),
        launch,
        onFailure: (error) => lost.reject(error),
        onMethodMessage: ({ method, params }) => signIns?.heard(method, params),
        signal: lifetime.signal,
        transport: this.#transport,
      });
      await initializeCodexClient(client, {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "Opensteer", title: "Opensteer", version: "0.0.0" },
      });
      return { client, close, lost: lost.promise };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection = {},
  ): Promise<void> {
    const config = CodexHarnessConfigSchema.parse(context.config);
    if (selection.connectionSlot && selection.connectionSlot !== "primary") {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Codex connection" });
    }
    if (context.sourceId === codexCompatibleSourceId) {
      // The endpoint's key is the whole credential, and it lives in the
      // profile's home; Codex itself was never signed in to sign out of.
      if (context.providerState.kind !== "isolated") return;
      await codexSourceApiKey(context.providerState).remove();
      return;
    }
    await runHarnessCliLogout({
      engineLabel: "Codex",
      process: (this.#dependencies.spawnAuthenticationProcess ?? spawnSupervised)({
        args: [
          ...this.#dependencies.launch.arguments,
          ...codexCredentialStoreArgs(context.providerState),
          "logout",
        ],
        cwd: context.workingDirectory,
        environment: {
          ...(await codexProcessEnvironment(
            context.environment,
            context.providerState,
            codexSourceSelection(config, context.sourceId),
            { ...context, transport: this.#transport, launch: this.#dependencies.launch },
          )),
        },
        executable: this.#dependencies.launch.executable,
        signal: context.signal,
      }),
      timeoutMs: codexAuthenticationTimeoutMs,
    });
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    const config = CodexHarnessConfigSchema.parse(context.config);
    if (context.sourceId === codexCompatibleSourceId) {
      return inspectCodexCompatibleEndpoint(config, context, this.#dependencies.fetchModels);
    }
    return inspectCodexHarness(config, context, this.#dependencies.launch, this.#transport);
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    // Removing the Opensteer record never removes ambient provider files: an
    // ambient profile shares the machine's own Codex credential store.
    if (context.providerState.kind !== "isolated") return;
    await this.logout(context);
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    const config = CodexHarnessConfigSchema.parse(context.config);
    return new CodexHarnessAdapter(
      context.instanceId,
      this.#transport,
      this.#dependencies.launch,
      codexSourceSelection(config, context.sourceId),
      context.log,
      this.#dependencies.threadCloseMaxMs,
      this.#dependencies.retryBudgetMs,
    );
  }
}

/** Opensteer's own servers and Codex's built-in one for ChatGPT apps, none of them the person's. */
const codexOwnMcpServerNames: ReadonlySet<string> = new Set([
  "codex_apps",
  "opensteer",
  "opensteer-direct",
]);

const codexSubscriptionSetupMethod = {
  connectionSlot: "primary",
  detail: "Use a ChatGPT subscription through Codex's official device sign-in.",
  kind: "device-code",
  label: "ChatGPT device code",
  methodId: "codex-subscription",
} as const;

const codexBrowserSubscriptionSetupMethod = {
  connectionSlot: "primary",
  detail: "Sign in with a ChatGPT subscription in your browser.",
  kind: "browser-code",
  label: "ChatGPT in browser",
  methodId: "codex-subscription-browser",
} as const;

const codexApiKeySetupMethod = {
  connectionSlot: "primary",
  detail: "Store an OpenAI API key in this profile's private Codex credential file.",
  inputLabel: "OpenAI API key",
  inputPlaceholder: "sk-…",
  kind: "secret-input",
  label: "OpenAI API key",
  methodId: "codex-api-key",
} as const;

const codexCompatibleApiKeySetupMethod = {
  connectionSlot: "primary",
  detail: "Store the endpoint's API key in this profile's private Codex home.",
  inputLabel: "API key",
  kind: "secret-input",
  label: "API key",
  methodId: "compatible-api-key",
} as const;

/**
 * The endpoint's key never reaches the Host: it is written straight into the
 * profile's own home, mode 0600, and from there only ever into the environment
 * of a Codex process this profile launches.
 */
async function authenticateCodexCompatibleEndpoint(
  config: CodexHarnessConfig,
  context: HarnessAuthenticationContext,
): Promise<HarnessAuthenticationStart> {
  if (context.providerState.kind !== "isolated") {
    throw new OpensteerError({
      code: "bad_request",
      message: compatibleAmbientDetail,
    });
  }
  const source = codexSourceSelection(config, context.sourceId);
  return secretInputAuthentication({
    cancelledDetail: "The API key was not entered",
    engineLabel: "Codex",
    inputLabel: "API key",
    requiredMessage: "API key is required",
    store: async (key) => {
      await materializeCodexProviderHome(context.providerState, source, undefined);
      await codexSourceApiKey(context.providerState).write(key);
    },
    storeFailedDetail: "The endpoint API key could not be stored",
  });
}

function codexSetupMethods(providerState: HarnessProviderState) {
  return [
    codexSubscriptionSetupMethod,
    codexBrowserSubscriptionSetupMethod,
    {
      ...codexApiKeySetupMethod,
      detail:
        providerState.kind === "isolated"
          ? codexApiKeySetupMethod.detail
          : "Store an OpenAI API key in the normal Codex credential store on this computer.",
    },
  ] as const;
}

async function authenticateCodexApiKey(
  config: CodexHarnessConfig,
  context: HarnessAuthenticationContext,
  dependencies: CodexHarnessDependencies,
): Promise<HarnessAuthenticationStart> {
  const processEnvironment = await codexProcessEnvironment(
    context.environment,
    context.providerState,
    codexSourceSelection(config, context.sourceId),
    { ...context, launch: dependencies.launch, transport: dependencies.transport },
  );
  const lifetime = new AbortController();
  const process = (dependencies.spawnAuthenticationProcess ?? spawnSupervised)({
    args: [
      ...dependencies.launch.arguments,
      ...codexCredentialStoreArgs(context.providerState),
      "login",
      "--with-api-key",
    ],
    cwd: context.workingDirectory,
    environment: processEnvironment,
    executable: dependencies.launch.executable,
    maxOutputBytes: 64 * 1_024,
    signal: lifetime.signal,
  });
  let submitted = false;
  let canceled = false;
  let writeFailed = false;
  const abort = () => {
    canceled = true;
    lifetime.abort(context.signal.reason ?? new Error("Codex API-key sign-in canceled"));
  };
  if (context.signal.aborted) abort();
  else context.signal.addEventListener("abort", abort, { once: true });
  // A broken pipe on the credential stdin is a failed sign-in, never an
  // unhandled stream error that would take the Runner process down.
  process.child.stdin?.on("error", () => {
    writeFailed = true;
  });
  const output = drainProcessOutput(process);
  const result = Promise.all([process.exited, output])
    .then(([exit]) =>
      exit.code === 0 && !writeFailed
        ? ({ status: "ready" } as const)
        : ({
            detail: canceled
              ? "Codex sign-in was canceled"
              : writeFailed
                ? "Codex could not receive the API key"
                : "Codex rejected the API key",
            status: "failed",
          } as const),
    )
    .finally(() => context.signal.removeEventListener("abort", abort));
  return {
    cancel: async () => {
      canceled = true;
      lifetime.abort(new Error("Codex API-key sign-in canceled"));
      await process.terminate().catch(() => undefined);
    },
    challenge: {
      inputLabel: "OpenAI API key",
      inputPlaceholder: "sk-…",
      kind: "secret-input",
    },
    result,
    status: "pending",
    submit: async (value) => {
      if (submitted) {
        throw new OpensteerError({ code: "conflict", message: "An API key was already submitted" });
      }
      if (value.length === 0) {
        throw new OpensteerError({ code: "bad_request", message: "API key is required" });
      }
      submitted = true;
      if (!process.child.stdin) throw new Error("Codex authentication stdin is unavailable");
      process.child.stdin.end(`${value}\n`);
    },
  };
}

async function drainAsyncOutput(output: AsyncIterable<Buffer>): Promise<void> {
  for await (const _chunk of output) {
    // Provider output is deliberately discarded: authentication output may contain secrets.
  }
}

async function authenticateCodexHarness(
  config: CodexHarnessConfig,
  context: HarnessAuthenticationContext,
  launch: CodexLaunch,
  mode: "chatgpt" | "chatgptDeviceCode",
  transport: CodexTransport,
): Promise<HarnessAuthenticationStart> {
  if (context.signal.aborted) {
    throw context.signal.reason ?? new Error("Codex authentication was canceled");
  }
  const lifetime = new AbortController();
  let client: CodexStdioClient | undefined;
  let loginId: string | undefined;
  let settled = false;
  let resolveResult!: (result: HarnessAuthenticationResult) => void;
  const result = new Promise<HarnessAuthenticationResult>((resolvePromise) => {
    resolveResult = resolvePromise;
  });
  let authenticationTimer: NodeJS.Timeout | undefined;
  const earlyCompletions = new Map<string, HarnessAuthenticationResult>();
  const cleanup = () => {
    if (authenticationTimer) {
      clearTimeout(authenticationTimer);
      authenticationTimer = undefined;
    }
    context.signal.removeEventListener("abort", abort);
  };
  const abort = () => {
    void finish({ detail: "Codex sign-in was canceled", status: "failed" });
  };
  const finish = async (outcome: HarnessAuthenticationResult) => {
    if (settled) return;
    settled = true;
    cleanup();
    lifetime.abort(new Error("Codex authentication finished"));
    await client?.close().catch(() => undefined);
    resolveResult(outcome);
  };
  context.signal.addEventListener("abort", abort, { once: true });
  const fail = (error: unknown) =>
    finish({
      detail: (error instanceof Error ? error.message : "Codex sign-in failed").slice(0, 500),
      status: "failed",
    });
  const onMethodMessage = (message: CodexMethodMessage) => {
    if (message.method !== "account/login/completed") return;
    const params = requireObject(message.params, "account/login/completed params");
    if (typeof params.loginId !== "string") return;
    const outcome: HarnessAuthenticationResult =
      params.success === true
        ? { status: "ready" }
        : {
            detail:
              typeof params.error === "string" && params.error.trim()
                ? params.error.slice(0, 500)
                : "Codex sign-in was not completed",
            status: "failed",
          };
    if (loginId === undefined) {
      earlyCompletions.set(params.loginId, outcome);
      return;
    }
    if (params.loginId !== loginId) return;
    void finish(outcome);
  };

  try {
    const processEnvironment = await codexProcessEnvironment(
      context.environment,
      context.providerState,
      codexSourceSelection(config, context.sourceId),
      { ...context, launch, transport },
    );
    client = await CodexStdioClient.start({
      appServerArgs: codexProcessArgs(context.providerState),
      transport,
      cwd: context.workingDirectory,
      environment: processEnvironment,
      launch,
      onFailure: (error) => void fail(error),
      onMethodMessage,
      signal: lifetime.signal,
    });
    await initializeCodexClient(client, {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "Opensteer", title: "Opensteer", version: "0.0.0" },
    });
    // Codex still reports an account after OpenAI refuses it, so whether one is there says nothing
    // about this request: the person asked to sign in. Codex keeps the old sign-in until the new
    // one completes.
    const started = requireObject(
      await client.request("account/login/start", { type: mode }),
      "account/login/start result",
    );
    if (started.type !== mode) {
      throw protocolError("Codex returned an unexpected authentication method");
    }
    loginId = requireString(started.loginId, "account/login/start result.loginId");
    const earlyOutcome = earlyCompletions.get(loginId);
    earlyCompletions.clear();
    if (earlyOutcome) {
      void finish(earlyOutcome);
    }
    const cancel = async () => {
      if (settled) return;
      await client?.request("account/login/cancel", { loginId }).catch(() => undefined);
      await finish({ detail: "Codex sign-in was canceled", status: "failed" });
    };
    // An unfinished sign-in flow must not hold the app-server open forever.
    if (!settled) {
      authenticationTimer = setTimeout(
        () => void finish({ detail: "Codex sign-in timed out", status: "failed" }),
        codexAuthenticationTimeoutMs,
      );
      authenticationTimer.unref?.();
    }
    if (mode === "chatgpt") {
      const authUrl = requireString(started.authUrl, "account/login/start result.authUrl");
      const pendingLoopback = parseLoopbackOAuthAuthorizationUrl(authUrl);
      if (!pendingLoopback) {
        throw protocolError("Codex returned an invalid browser sign-in URL");
      }
      let submitted = false;
      return {
        cancel,
        challenge: {
          authorizationUrl: pendingLoopback.authorizationUrl,
          inputPrompt: "Paste the complete redirect address from your browser if prompted",
          kind: "browser-code" as const,
        },
        result,
        status: "pending",
        submit: async (value: string) => {
          if (settled || submitted) {
            throw new OpensteerError({
              code: "conflict",
              message: "Codex sign-in is no longer pending",
            });
          }
          const callback = validateLoopbackOAuthCallbackUrl(pendingLoopback, value, {
            providerLabel: "ChatGPT",
          });
          submitted = true;
          try {
            await forwardLoopbackOAuthCallback(callback, lifetime.signal);
          } catch (error) {
            submitted = false;
            throw error;
          }
        },
      };
    }
    const challenge = {
      kind: "device-code" as const,
      userCode: requireString(started.userCode, "account/login/start result.userCode"),
      verificationUrl: requireString(
        started.verificationUrl,
        "account/login/start result.verificationUrl",
      ),
    };
    return {
      cancel,
      challenge,
      result,
      status: "pending",
    };
  } catch (error) {
    cleanup();
    lifetime.abort(error);
    await client?.close(0).catch(() => undefined);
    throw error;
  }
}

class CodexHarnessAdapter implements HarnessAdapter {
  readonly capabilities = codexHarnessCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #transport: CodexTransport;
  readonly #launch: CodexLaunch;
  readonly #log: HarnessLog | undefined;
  readonly #source: CodexSourceSelection;
  readonly #threadCloseMaxMs: number;
  readonly #retryBudgetMs: number | undefined;
  readonly #sessions = new HarnessSessionRegistry<CodexHarnessSession>("Codex");
  /** Every app-server this adapter started that has not ended. */
  readonly #servers = new Set<CodexAppServer>();
  /** Starts in flight, which closing the adapter cancels and waits out. */
  readonly #starting = new Set<Promise<unknown>>();
  /** Ends every process the adapter starts, the account's shared one included. */
  readonly #lifetime = new AbortController();
  /** The account's shared app-server, or its start in flight, and what it was started with. */
  #shared: { readonly key: string; readonly server: Promise<CodexAppServer> } | undefined;

  constructor(
    instanceId: HarnessInstanceId,
    transport: CodexTransport,
    launch: CodexLaunch,
    source: CodexSourceSelection,
    log: HarnessLog | undefined,
    threadCloseMaxMs = codexThreadCloseMaxMs,
    retryBudgetMs?: number,
  ) {
    this.instanceId = instanceId;
    this.#transport = transport;
    this.#launch = launch;
    this.#log = log;
    this.#source = source;
    this.#threadCloseMaxMs = threadCloseMaxMs;
    this.#retryBudgetMs = retryBudgetMs;
  }

  async workerEngine(context: Pick<HarnessWorkerContext, "environment" | "providerState">) {
    // The packaged app-server is a native executable. A custom launcher
    // with additional, unclassified arguments stays on the computer.
    if (this.#launch.arguments.length || this.#source.sourceId === codexCompatibleSourceId)
      return undefined;
    if (!(await readCodexHostTokens(codexAuthFile(context.providerState)))) return undefined;
    return codexWorkerEngine(this.#launch, this.#transport, context);
  }

  async workerLaunch(context: HarnessWorkerContext) {
    if (this.#launch.arguments.length) return undefined;
    return codexWorkerLaunch(
      context,
      this.#source,
      codexWorkerEngine(this.#launch, this.#transport, context),
      () =>
        codexRenewal({
          environment: context.environment,
          providerState: context.providerState,
          source: this.#source,
          launch: this.#launch,
          transport: this.#transport,
          workingDirectory: context.environment.HOME ?? tmpdir(),
          log: this.#log,
        }),
    );
  }

  recycle(): void {
    const shared = this.#shared;
    this.#shared = undefined;
    void shared?.server.then((server) => server.recycle()).catch(() => undefined);
    for (const server of this.#servers) server.recycle();
  }

  async generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    // Background text (task naming, Auto-mode review) runs on the profile's own
    // Codex home, as a tool-less, instruction-less, ephemeral thread.
    return backgroundTextResult(signal, async () => {
      return withBackgroundTextDirectory(context, signal, async (directory) => {
        const environment = await codexProcessEnvironment(
          context.environment,
          context.providerState,
          this.#source,
          {
            ...context,
            transport: this.#transport,
            launch: this.#launch,
            signal,
            workingDirectory: directory,
          },
        );
        const features = codexTitleFeatureOverrides;
        signal.throwIfAborted();
        const completed = new Deferred<{ text?: string; failed?: true }>();
        let client: CodexStdioClient | undefined;
        let threadId: string | undefined;
        let text = "";
        let failure = "";
        const abort = () => {
          void client?.close(0);
          completed.resolve({ failed: true });
        };
        signal.addEventListener("abort", abort, { once: true });
        try {
          // A second app-server owns the timeout and the ephemeral thread. Its
          // failure cannot terminate the app-server that is executing the Run.
          client = await CodexStdioClient.start({
            transport: this.#transport,
            launch: this.#launch,
            cwd: directory,
            environment,
            appServerArgs: [
              ...codexTitleFeatureArgs(features),
              ...codexProcessArgs(context.providerState),
              // Background text needs none of the person's own notifications.
              "-c",
              "notify=[]",
              "-c",
              `log_dir=${JSON.stringify(directory)}`,
              "-c",
              "project_doc_max_bytes=0",
            ],
            signal,
            wrapProcessLaunch: context.wrapProcessLaunch,
            onFailure: (error) => {
              failure = error.message;
              completed.resolve({ failed: true });
            },
            onMethodMessage: (message) => {
              if (message.id !== undefined) {
                // Even an unexpected new interaction never reaches the person.
                void client
                  ?.respondError(message.id, -32601, "Interactions are disabled for Thread titles")
                  .catch(() => undefined);
                completed.resolve({ failed: true });
                return;
              }
              if (!isRecord(message.params) || message.params.threadId !== threadId) return;
              // Outcome guard: even if an ambient CLI ignores a tool-disabling
              // flag, any non-message item immediately aborts and discards text.
              if (
                (message.method === "item/started" || message.method === "item/completed") &&
                isRecord(message.params.item)
              ) {
                const itemType = message.params.item.type;
                if (
                  itemType !== "userMessage" &&
                  itemType !== "reasoning" &&
                  itemType !== "agentMessage"
                ) {
                  text = "";
                  failure = `Unexpected ${typeof itemType === "string" ? itemType : "non-message"} item during Thread title generation`;
                  void client?.close(0);
                  completed.resolve({ failed: true });
                  return;
                }
              }
              if (
                message.method === "item/completed" &&
                isRecord(message.params.item) &&
                message.params.item.type === "agentMessage" &&
                typeof message.params.item.text === "string"
              )
                text = message.params.item.text;
              if (message.method !== "turn/completed") return;
              const turn = isRecord(message.params.turn) ? message.params.turn : {};
              if (turn.status === "completed") return completed.resolve({ text });
              // The turn's own error says why, such as an exhausted plan.
              const error = isRecord(turn.error) ? turn.error : {};
              const variant = codexErrorVariant(error.codexErrorInfo);
              failure = isCodexUsageLimitError(
                variant,
                error.codexErrorInfo,
                typeof error.message === "string" ? error.message : "",
              )
                ? "usage-limit"
                : typeof error.message === "string"
                  ? error.message
                  : "";
              completed.resolve({ failed: true });
            },
          });
          if (signal.aborted) {
            abort();
            signal.throwIfAborted();
          }
          await initializeCodexClient(
            client,
            {
              capabilities: { experimentalApi: true },
              clientInfo: { name: "Opensteer", version: "0.0.0" },
            },
            { log: this.#log, verifyVersion: false },
          );
          const config = await codexPrivateThreadConfig(
            client,
            directory,
            features,
            this.#transport.startupTimeoutMs,
          );
          const selection = modelSelection;
          const modelId = harnessModelId(modelSelection);
          const started = requireObject(
            await client.request("thread/start", {
              model: modelId,
              cwd: directory,
              approvalPolicy: "never",
              sandbox: "read-only",
              ephemeral: true,
              dynamicTools: [],
              selectedCapabilityRoots: [],
              environments: [],
              runtimeWorkspaceRoots: [],
              baseInstructions: "Follow the prompt. Never use tools.",
              developerInstructions: "",
              config,
            }),
            "title thread",
          );
          if (!isRecord(started.sandbox) || started.sandbox.type !== "readOnly")
            throw new Error("Codex title thread is not read-only");
          threadId = requireString(
            requireObject(started.thread, "title thread").id,
            "title thread id",
          );
          const effort = selection.options.effort;
          await client.request("turn/start", {
            threadId,
            input: [{ type: "text", text: prompt, text_elements: [] }],
            ...(effort ? { effort } : {}),
          });
          const result = await completed.promise;
          signal.throwIfAborted();
          if (result.failed)
            throw new Error(failure || client.stderrText() || "Codex background text failed");
          return result.text ?? "";
        } catch (error) {
          throw new Error(
            failure ||
              client?.stderrText() ||
              (error instanceof Error ? error.message : "Codex background text failed"),
          );
        } finally {
          signal.removeEventListener("abort", abort);
          await client?.close(0);
        }
      });
    });
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    // Codex mints the thread id, so the reference this session will answer to
    // is only known once the app-server has answered.
    return this.#sessions.openUnreferenced(() => this.#open(context, { type: "start" }));
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    let reference: string;
    try {
      reference = validateProviderReference(providerSessionReference);
    } catch (error) {
      throw markOpenStopProven(error);
    }
    return this.#sessions.open(reference, () => this.#open(context, { reference, type: "resume" }));
  }

  async close(): Promise<void> {
    await this.#sessions.close();
    this.#shared = undefined;
    this.#lifetime.abort(new Error("Codex adapter closed"));
    await Promise.allSettled(this.#starting);
    await Promise.allSettled([...this.#servers].map((server) => server.close()));
  }

  #open(context: HarnessSessionContext, mode: SessionMode): Promise<CodexHarnessSession> {
    return CodexHarnessSession.open(
      this.#transport,
      context,
      mode,
      (lifetime) => this.#server(context, lifetime),
      this.#log,
      (closed) => this.#sessions.release(closed),
      this.#threadCloseMaxMs,
      this.#retryBudgetMs,
    );
  }

  /**
   * The app-server a session runs on. Runs of one account share one, started
   * from nothing that belongs to a Run. A voice call, or a Run the Runner gives
   * no shared engine, gets a process of its own, which lives until `lifetime`
   * ends.
   */
  async #server(context: HarnessSessionContext, lifetime: AbortSignal): Promise<CodexAppServer> {
    this.#sessions.assertOpen();
    const shared = context.sharedEngine;
    if (!shared || context.voiceCall) {
      return this.#startServer(
        context,
        undefined,
        AbortSignal.any([lifetime, this.#lifetime.signal]),
      );
    }
    const key = JSON.stringify([
      shared.environment,
      shared.workingDirectory,
      context.providerState.providerHomeDirectory ?? null,
      context.providerState.kind,
    ]);
    const current = this.#shared;
    if (current?.key === key) {
      const server = await current.server.catch(() => undefined);
      if (server?.usable) return server;
      if (this.#shared === current) this.#shared = undefined;
      if (this.#shared) return this.#server(context, lifetime);
    } else if (current) {
      this.#shared = undefined;
      void current.server.then((server) => server.recycle()).catch(() => undefined);
    }
    // The account's process outlives the session that asked for it.
    const started = this.#startServer(context, shared, this.#lifetime.signal);
    const entry = { key, server: started };
    this.#shared = entry;
    started.catch(() => {
      if (this.#shared === entry) this.#shared = undefined;
    });
    return started;
  }

  #startServer(
    context: HarnessSessionContext,
    shared: HarnessSharedEngineLaunch | undefined,
    lifetime: AbortSignal,
  ): Promise<CodexAppServer> {
    const starting = this.#launchServer(context, shared, lifetime);
    this.#starting.add(starting);
    void starting.then(
      () => this.#starting.delete(starting),
      () => this.#starting.delete(starting),
    );
    return starting;
  }

  async #launchServer(
    context: HarnessSessionContext,
    shared: HarnessSharedEngineLaunch | undefined,
    lifetime: AbortSignal,
  ): Promise<CodexAppServer> {
    const workingDirectory = shared?.workingDirectory ?? context.workspacePath;
    if (shared) await mkdir(shared.workingDirectory, { recursive: true, mode: 0o700 });
    const baseEnvironment = shared?.environment ?? context.environment;
    const environment = context.worker
      ? codexWorkerEnvironment(baseEnvironment)
      : await codexProcessEnvironment(baseEnvironment, context.providerState, this.#source, {
          ...context,
          transport: this.#transport,
          launch: this.#launch,
          workingDirectory,
        });
    // A call's text log can hold its session descriptions, so it lives in the
    // call's private directory, removed when the call ends. Codex also keeps a
    // TRACE SQLite log in the account's state home that nothing disables.
    const callLog = context.voiceCall ? join(context.threadStateDirectory, "codex-log") : undefined;
    if (callLog) await mkdir(callLog, { recursive: true, mode: 0o700 });
    // A ChatGPT sign-in's access token is lent to a worker's process, in
    // memory only, and renewed only here by the computer's own Codex.
    let lentTo: CodexAppServer | undefined;
    const hostSignIn =
      context.worker &&
      !context.environment.CODEX_API_KEY &&
      this.#source.sourceId !== codexCompatibleSourceId
        ? new CodexHostSignIn(
            codexAuthFile(context.providerState),
            await codexRenewal({
              environment: context.environment,
              providerState: context.providerState,
              source: this.#source,
              launch: this.#launch,
              transport: this.#transport,
              workingDirectory: context.workspacePath,
              log: this.#log,
            }),
            (value) => lentTo?.client.registerDiagnosticSecret(value),
          )
        : undefined;
    // Until its process ends, the sign-in it was lent is kept from expiring.
    let ended = false;
    let release: (() => void) | undefined;
    const server = await CodexAppServer.start({
      ...(!shared && context.onStartupStep ? { onStartupStep: context.onStartupStep } : {}),
      ...(hostSignIn
        ? {
            onAccountRequest: hostSignIn.answer,
          }
        : {}),
      appServerArgs: [
        ...codexProcessArgs(context.providerState, !!context.worker),
        // A conversation no session holds unloads at once, so its next load
        // takes that Run's configuration and nothing it ran outlives it.
        "-c",
        "thread_unload_delay_secs=0",
        // Give slow optional user MCP servers a 10s startup grace window and
        // suppress unstable-feature banners, matching T3 Code's CodexAdapter.
        "-c",
        "mcp_optional_startup_grace_ms=10000",
        "-c",
        "suppress_unstable_features_warning=true",
        ...(callLog ? ["-c", `log_dir=${JSON.stringify(callLog)}`] : []),
      ],
      transport: this.#transport,
      cwd: workingDirectory,
      environment,
      launch: this.#launch,
      ...(this.#log ? { log: this.#log } : {}),
      onEnded: (closed) => {
        this.#servers.delete(closed);
        ended = true;
        release?.();
      },
      wrapProcessLaunch: shared?.wrapProcessLaunch ?? context.wrapProcessLaunch,
      signal: lifetime,
      ...(shared ? {} : { dedicated: true as const }),
    });
    this.#servers.add(server);
    if (hostSignIn) {
      lentTo = server;
      try {
        await signInWithHostTokens(
          server.client,
          hostSignIn,
          context.workspacePath,
          this.#transport,
        );
      } catch (error) {
        if (noLongerTakesTokens(error)) context.worker?.signInRefused?.();
        await server.close();
        throw error;
      }
      if (!ended) release = hostSignIn.keepFresh();
    }
    if (callLog) {
      // Refuse a managed override that would move the call's text log elsewhere.
      const effective = requireObject(
        requireObject(
          await server.client
            .request(
              "config/read",
              { cwd: context.workspacePath, includeLayers: false },
              this.#transport.startupTimeoutMs,
            )
            .catch(async (error: unknown) => {
              await server.close();
              throw error;
            }),
          "voice config",
        ).config,
        "effective voice config",
      );
      if (effective.log_dir !== callLog) {
        await server.close();
        throw protocolError("Codex would keep this voice call's log outside its private directory");
      }
    }
    return server;
  }
}

class CodexHarnessSession implements HarnessSession, CodexThreadOwner {
  readonly events: AsyncIterable<HarnessEvent>;
  readonly protocolLogger: ProviderProtocolLogger;
  readonly #acquire: (lifetime: AbortSignal) => Promise<CodexAppServer>;
  /**
   * A process of this session's own ends when this does, last of all at stop:
   * the Run's abort must not end it before its turns are told to stop.
   */
  readonly #processLifetime = new AbortController();
  readonly #transport: CodexTransport;
  readonly #log: HarnessLog | undefined;
  readonly #retryBudgetMs: number | undefined;
  /** Each kind of frame this session could not read, warned of once. */
  readonly #unreadable = new Set<string>();
  #context: HarnessSessionContext;
  /** Snapshot of the config & identity this thread was loaded with, for warm drift detection. */
  #loadedThreadState:
    { readonly configDigest: string; readonly threadIdentity: string } | undefined;
  #needsWarmConfigCheck = false;
  /**
   * An answer that holds for the rest of the thread's runtime — Codex's
   * `acceptForSession` — was given; only this Run may rely on it.
   */
  #sessionApprovalGranted = false;
  #additionalContextBuilder: Promise<CodexAdditionalContext> | undefined;
  #resumedConversation = false;
  #additionalContext: Record<string, { kind: "application"; value: string }> = {};
  #contextCompacted = false;
  #contextRestore: Promise<void> = Promise.resolve();
  readonly #publisher: TurnPublisher;
  readonly #onClose: (session: CodexHarnessSession) => void;
  readonly #pendingRequests = new Map<RequestId, PendingServerRequest>();
  readonly #pendingCancellationResponses = new Set<Promise<void>>();
  readonly #respondingProviderRequests = new Set<string>();
  readonly #reasoningPartIndexes = new Map<string, number>();
  readonly #tokenLedger = new CodexTokenLedger();
  /** Subagent threads used since the last release, which can hold background terminals too. */
  readonly #childThreads = new Set<string>();
  readonly #childParents = new Map<string, { parentKey: string | null; title: string | null }>();
  readonly #abortListener: () => void;
  #activeTurn: ActiveTurn | undefined;
  readonly #background = new Map<string, RunningCommand>();
  #summary = "auto";
  #server: CodexAppServer | undefined;
  #closed = false;
  #codexThreadId: string | undefined;
  #providerSessionReference: string | undefined;
  #stopPromise: Promise<void> | undefined;
  /**
   * Every turn currently open on Codex for this session (`threadId -> turnId`),
   * root and children alike. Lives on the session so `#unload` still interrupts
   * a turn even after `execute()` has exited unexpectedly.
   */
  readonly #openTurns = new Map<string, string>();
  /** `${threadId}\0${turnId}` keys already sent a `turn/interrupt`, so none is sent twice. */
  readonly #interruptedTurns = new Set<string>();
  /** Notified when a turn appears on a thread after Stop has begun. */
  readonly #lateTurnListeners = new Set<(threadId: string) => void>();
  readonly #threadCloseMaxMs: number;

  private constructor(
    transport: CodexTransport,
    context: HarnessSessionContext,
    acquire: (lifetime: AbortSignal) => Promise<CodexAppServer>,
    log: HarnessLog | undefined,
    onClose: (session: CodexHarnessSession) => void,
    threadCloseMaxMs: number,
    retryBudgetMs?: number,
  ) {
    this.#acquire = acquire;
    this.#transport = transport;
    this.#log = log;
    this.#retryBudgetMs = retryBudgetMs;
    this.#context = context;
    this.#onClose = onClose;
    this.#threadCloseMaxMs = threadCloseMaxMs;
    this.protocolLogger = createProviderProtocolLogger({
      directory: context.protocolLogDirectory,
      driver: "codex",
      sessionKey: context.threadId,
      secrets: [
        context.agentTools.token,
        ...Object.values(context.commandEnvironment),
        ...engineDiagnosticSecrets(context.environment, 4),
      ],
    });
    this.#publisher = new TurnPublisher();
    this.events = this.#publisher.events;
    this.#abortListener = () => void this.stop();
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  static async open(
    transport: CodexTransport,
    context: HarnessSessionContext,
    mode: SessionMode,
    acquire: (lifetime: AbortSignal) => Promise<CodexAppServer>,
    log: HarnessLog | undefined,
    onClose: (session: CodexHarnessSession) => void,
    threadCloseMaxMs = codexThreadCloseMaxMs,
    retryBudgetMs?: number,
  ): Promise<CodexHarnessSession> {
    if (context.signal.aborted) {
      throw markOpenStopProven(
        new OpensteerError({
          code: "harness_error",
          message: "Codex session was cancelled before startup",
        }),
      );
    }
    const session = new CodexHarnessSession(
      transport,
      context,
      acquire,
      log,
      onClose,
      threadCloseMaxMs,
      retryBudgetMs,
    );
    try {
      await session.#initialize(mode);
      return session;
    } catch (error) {
      if (error instanceof HarnessStopUnprovenError) {
        session.#server?.detach(session);
        throw error;
      }
      // A stop that began during open runs under #stopPromise; awaiting it
      // waits for #unload / retire to settle on the same evidence.
      const stop = (session.#stopPromise ??= session.#stop(false));
      try {
        await stop;
      } catch (stopError) {
        const server = session.#server;
        throw new HarnessStopUnprovenError(
          "Codex session could not be proven stopped during startup",
          {
            cause: stopError,
            retireEngine:
              server && !server.dedicated ? (reason) => session.retireEngine(reason) : undefined,
          },
        );
      } finally {
        session.#server?.detach(session);
      }
      throw markOpenStopProven(error);
    }
  }

  get usable(): boolean {
    return !this.#closed && !this.#publisher.unusable && this.#server?.usable === true;
  }

  get stopping(): boolean {
    return this.#closed;
  }

  get engineProcess(): "own" | "shared" {
    return this.#server?.dedicated === false ? "shared" : "own";
  }

  /** Retires ONLY the shared app-server this session attached to, never another server. */
  async retireEngine(reason: string): Promise<void> {
    const server = this.#server;
    if (!server || server.dedicated) return;
    await server.retire(
      new OpensteerError({
        code: "harness_error",
        message: reason,
        retryable: true,
      }),
      { othersInterrupted: true, initiator: this },
    );
  }

  get providerSessionReference(): string {
    if (!this.#providerSessionReference) {
      throw new OpensteerError({
        code: "internal",
        message: "Codex session has not finished opening",
      });
    }
    return this.#providerSessionReference;
  }

  async execute(run: HarnessRunInput): Promise<void> {
    await this.#contextRestore;
    this.#assertUsable();
    if (this.#activeTurn) {
      throw new OpensteerError({
        code: "conflict",
        message: "Codex session already has an active turn",
      });
    }
    assertSameEnvironment(this.#context.environment, run.environment);
    if (
      !run.signal.aborted &&
      !this.#closed &&
      !this.#context.voiceCall &&
      this.#needsWarmConfigCheck
    ) {
      await this.#reloadIfConfigDrifted();
    }
    const initialContext = initialContinuationContextPrompt(this.#context);
    const overrides = turnOverrides(this.#context, this.#summary);
    const first = run.inputs[0];
    const manualCompact =
      run.inputs.length === 1 &&
      first?.author.kind === "human" &&
      first.content.length === 1 &&
      first.content[0]?.type === "text" &&
      first.content[0].text.trim().toLowerCase() === "/compact";
    const additionalContext = await this.#buildAdditionalContext();
    // The one request both measured for image budgeting and sent.
    const turnStart = (input: readonly JsonObject[]): JsonObject => ({
      ...overrides,
      ...(additionalContext ? { additionalContext } : {}),
      input: initialContext
        ? slashInput(first)
          ? [...input, { text: initialContext, text_elements: [], type: "text" }]
          : [{ text: initialContext, text_elements: [], type: "text" }, ...input]
        : [...input],
      threadId: this.#requireCodexThreadId(),
    });
    const input = this.#context.voiceCall
      ? []
      : await inputsToCodexInput(run.inputs, run, run.attachments, {
          transport: this.#transport,
          skills: this.#skills,
          method: "turn/start",
          params: turnStart,
        });
    const active: ActiveTurn = {
      manualCompact,
      capacityRetries: 0,
      lateRetries: 0,
      promptRecorded: false,
      modelOutput: false,
      childResults: [],
      answered: false,
      imageGenerations: new Map(),
      finishedImageGenerations: new Set(),
      childTurns: new Map(),
      children: new Map(),
      root: "executing",
      rootStart: undefined,
      completion: new Deferred<void>(),
      idReady: new Deferred<void>(),
      nodes: new SubagentNodes((event) => this.#publish(event)),
      nodeTokens: new Map(),
      interruptRequested: run.signal.aborted,
      turnStartInFlight: false,
      providerTurnOpen: false,
      requestedBy: run.requestedBy,
      retry: new ProviderRetryTracker({
        publish: (event) => this.#publish(event),
        onBudgetExceeded: (record) => this.#failStalledRetry(active, record),
        ...(this.#retryBudgetMs !== undefined ? { budgetMs: this.#retryBudgetMs } : {}),
        log: this.#log,
        logContext: { harness: "codex", runId: run.runId },
        secrets: engineDiagnosticSecrets(this.#context.environment, 4),
      }),
      runId: run.runId,
      runningCommands: new Map(),
      started: false,
      terminal: false,
      tokens: undefined,
      toolLifetime: new AbortController(),
      turns: new Map(),
    };
    this.#activeTurn = active;
    const abort = () => {
      active.interruptRequested = true;
      active.retry.dispose();
      this.#cancelImageGenerations(active);
      active.toolLifetime.abort(run.signal.reason ?? new Error("Codex turn interrupted"));
      if (this.#context.voiceCall) this.#context.voiceCall.end();
      else void this.#interruptActive(active);
    };
    if (!run.signal.aborted) run.signal.addEventListener("abort", abort, { once: true });

    try {
      if (run.signal.aborted || this.#closed) {
        this.#publishTerminal(active, "interrupted");
        return;
      }
      if (this.#context.voiceCall) {
        await this.#executeVoice(active, run);
        return;
      }
      if (manualCompact) {
        this.#ensureRunStarted(active);
        this.#compaction(active, "running");
        await this.#requireClient().request("thread/compact/start", {
          threadId: this.#requireCodexThreadId(),
        });
        await active.completion.promise;
        return;
      }
      active.turnStartInFlight = true;
      let result: JsonObject;
      try {
        result = requireObject(
          await this.#requireClient().request("turn/start", turnStart(input)),
          "turn/start result",
        );
      } finally {
        active.turnStartInFlight = false;
      }
      const turnResult = requireObject(result.turn, "turn/start result.turn");
      this.#setActiveTurnId(active, requireString(turnResult.id, "turn/start result.turn.id"));
      this.#ensureRunStarted(active);
      if (active.interruptRequested) void this.#interruptActive(active);
      await active.completion.promise;
    } catch (error) {
      if (!active.terminal) {
        if (run.signal.aborted || this.#closed) this.#publishTerminal(active, "interrupted");
        else this.#publishFailure(active, toHarnessError(error, "Codex turn failed"));
      }
    } finally {
      active.turnStartInFlight = false;
      active.idReady.resolve();
      active.retry.dispose();
      active.runningCommands.clear();
      this.#needsWarmConfigCheck = true;
      run.signal.removeEventListener("abort", abort);
      if (active.stalledCleanup) await active.stalledCleanup;
      if (this.#activeTurn === active) this.#activeTurn = undefined;
    }
  }

  readonly #skills = () => codexSkills(this.#requireClient(), this.#context.workspacePath);

  /** Voice calls carry their instructions in startup developer instructions instead. */
  async #buildAdditionalContext(): Promise<JsonObject | undefined> {
    if (this.#context.voiceCall) return undefined;
    const families: Record<string, string> = {
      opensteer_computers: this.#context.machineAccessNotice,
      opensteer_current_instructions: [
        "Current Opensteer and task instructions for this Run follow. They replace their counterparts from earlier Runs.",
        this.#context.platformGuide,
        this.#context.instructions?.trim()
          ? this.#context.instructions
          : "(There are no current task instructions.)",
        durableHistoryWindowNotice(this.#context),
      ]
        .filter(Boolean)
        .join("\n\n"),
    };
    const catalog = await renderHarnessSkillCatalog(this.#context.skills);
    if (catalog) families.opensteer_skills = catalog;
    this.#additionalContextBuilder ??= CodexAdditionalContext.open(
      join(this.#context.threadStateDirectory, "codex-context-keys.json"),
      this.#resumedConversation ? legacyCodexContextKeys : [],
    );
    this.#additionalContext = await (await this.#additionalContextBuilder).build(families);
    return this.#additionalContext;
  }

  #restoreAdditionalContext(): void {
    if (!this.#contextCompacted) return;
    this.#contextCompacted = false;
    const entries = this.#additionalContext;
    // Injection during a turn triggers another sample; queue it only after turn/completed.
    this.#contextRestore = this.#contextRestore.then(async () => {
      await this.#requireClient().request("thread/inject_items", {
        threadId: this.#requireCodexThreadId(),
        items: Object.entries(entries).map(([key, entry]) => ({
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: `<${key}>${entry.value}</${key}>` }],
        })),
      });
    });
    void this.#contextRestore.catch((error: unknown) =>
      this.#handleConnectionFailure(toHarnessError(error, "Codex context restoration failed")),
    );
  }

  #voiceFinal = "";
  // A model can omit the phase. Only its last answer, with no later
  // work in the same turn, is a candidate for speech at turn completion.
  #voiceUnphased = "";
  readonly #voiceMessageIds = new Set<string>();

  #resetVoiceReply(): void {
    this.#voiceFinal = "";
    this.#voiceUnphased = "";
    this.#voiceMessageIds.clear();
  }

  /** Context for the agent's next turn, waiting out the one running now. */
  readonly #voiceNotes: string[] = [];
  readonly #voiceSdp = new Deferred<void>();
  /**
   * What a voice turn has streamed and not yet completed. A call's turns end
   * without ending its Run, which is what normally clears open streams, so
   * each turn settles its own.
   */
  readonly #voiceOpen = {
    text: "",
    reasoning: new Map<string, string>(),
    tools: new Set<string>(),
  };

  #trackVoiceStream(event: HarnessEvent): void {
    const open = this.#voiceOpen;
    if (event.type === "assistant.delta") open.text += event.data.text;
    else if (event.type === "assistant.message") open.text = "";
    else if (event.type === "reasoning.delta")
      open.reasoning.set(
        event.data.blockId,
        (open.reasoning.get(event.data.blockId) ?? "") + event.data.text,
      );
    else if (event.type === "reasoning.completed") open.reasoning.delete(event.data.blockId);
    else if (event.type === "tool.started") open.tools.add(event.data.callId);
    else if (event.type === "tool.completed") open.tools.delete(event.data.callId);
  }

  /** Completes what a voice turn left open, so the next turn starts clean and nothing looks running. */
  #settleVoiceTurn(): void {
    const { text, reasoning, tools } = this.#voiceOpen;
    if (text.trim())
      this.#publish({
        data: { content: [{ text, type: "text" }], messageId: createId("message") },
        type: "assistant.message",
      });
    for (const [blockId, partial] of reasoning)
      if (partial.trim())
        this.#publish({ data: { blockId, text: partial }, type: "reasoning.completed" });
    for (const callId of tools)
      this.#publish({
        data: {
          callId,
          isError: true,
          outcome: "cancelled",
          output: normalizeToolOutput("The turn ended before this finished."),
        },
        type: "tool.completed",
      });
    this.#voiceOpen.text = "";
    reasoning.clear();
    tools.clear();
  }

  /** Codex samples again for anything injected into a running turn, so notes go in between turns. */
  async #deliverVoiceNotes(): Promise<void> {
    const notes = this.#voiceNotes.splice(0);
    if (notes.length === 0) return;
    await this.#requireClient().request("thread/inject_items", {
      threadId: this.#requireCodexThreadId(),
      items: notes.map((text) => ({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      })),
    });
  }

  async #executeVoice(active: ActiveTurn, run: HarnessRunInput): Promise<void> {
    const { signal } = run;
    const call = this.#context.voiceCall!;
    const client = this.#requireClient();
    const threadId = this.#requireCodexThreadId();
    const abort = () => call.end();
    signal.addEventListener("abort", abort, { once: true });
    try {
      call.connect({
        speak: async (text) => {
          await client.request("thread/realtime/appendSpeech", { threadId, text });
        },
        note: async (text) => {
          this.#voiceNotes.push(text);
          if (!active.providerTurnId) await this.#deliverVoiceNotes();
        },
      });
      this.#ensureRunStarted(active);
      active.root = "idle";
      // Before realtime starts, so no turn is running to lose its spoken reply.
      const seed = run.inputs.find(isVoiceCallSeed);
      await client.request("thread/inject_items", {
        threadId,
        items: [
          {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: [harnessThreadContextPrompt(run.context), seed && harnessSentLine(seed)]
                  .filter(Boolean)
                  .join("\n"),
              },
            ],
          },
        ],
      });
      await startRealtime(client, threadId, call, this.#transport.startupTimeoutMs);
      await withTimeout(this.#voiceSdp.promise, this.#transport.startupTimeoutMs, {
        signal: call.signal,
        timeoutError: () => new Error("Voice answer did not arrive"),
      });
      // What was already waiting for the Thread when the call began.
      for (const input of run.inputs)
        if (!isVoiceCallSeed(input))
          await this.steer({ input, ...(run.attachments ? { attachments: run.attachments } : {}) });
      await Promise.race([
        active.completion.promise,
        new Promise<void>((resolve) => {
          if (call.signal.aborted) resolve();
          else call.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
      call.end();
      await this.stop();
    }
  }

  async stopNode(nodeId: ExecutionNodeId): Promise<void> {
    const active = this.#activeTurn;
    const threadId = active?.nodes.keyForNode(nodeId);
    if (!active || active.terminal || active.interruptRequested || !threadId)
      throw new OpensteerError({
        code: "conflict",
        message: "Codex has no running child turn for this subagent",
      });
    const turnId = active.childTurns.get(threadId);
    if (turnId) {
      const request = this.#interruptTurnOnce(this.#requireClient(), threadId, turnId);
      if (request) await request;
      return;
    }
    // The subagent node is live (`node.started` emitted from `subAgentActivity`),
    // but its child `turn/started` has not arrived yet: remember Stop and interrupt
    // the child turn as soon as it starts.
    const context = active.children.get(threadId);
    if (!context || context.completedTurns.size > 0 || active.nodes.nodeId(threadId) !== nodeId)
      throw new OpensteerError({
        code: "conflict",
        message: "Codex has no running child turn for this subagent",
      });
    context.stopRequested = true;
    context.stopDeferred ??= Promise.withResolvers<void>();
    context.stopDeferred.promise.catch(() => undefined);
    await withTimeout(
      Promise.race([context.stopDeferred.promise, active.completion.promise]),
      this.#transport.requestTimeoutMs,
      {
        timeoutError: () =>
          new OpensteerError({
            code: "timeout",
            message: "Codex child turn did not start before subagent stop timed out",
            retryable: true,
          }),
      },
    );
  }

  async interrupt(): Promise<void> {
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    active.interruptRequested = true;
    active.retry.dispose();
    this.#cancelImageGenerations(active);
    active.toolLifetime.abort(new Error("Codex turn interrupted"));
    if (this.#context.voiceCall) {
      this.#context.voiceCall.end();
      return;
    }
    await this.#interruptActive(active);
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const active = this.#activeTurn;
    if (!active) throw steerConflict();
    // A call's Run sits between turns until someone speaks, so no turn is owed here.
    if (!this.#context.voiceCall)
      await Promise.race([active.idReady.promise, active.completion.promise]);
    // A message arriving while the root starts a turn joins that turn once it has.
    if (active.root === "starting") await active.rootStart?.promise;
    if (active.manualCompact) throw steerConflict();
    if (this.#closed || active.terminal || active.interruptRequested) throw steerConflict();
    if (active.retryPending) throw steerConflict();
    if (active.root === "idle") {
      await this.#startFollowUpTurn(active, input);
      return;
    }
    const expectedTurnId = active.providerTurnId;
    if (!expectedTurnId) throw steerConflict();
    const threadId = this.#requireCodexThreadId();
    const turnSteer = (steered: readonly JsonObject[]): JsonObject => ({
      expectedTurnId,
      input: [...steered],
      threadId,
    });
    // Preparing images sends nothing, so a failure here is a definite refusal.
    const steered = await inputsToCodexInput([input.input], null, input.attachments, {
      transport: this.#transport,
      skills: this.#skills,
      method: "turn/steer",
      params: turnSteer,
    });
    if (this.#closed || active.terminal || active.interruptRequested) throw steerConflict();
    const client = this.#requireClient();
    try {
      await client.request("turn/steer", turnSteer(steered));
    } catch (error) {
      throw toSteerError(error);
    }
  }

  /**
   * A message steered in while the root is between turns and its children run
   * on: the root takes it as a new turn of the same Run.
   */
  async #startFollowUpTurn(
    active: ActiveTurn,
    input: HarnessSteerInput | readonly JsonObject[],
  ): Promise<void> {
    await this.#contextRestore;
    const additionalContext = await this.#buildAdditionalContext();
    const threadId = this.#requireCodexThreadId();
    const turnStart = (steered: readonly JsonObject[]): JsonObject => ({
      ...turnOverrides(this.#context, this.#summary),
      ...(additionalContext ? { additionalContext } : {}),
      input: [...steered],
      threadId,
    });
    const steered = !("input" in input)
      ? input
      : await inputsToCodexInput([input.input], null, input.attachments, {
          transport: this.#transport,
          skills: this.#skills,
          method: "turn/start",
          params: turnStart,
        });
    if (this.#closed || active.terminal || active.interruptRequested || active.root !== "idle") {
      throw steerConflict();
    }
    active.root = "starting";
    delete active.retryPending;
    active.childResults = [];
    delete active.latestError;
    delete active.discoveryFlushed;
    delete active.terminalsReconciled;
    delete active.stopReason;
    if (steered.length) {
      active.promptRecorded = false;
      active.modelOutput = false;
      active.capacityRetries = 0;
      active.lateRetries = 0;
    }
    const started = new Deferred<void>();
    active.rootStart = started;
    try {
      const result = requireObject(
        await this.#requireClient().request("turn/start", turnStart(steered)),
        "turn/start result",
      );
      const turn = requireObject(result.turn, "turn/start result.turn");
      this.#beginFollowUpTurn(active, requireString(turn.id, "turn/start result.turn.id"));
    } catch (error) {
      // No turn started: the Run is where it was, and may have finished meanwhile.
      if (active.root === "starting") {
        active.root = "idle";
        if ("input" in input) this.#settleIfDone(active);
      }
      throw "input" in input ? toSteerError(error) : error;
    } finally {
      started.resolve();
    }
  }

  /** The root's new turn started, announced or answered, whichever came first. */
  #beginFollowUpTurn(active: ActiveTurn, turnId: string): void {
    const rootThreadId = this.#requireCodexThreadId();
    if (this.#closed || active.interruptRequested) {
      this.#noteOpenTurn(rootThreadId, turnId);
    }
    if (active.root !== "starting" || active.terminal) return;
    active.root = "executing";
    active.providerTurnId = turnId;
    active.providerTurnOpen = true;
    this.#noteOpenTurn(rootThreadId, turnId);
    this.#ownTurn(active, rootThreadId, turnId);
    active.rootStart?.resolve();
    this.#publish({ data: { phase: "turn" }, type: "run.phase" });
  }

  /** Ends the Run once its agent is between turns and none of its children runs. */
  #settleIfDone(active: ActiveTurn): void {
    if (
      this.#context.voiceCall ||
      active.terminal ||
      active.resolvingFailure ||
      active.root !== "idle" ||
      active.retryPending ||
      active.awaitingDiscovery ||
      active.reconcilingTerminals ||
      hasChildWork(active) ||
      active.imageGenerations.size > 0
    )
      return;
    if (
      !active.interruptRequested &&
      ((!active.discoveryFlushed && this.#server?.hasPendingDiscoveries) ||
        (!active.terminalsReconciled &&
          active.runningCommands.size > 0 &&
          this.#server?.backgroundTerminalsListSupported))
    ) {
      this.#finalizeCompletedTurn(active);
      return;
    }
    if (active.childResults.length && !active.interruptRequested) {
      const text =
        "The subagents you left running have finished. Report their results to the user.\n" +
        active.childResults.join("\n").slice(-16000);
      this.#continueRoot(active, [{ type: "text", text, text_elements: [] }]);
      return;
    }
    this.#publishTerminal(active, active.interruptRequested ? "interrupted" : "completed");
  }

  rebind(context: HarnessSessionContext): void {
    if (this.#context.voiceCall || context.voiceCall)
      throw new Error("A voice call cannot reuse a session.");
    if (this.#activeTurn) throw new Error("A Codex session cannot be rebound during a Run");
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    this.#context = context;
    if (context.signal.aborted) void this.stop();
    else context.signal.addEventListener("abort", this.#abortListener, { once: true });
    this.#server?.addRedactions([
      context.agentTools.token,
      ...Object.values(context.commandEnvironment),
    ]);
    // Any command environment, MCP, or Codex config drift is detected via
    // `config/read` before the next turn and cleanly unloaded + resumed.
    this.#needsWarmConfigCheck = true;
  }

  async releaseForReuse(): Promise<boolean> {
    try {
      await this.#contextRestore;
    } catch {
      return false;
    }
    this.#childThreads.clear();
    return (
      !this.#closed &&
      !this.#publisher.unusable &&
      !this.#activeTurn &&
      !this.#sessionApprovalGranted &&
      !this.#pendingRequests.size &&
      !this.#openTurns.size &&
      this.#server?.usable === true
    );
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    this.#assertUsable();
    const pending = this.#pendingRequests.get(requestId);
    if (!pending) {
      throw new OpensteerError({ code: "not_found", message: "Codex Request not found" });
    }
    if (pending.type === "approval") {
      if (response.kind !== "choice" || !pending.responses.has(response.optionId)) {
        throw invalidCodexRequestResponse();
      }
      const denialNote =
        response.optionId === "reject" || response.optionId === "cancel"
          ? boundedDenialNote(response.text, {
              maximumBytes: codexDenialNoteMaxBytes,
              tooLong: invalidCodexRequestResponse,
            })
          : undefined;
      if (denialNote) await this.#steerDenialNote(pending.kind, denialNote);
      if (response.optionId === "allow-run") this.#sessionApprovalGranted = true;
      await this.#respondToPendingRequest(
        requestId,
        pending.providerKey,
        pending.id,
        pending.responses.get(response.optionId),
      );
      return;
    }
    if (pending.type === "elicitation-form") {
      if (response.kind !== "form") throw invalidCodexRequestResponse();
      const parsed = RequestFormAnswersSchema.parse(response.answers);
      const content = coerceMcpElicitationFormContent(pending.fields, parsed);
      await this.#respondToPendingRequest(requestId, pending.providerKey, pending.id, {
        _meta: null,
        action: "accept",
        content,
      });
      return;
    }
    if (response.kind !== "form") throw invalidCodexRequestResponse();
    const parsed = RequestFormAnswersSchema.parse(response.answers);
    validateAnswers(pending.questionIds, parsed);
    await this.#respondToPendingRequest(requestId, pending.providerKey, pending.id, {
      answers: Object.fromEntries(
        Object.entries(parsed).map(([questionId, values]) => [questionId, { answers: values }]),
      ),
    });
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop(true);
    return this.#stopPromise;
  }

  async #initialize(mode: SessionMode): Promise<void> {
    const server = await abortable(
      this.#acquire(this.#processLifetime.signal),
      this.#context.signal,
    );
    this.#assertOpening();
    this.#server = server;
    server.attach(this, [
      this.#context.agentTools.token,
      ...Object.values(this.#context.commandEnvironment),
    ]);
    await this.#loadThread(server, mode);
  }

  async #loadThread(server: CodexAppServer, mode: SessionMode) {
    const client = server.client;
    const {
      config: runtimeConfig,
      summary,
      configDigest,
      developerInstructions,
    } = await codexThreadRuntimeConfig(client, this.#context, this.#transport.startupTimeoutMs);
    this.#summary = summary;
    this.#assertOpening();
    const resume = mode.type === "resume";
    const prior = resume ? validateProviderReference(mode.reference) : undefined;
    const method = resume ? "thread/resume" : "thread/start";
    // A call starts no turns to carry Opensteer's context, so it goes in the
    // thread's developer instructions, which replace the configured ones: the
    // person's own come first.
    const callInstructions = this.#context.voiceCall
      ? [
          developerInstructions,
          this.#context.platformGuide,
          this.#context.instructions,
          durableHistoryWindowNotice(this.#context),
          this.#context.machineAccessNotice,
          await renderHarnessSkillCatalog(this.#context.skills),
        ]
          .filter(Boolean)
          .join("\n\n")
      : "";
    const params = {
      ...threadStartupOptions(this.#context),
      ...(callInstructions ? { developerInstructions: callInstructions } : {}),
      config: this.#context.voiceCall
        ? {
            ...runtimeConfig,
            // Realtime starts turns itself, so turn/start overrides never run.
            model_reasoning_effort:
              this.#context.modelSelection.options[codexEffortOptionId] ?? null,
            service_tier: this.#context.modelSelection.options[codexSpeedOptionId] ?? null,
            sandbox_mode:
              this.#context.accessMode === "full-access"
                ? "danger-full-access"
                : this.#context.accessMode === "approval-required"
                  ? "read-only"
                  : "workspace-write",
            sandbox_workspace_write: {
              writable_roots: [...this.#context.writableRoots],
              network_access: false,
              exclude_tmpdir_env_var: false,
              exclude_slash_tmp: false,
            },
          }
        : runtimeConfig,
      // The provider owns its compacted context; attachment must not serialize
      // the historical transcript back into the Runner's bounded transport.
      ...(resume && prior ? { excludeTurns: true, threadId: prior } : { serviceName: "opensteer" }),
    };
    // What arrives for the conversation before its load answers waits for it.
    if (prior) server.claim(prior, this);
    // A stopped session waited for its conversation to close, or ended the
    // process: this load takes this Run's configuration.
    const fork = !resume && this.#context.nativeFork;
    let forked;
    if (fork) {
      const answer = await client
        .request("thread/fork", {
          ...params,
          threadId: fork.reference,
          lastTurnId: fork.turnId,
          excludeTurns: false,
        })
        .catch(() => undefined);
      // Older servers can silently ignore lastTurnId. Never start a turn on an unverified copy.
      if (
        isRecord(answer) &&
        isRecord(answer.thread) &&
        typeof answer.thread.id === "string" &&
        answer.thread.id !== fork.reference
      ) {
        const turns = answer.thread.turns;
        const last = Array.isArray(turns) ? turns.at(-1) : undefined;
        if (isRecord(last) && last.id === fork.turnId) {
          forked = answer;
          this.#context = { ...this.#context, initialContext: null };
        } else {
          await client.request("thread/unsubscribe", { threadId: answer.thread.id });
        }
      }
      this.#assertOpening();
    }
    const rawResult =
      resume && prior
        ? await this.#resumeNativeThread(server, client, prior, params)
        : (forked ?? (await client.request("thread/start", params)));
    const result = requireObject(rawResult, `${method} result`);
    const thread = requireObject(result.thread, `${method} result.thread`);
    const reference = validateProviderReference(
      requireString(thread.id, `${method} result.thread.id`),
    );
    if (resume && prior && reference !== prior) {
      throw protocolError(
        `Codex thread/resume returned ${reference} while Opensteer requested ${prior}`,
      );
    }
    server.clearUnloadWaiter(reference);
    this.#codexThreadId = reference;
    this.#resumedConversation = resume || !!forked;
    if (this.#closed) {
      // Stopped while Codex was loading it: wait for any in-flight stop, then
      // ensure nothing this load brought in stays loaded.
      try {
        await this.#stopPromise;
        server.claim(reference, this);
        await this.#unload(server, undefined);
      } catch (stopError) {
        throw new HarnessStopUnprovenError(
          "Codex session could not be proven stopped during startup",
          {
            cause: stopError,
            retireEngine: !server.dedicated ? (reason) => this.retireEngine(reason) : undefined,
          },
        );
      } finally {
        server.detach(this);
      }
      this.#assertOpening();
    }
    server.claim(reference, this);
    await assertOpensteerMcpServers(
      client,
      reference,
      this.#context,
      this.#transport.startupTimeoutMs,
    );
    this.#assertOpening();
    if (resume) {
      await this.#reconcileBackgroundTerminalsOnResume(server, reference);
      this.#assertOpening();
    }
    this.#loadedThreadState = {
      configDigest,
      threadIdentity: codexThreadIdentity(this.#context),
    };
    this.#needsWarmConfigCheck = false;
    // Publish the reference only once thread startup & MCP verification complete.
    this.#providerSessionReference = reference;
  }

  /**
   * Mirrors T3 Code's `resumeNativeThread` state machine:
   * - `"archived"` -> auto-calls `thread/unarchive` and retries `thread/resume`.
   * - `"is closing"` -> awaits `thread/closed` (up to 10s) and retries `thread/resume`.
   * - `"already has an active writer"` -> throws a retryable `conflict` (never `harness_session_broken`).
   * - Explicit missing/corrupt rollout or thread-not-found -> throws `harness_session_broken`.
   * - Any other RPC error propagates as-is rather than destroying a healthy thread.
   */
  async #resumeNativeThread(
    server: CodexAppServer,
    client: CodexStdioClient,
    prior: string,
    params: JsonObject,
  ): Promise<unknown> {
    let unarchived = false;
    let waitedClosing = false;
    for (;;) {
      const closeWatcher = server.watchThreadClosed(prior);
      try {
        return await client.request("thread/resume", params);
      } catch (error) {
        if (!unarchived && isCodexResumeArchivedError(error)) {
          unarchived = true;
          closeWatcher.dispose();
          this.#log?.("info", "codex.resume.unarchive", { threadId: prior });
          this.protocolLogger.logMeta("resume_unarchive", { threadId: prior });
          try {
            await client.request("thread/unarchive", { threadId: prior });
          } catch (unarchiveError) {
            throw classifyCodexResumeError(unarchiveError);
          }
          this.#assertOpening();
          continue;
        }
        if (!waitedClosing && isCodexResumeClosingError(error)) {
          waitedClosing = true;
          this.#log?.("info", "codex.resume.wait-closing", { threadId: prior });
          this.protocolLogger.logMeta("resume_wait_closing", { threadId: prior });
          try {
            await closeWatcher.wait(this.#threadCloseMaxMs, this.#context.signal);
          } finally {
            closeWatcher.dispose();
          }
          this.#assertOpening();
          continue;
        }
        closeWatcher.dispose();
        throw classifyCodexResumeError(error);
      } finally {
        closeWatcher.dispose();
      }
    }
  }

  /**
   * Detects warm config or environment drift via `config/read` before starting
   * a subsequent turn on a loaded conversation, and cleanly unloads + resumes
   * the thread instead of failing fatally.
   */
  async #reloadIfConfigDrifted(): Promise<void> {
    const server = this.#server;
    const threadId = this.#codexThreadId;
    const loaded = this.#loadedThreadState;
    if (!server || !threadId || !loaded) {
      this.#needsWarmConfigCheck = false;
      return;
    }
    const client = server.client;
    let currentDigest: string | undefined;
    try {
      const configRead = requireObject(
        await client.request(
          "config/read",
          { cwd: this.#context.workspacePath, includeLayers: false },
          this.#transport.startupTimeoutMs,
        ),
        "config/read result",
      );
      currentDigest = codexConfigDriftDigest(
        requireObject(configRead.config, "config/read result.config"),
      );
    } catch (error) {
      this.#log?.("warn", "codex.warm.config-read-failed", {
        detail: client.redactDiagnostic(error instanceof Error ? error.message : String(error)),
        threadId,
      });
    }
    const identityDrifted = codexThreadIdentity(this.#context) !== loaded.threadIdentity;
    const configDrifted = currentDigest !== undefined && currentDigest !== loaded.configDigest;
    if (!identityDrifted && !configDrifted) {
      this.#needsWarmConfigCheck = false;
      return;
    }
    this.#log?.("info", "codex.warm.config-drift-reload", {
      configDrifted,
      identityDrifted,
      threadId,
    });
    this.protocolLogger.logMeta("config_drift_reload", {
      configDrifted,
      identityDrifted,
      threadId,
    });
    const closeTimeoutMs = Math.min(this.#threadCloseMaxMs, this.#transport.requestTimeoutMs);
    const unloaded = await server.unload(threadId, this, closeTimeoutMs);
    if (!unloaded) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Codex did not close the conversation before reloading updated configuration",
        retryable: true,
      });
    }
    for (const [id, command] of this.#background) {
      if (command.threadId !== threadId) continue;
      this.#background.delete(id);
      this.#context.onBackgroundWork?.({
        type: "ended",
        id,
        outcome: "failed",
        output: "Codex reloaded this conversation after its configuration changed.",
      });
    }
    await this.#loadThread(server, { reference: threadId, type: "resume" });
  }

  async #reconcileBackgroundTerminalsOnResume(
    server: CodexAppServer,
    threadId: string,
  ): Promise<void> {
    const terminals = await listCodexBackgroundTerminals(
      server,
      threadId,
      Math.min(10_000, this.#transport.startupTimeoutMs),
      this.#log,
    );
    if (terminals === undefined) return;
    if (terminals.length > 0) {
      this.protocolLogger.logMeta("background_terminals_reconciled", {
        count: terminals.length,
        threadId,
      });
    }
  }

  #assertOpening(): void {
    if (this.#closed || this.#context.signal.aborted) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Codex session was cancelled during startup",
      });
    }
  }

  /** Sends `turn/interrupt` at most once per `(threadId, turnId)` in a session. */
  #interruptTurnOnce(
    client: CodexStdioClient,
    threadId: string,
    turnId: string,
    timeoutMs?: number,
  ): Promise<unknown> | undefined {
    const key = `${threadId}\u0000${turnId}`;
    if (this.#interruptedTurns.has(key)) return undefined;
    this.#interruptedTurns.add(key);
    return timeoutMs === undefined
      ? client.request("turn/interrupt", { threadId, turnId })
      : client.request("turn/interrupt", { threadId, turnId }, timeoutMs);
  }

  /**
   * Level-triggered stop: records an open turn on `threadId` and, if Stop has
   * already begun, immediately interrupts it once and alerts any unload in flight.
   */
  #noteOpenTurn(threadId: string, turnId: string): void {
    this.#openTurns.set(threadId, turnId);
    if (!this.#closed && !this.#activeTurn?.interruptRequested) return;
    const client = this.#server?.client;
    if (client) {
      const timeoutMs = Math.min(this.#threadCloseMaxMs, this.#transport.requestTimeoutMs);
      void this.#interruptTurnOnce(client, threadId, turnId, timeoutMs)?.catch(() => undefined);
    }
    for (const listener of this.#lateTurnListeners) listener(threadId);
  }

  async #interruptActive(active: ActiveTurn): Promise<void> {
    if (active.terminal) return;
    active.interruptPromise ??= this.#performInterrupt(active);
    await active.interruptPromise;
  }

  async #performInterrupt(active: ActiveTurn): Promise<void> {
    await Promise.race([active.idReady.promise, active.completion.promise]);
    if (active.terminal || !active.providerTurnId) return;
    try {
      const client = this.#requireClient();
      // Codex interrupts only the thread it is asked to; children keep running
      // unless each is stopped too.
      const childRequests = [...active.childTurns].flatMap(([threadId, turnId]) => {
        const request = this.#interruptTurnOnce(client, threadId, turnId);
        return request ? [request] : [];
      });
      if (childRequests.length > 0) await Promise.allSettled(childRequests);
      active.childInterruptsDispatched = true;
      // A turn still starting is interrupted once it has an id to name.
      if (active.root === "starting") await active.rootStart?.promise;
      if (active.terminal) return;
      const rootIdle = (): boolean => active.root === "idle";
      // Between root turns only the children were running.
      if (rootIdle()) {
        this.#publishTerminal(active, "interrupted");
        return;
      }
      if (active.providerTurnOpen && active.providerTurnId) {
        const rootRequest = this.#interruptTurnOnce(
          client,
          this.#requireCodexThreadId(),
          active.providerTurnId,
        );
        if (rootRequest) await rootRequest;
      }
      if (active.terminal) return;
      // If the root turn completed after the idle check above while a child's
      // terminal event never arrived, settle as interrupted from what we know
      // instead of waiting out the request bound; `#unload` still requires
      // close proof for every child thread before the Run is proven stopped.
      if (rootIdle()) {
        this.#publishTerminal(active, "interrupted");
        return;
      }
      // On a shared server once stop is under way, `#unload` owns waiting for
      // close; on a dedicated server `#stop` calls us to wait for completion first.
      if (this.#closed && this.#server?.dedicated === false) return;
      await withTimeout(active.completion.promise, this.#transport.requestTimeoutMs, {
        timeoutError: () =>
          new OpensteerError({
            code: "timeout",
            message: "Codex did not complete an interrupted turn",
            retryable: true,
          }),
      });
    } catch (error) {
      // Once a stop is under way, an interrupt's failure or timeout decides
      // nothing: the unload's own evidence decides whether to retire the server.
      if (this.#closed || active.terminal) return;
      const failure = toHarnessError(error, "Failed to interrupt Codex turn");
      this.#publishFailure(active, failure);
      this.#publisher.latchUnusable(failure);
      this.#closeEventStream(failure);
      // Only the stop path may retire the shared server (when unload cannot close).
      await this.stop();
    }
  }

  async #stop(notifyOwner: boolean): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context.voiceCall?.end();
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    await this.#trackCancellation(this.#drainPendingRequests("run-ended"));
    await Promise.allSettled(this.#pendingCancellationResponses);
    const active = this.#activeTurn;
    const server = this.#server;
    // On the account's shared app-server a stopped turn ends with its
    // conversation: the unload below interrupts it and waits for Codex to say
    // the conversation closed, or retires the server and waits for it to
    // exit. Waiting for the turn to end first would hold the task for Codex's
    // whole request budget when the turn never ends.
    const closesConversation = server !== undefined && !server.dedicated;
    if (active && !active.terminal) {
      active.interruptRequested = true;
      active.retry.dispose();
      this.#cancelImageGenerations(active);
      active.toolLifetime.abort(new Error("Codex session stopped"));
      if (this.#context.voiceCall) {
        this.#context.voiceCall.end();
        const threadId = this.#requireCodexThreadId();
        await this.#server?.client
          .request("thread/realtime/stop", { threadId }, 1_000)
          .catch(() => undefined);
        if (active.providerTurnId)
          await this.#server?.client
            .request("turn/interrupt", { threadId, turnId: active.providerTurnId }, 1_000)
            .catch(() => undefined);
        this.#publishTerminal(active, "interrupted");
      } else if (!closesConversation) await this.#interruptActive(active).catch(() => undefined);
    }
    this.#respondingProviderRequests.clear();
    try {
      if (server?.dedicated) await server.close();
      else if (server) {
        try {
          await this.#unload(server, active);
        } catch (error) {
          await server.retire(
            toHarnessError(error, "Codex session stop failed, so its app-server was ended"),
            { othersInterrupted: true, initiator: this },
          );
        }
        // Its conversation closed, or its server is gone: the turn is over.
        if (active && !active.terminal) this.#publishTerminal(active, "interrupted");
      }
    } finally {
      server?.detach(this);
      this.#processLifetime.abort(new Error("Codex session stopped"));
      if (this.#context.voiceCall)
        await rm(this.#context.threadStateDirectory, { recursive: true, force: true });
      this.#closeEventStream();
      await this.protocolLogger.close().catch(() => undefined);
      if (notifyOwner && this.#providerSessionReference) this.#onClose(this);
    }
  }

  /**
   * Leaves nothing of this session on the shared app-server. Its turns are
   * stopped and its conversations unloaded, which is what ends their
   * commands' terminals and code-mode sessions. A conversation Codex does not
   * close cannot be proven stopped: the process ends, and the account's next
   * session starts on a new one.
   */
  async #unload(server: CodexAppServer, active: ActiveTurn | undefined): Promise<void> {
    // A server that failed is ended; its exit is what proves its conversations gone.
    if (server.failure) {
      await server.close();
      return;
    }
    const closeTimeoutMs = Math.min(this.#threadCloseMaxMs, this.#transport.requestTimeoutMs);
    const client = server.client;
    const root = this.#codexThreadId;
    // Codex does not close a thread with a turn in flight unless that turn was
    // asked to interrupt. If a turn/start reply is still outstanding, wait
    // boundedly for its id so it can be interrupted before thread/unsubscribe.
    if (active && !active.terminal) {
      if (active.turnStartInFlight && !active.providerTurnId) {
        await withTimeout(
          Promise.race([active.idReady.promise, active.completion.promise]),
          closeTimeoutMs,
          { timeoutError: () => new Error("Codex turn/start did not reply before unload") },
        ).catch(() => undefined);
      }
      if (active.root === "starting" && active.rootStart) {
        await withTimeout(
          Promise.race([active.rootStart.promise, active.completion.promise]),
          closeTimeoutMs,
          {
            timeoutError: () => new Error("Codex follow-up turn/start did not reply before unload"),
          },
        ).catch(() => undefined);
      }
    }
    const interruptBeforeUnsubscribe = (threadId: string) => {
      const openTurnId = this.#openTurns.get(threadId);
      if (openTurnId) {
        void this.#interruptTurnOnce(client, threadId, openTurnId, closeTimeoutMs)?.catch(
          () => undefined,
        );
      }
    };
    // What the router gave this session, its subagents however they were found
    // included, and any a parent lookup still in flight gives it meanwhile.
    // A thread whose first unload returned false before a late turn appeared is
    // retried once that turn is interrupted (still at most once per turn id).
    const closedThreads = new Set<string>();
    const unclosed = new Set<string>();
    const retryThreads = new Set<string>();
    const onLateTurn = (threadId: string) => {
      if (closedThreads.has(threadId)) return;
      retryThreads.add(threadId);
    };
    this.#lateTurnListeners.add(onLateTurn);
    try {
      for (let round = 0; round < 4; round += 1) {
        await server.discoveries();
        const owned = server
          .threadsOf(this)
          .filter(
            (threadId) =>
              !closedThreads.has(threadId) &&
              (!unclosed.has(threadId) || retryThreads.has(threadId)),
          );
        if (owned.length === 0) break;
        const ordered = [
          ...owned.filter((threadId) => threadId !== root),
          ...owned.filter((threadId) => threadId === root),
        ];
        await Promise.all(
          ordered.map(async (threadId) => {
            retryThreads.delete(threadId);
            // Send turn/interrupt ahead of thread/unsubscribe on the ordered pipe,
            // without waiting for turn/interrupt's reply.
            interruptBeforeUnsubscribe(threadId);
            const ok = await server.unload(threadId, this, closeTimeoutMs);
            if (ok) {
              closedThreads.add(threadId);
              unclosed.delete(threadId);
            } else {
              unclosed.add(threadId);
            }
          }),
        );
      }
    } finally {
      this.#lateTurnListeners.delete(onLateTurn);
    }
    // A conversation reads as closed once its server ended, which proves it
    // only once the process has exited.
    if (server.ended) {
      await server.close();
      return;
    }
    if (unclosed.size === 0 && server.threadsOf(this).length === 0) return;
    // The account's other conversations on it end with it: their turns were
    // cut short, not failed.
    await server.retire(
      new OpensteerError({
        code: "harness_error",
        message: "Codex did not close a stopped conversation, so its app-server was ended",
        retryable: true,
      }),
      { othersInterrupted: true, initiator: this },
    );
  }

  /** A frame of one of this session's conversations. A frame it cannot read ends only this session. */
  receive(message: CodexMethodMessage): void {
    try {
      this.#claimNamedChildren(message);
      this.#handleMethodMessage(message);
    } catch (error) {
      this.#unreadableFrame(message, error);
    }
  }

  /**
   * A subagent's conversation is this session's once one of its own names it:
   * what arrived of it before then follows the frame that named it.
   */
  #claimNamedChildren(message: CodexMethodMessage): void {
    const params = isRecord(message.params) ? message.params : undefined;
    const item = params && isRecord(params.item) ? params.item : undefined;
    if (!item) return;
    const named =
      item.type === "subAgentActivity"
        ? [item.agentThreadId]
        : item.type === "collabAgentToolCall"
          ? [
              ...(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []),
              item.newThreadId,
            ]
          : [];
    for (const threadId of named) {
      if (typeof threadId !== "string" || !threadId || threadId === this.#codexThreadId) continue;
      try {
        this.#server?.claim(threadId, this);
      } catch {
        // Another session's conversation is never this one's subagent.
      }
    }
  }

  serverFailed(
    error: OpensteerError,
    options?: { readonly interrupted?: boolean; readonly engineRetired?: boolean },
  ): void {
    this.#handleConnectionFailure(error, {
      interrupted: options?.interrupted === true,
      engineRetired: options?.engineRetired === true,
    });
  }

  requestTimedOut(error: OpensteerError): void {
    if (this.#closed) return;
    this.#handleConnectionFailure(error);
  }

  /**
   * A notification this session cannot read is dropped and
   * warned of once per kind. A request it cannot answer, or an unreadable
   * start or end of a turn or usage reading, leaves the Run unable to go on
   * truthfully: it fails, and the shared process and its other conversations do not.
   */
  #unreadableFrame(message: CodexMethodMessage, error: unknown): void {
    const failure = toHarnessError(error, `Codex sent an unreadable ${message.method}`);
    const kind = `${message.method}\u0000${failure.message}`;
    if (!this.#unreadable.has(kind) && this.#unreadable.size < 64) {
      this.#unreadable.add(kind);
      this.#log?.("warn", "codex.frame.unreadable", {
        detail:
          this.#server?.client.redactDiagnostic(failure.message) ??
          redactNetworkCredentials(
            failure.message,
            networkCredentialSecrets(this.#context.environment),
          ),
        method: message.method,
      });
    }
    if (message.id !== undefined) {
      void this.#server?.client
        .respondError(message.id, -32_602, "Opensteer could not read this request")
        .catch(() => undefined);
    } else if (!codexRunEndingNotifications.has(message.method)) return;
    this.#handleConnectionFailure(failure);
  }

  #handleMethodMessage(message: CodexMethodMessage): void {
    if (message.id !== undefined) {
      this.#handleServerRequest({ ...message, id: message.id });
      return;
    }
    this.#handleNotification(message);
  }

  #continueRoot(active: ActiveTurn, input: JsonObject[], after = 0): void {
    active.root = "idle";
    active.retryPending = true;
    void delay(after, undefined, { signal: active.toolLifetime.signal })
      .then(async () => {
        if (active.terminal || active.interruptRequested || this.#closed) return;
        await this.#startFollowUpTurn(active, input);
      })
      .catch((error: unknown) => {
        if (active.terminal || active.interruptRequested || this.#closed || active.root !== "idle")
          return;
        this.#resolveAndPublishFailure(
          active,
          toHarnessError(error, "Codex could not continue this reply"),
        );
      });
  }

  #retryFailure(active: ActiveTurn, code: string | undefined, message: string): boolean {
    if (active.manualCompact || active.interruptRequested || this.#closed) return false;
    const capacity = code === "serverOverloaded";
    if (!capacity) {
      if (
        code !== "other" ||
        !active.promptRecorded ||
        (active.lateRetries > 0 && !active.modelOutput)
      )
        return false;
      let body: unknown;
      try {
        body = JSON.parse(message);
      } catch {
        return false;
      }
      if (
        !isRecord(body) ||
        body.type !== "error" ||
        body.status !== 400 ||
        !isRecord(body.error) ||
        body.error.type !== "invalid_request_error" ||
        body.error.message !== "no active upstream websocket for response.interrupt"
      )
        return false;
    }
    const attempt = capacity ? ++active.capacityRetries : ++active.lateRetries;
    const maxAttempts = capacity ? 5 : 2;
    const retryDelayMs = Math.min(2000 * 2 ** (attempt - 1), 30000);
    if (attempt > maxAttempts || retryDelayMs >= active.retry.budgetMs) return false;
    if (!capacity) active.modelOutput = false;
    active.retry.noteRetry({ attempt, maxAttempts, code, message, retryDelayMs });
    this.#continueRoot(active, [], retryDelayMs);
    return true;
  }

  #reportCommand(command: RunningCommand): void {
    this.#context.onBackgroundWork?.({
      type: "running",
      kind: "command",
      id: command.itemId,
      callId: command.itemId,
      label: command.label,
      output: command.output,
    });
  }

  #backgroundFrame(method: string, params: JsonObject): boolean {
    if (!this.#background.size) return false;
    const item = isRecord(params.item) ? params.item : undefined;
    const id = optionalString(item?.id) ?? optionalString(params.itemId);
    const command = id ? this.#background.get(id) : undefined;
    if (!command || command.threadId !== params.threadId) return false;
    if (method === "item/commandExecution/outputDelta" && typeof params.delta === "string") {
      command.output = utf8Tail(command.output + params.delta, 4096);
      this.#reportCommand(command);
      return true;
    }
    if (method !== "item/completed" || item?.type !== "commandExecution") return false;
    this.#background.delete(command.itemId);
    const outcome =
      item.status === "declined" || item.status === "interrupted"
        ? "cancelled"
        : toolItemFailed(item) || (typeof item.exitCode === "number" && item.exitCode !== 0)
          ? "failed"
          : "completed";
    const output = utf8Tail(optionalString(item.aggregatedOutput) || command.output, 4096);
    const exit = typeof item.exitCode === "number" ? " (exit " + item.exitCode + ")" : "";
    this.#context.onBackgroundWork?.({
      type: "ended",
      id: command.itemId,
      outcome,
      output,
      ...(outcome !== "cancelled" && !this.#closed && !this.#activeTurn?.interruptRequested
        ? { wake: "Background command " + outcome + exit + ": " + command.label + "\n" + output }
        : {}),
    });
    return true;
  }

  #compaction(active: ActiveTurn, status: "running" | "created" | "failed" | "stopped") {
    if (status === "running" && active.compacting) return;
    active.compacting = status === "running";
    this.#publish({
      type: "run.compaction",
      data: { status, reason: active.manualCompact ? "manual" : "automatic" },
    });
  }

  #notice(name: string, text: string, isError = false, args: unknown = {}) {
    const callId = randomUUID();
    this.#publish({
      type: "tool.started",
      data: { callId, tool: { name, namespace: "codex" }, arguments: args },
    });
    this.#publish({
      type: "tool.completed",
      data: { callId, isError, output: normalizeToolOutput(text) },
    });
  }

  #transcriptFrame(method: string, params: JsonObject): boolean {
    const active = this.#activeTurn;
    if (
      !active ||
      active.terminal ||
      active.retryPending ||
      !params.turnId ||
      (active.providerTurnId && active.providerTurnId !== params.turnId)
    )
      return false;
    if (method === "item/started" || method === "item/completed") {
      const item = isRecord(params.item) ? params.item : undefined;
      if (item?.type === "userMessage") active.promptRecorded = true;
      if (item?.type === "agentMessage" || item?.type === "reasoning") active.modelOutput = true;
      if (item?.type === "contextCompaction") {
        this.#ensureRunStarted(active);
        if (method === "item/completed") this.#contextCompacted = true;
        this.#compaction(active, method === "item/started" ? "running" : "created");
        return true;
      }
    }
    if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
      const steps = params.plan
        .filter(isRecord)
        .flatMap((entry) =>
          typeof entry.step === "string"
            ? [{ step: entry.step, status: optionalString(entry.status) ?? "pending" }]
            : [],
        );
      if (steps.length)
        this.#notice(
          "update_plan",
          [
            optionalString(params.explanation),
            ...steps.map((entry) => entry.status + " — " + entry.step),
          ]
            .filter(Boolean)
            .join("\n"),
          false,
          { plan: steps },
        );
      return true;
    }
    if (method === "hook/completed" && isRecord(params.run) && Array.isArray(params.run.entries)) {
      const hook = params.run;
      for (const entry of params.run.entries) {
        if (!isRecord(entry) || typeof entry.text !== "string" || !entry.text.trim()) continue;
        const stopped = entry.kind === "stop" && hook.status === "stopped";
        if (!stopped && entry.kind !== "warning") continue;
        const text = (optionalString(hook.eventName) ?? "Codex") + " hook: " + entry.text.trim();
        if (stopped) active.stopReason = text;
        this.#notice("hook", text, stopped);
      }
      return true;
    }
    if (
      method === "item/autoApprovalReview/completed" &&
      isRecord(params.review) &&
      params.review.status === "denied" &&
      typeof params.review.rationale === "string"
    ) {
      this.#notice(
        "auto_review",
        "Auto-review denied this command: " + params.review.rationale,
        true,
        { targetItemId: params.targetItemId },
      );
      return true;
    }
    return false;
  }

  #handleNotification(message: CodexMethodMessage): void {
    const params = requireObject(message.params ?? {}, `${message.method} params`);
    if (this.#backgroundFrame(message.method, params)) return;
    if (message.method === "serverRequest/resolved") {
      const providerId = params.requestId;
      if (typeof providerId === "string" || typeof providerId === "number") {
        const providerKey = requestKey(providerId);
        if (this.#respondingProviderRequests.has(providerKey)) return;
        for (const [requestId, pending] of this.#pendingRequests) {
          if (pending.providerKey !== providerKey) continue;
          void this.#trackCancellation(
            this.#cancelPendingRequest(requestId, pending, "source-closed"),
          );
        }
      }
      return;
    }
    if (message.method === "thread/tokenUsage/updated") {
      const child =
        typeof params.threadId === "string"
          ? this.#activeTurn?.children.get(params.threadId)
          : undefined;
      if (child && (child.finishing || child.parentKey === undefined)) {
        child.pending.push({ method: message.method, params });
        return;
      }
      this.#countTokens(parseCodexTokenUsageUpdate(params));
      return;
    }
    if (!this.#isOwnThread(params)) {
      this.#handleChildNotification(message.method, params);
      return;
    }

    if (this.#transcriptFrame(message.method, params)) return;
    if (this.#context.voiceCall && message.method.startsWith("thread/realtime/")) {
      if (message.method === "thread/realtime/sdp") {
        const sdp = VoiceSdpSchema.safeParse(params.sdp);
        if (sdp.success) {
          this.#context.voiceCall.answer(sdp.data);
          this.#voiceSdp.resolve();
        } else this.#context.voiceCall.end();
      }
      if (message.method === "thread/realtime/transcript/done" && params.role === "user") {
        const text = optionalString(params.text)?.trim();
        if (text)
          this.#publish({
            data: { messageId: createId("message"), text: text.slice(0, 16_000) },
            type: "voice.heard",
          });
      }
      if (message.method === "thread/realtime/error" || message.method === "thread/realtime/closed")
        this.#context.voiceCall.end();
      return;
    }
    if (this.#context.voiceCall && this.#activeTurn) {
      const active = this.#activeTurn;
      const turnId = isRecord(params.turn)
        ? optionalString(params.turn.id)
        : optionalString(params.turnId);
      // A settled turn must not become active again when its answer is repeated.
      if (
        turnId &&
        turnId !== active.providerTurnId &&
        active.turns.get(this.#requireCodexThreadId())?.has(turnId) &&
        (message.method === "turn/started" ||
          message.method === "turn/completed" ||
          message.method === "item/agentMessage/delta" ||
          (isRecord(params.item) && params.item.type === "agentMessage"))
      )
        return;
    }
    switch (message.method) {
      case "turn/started": {
        const turn = requireObject(params.turn, "turn/started params.turn");
        const turnId = requireString(turn.id, "turn/started params.turn.id");
        const rootThreadId = this.#codexThreadId;
        if (rootThreadId && (this.#closed || !this.#activeTurn || this.#activeTurn.terminal)) {
          this.#noteOpenTurn(rootThreadId, turnId);
        }
        const active = this.#activeTurn;
        if (!active) return;
        if (this.#context.voiceCall) {
          if (active.providerTurnId === turnId) return;
          delete active.providerTurnId;
          active.answered = false;
          this.#resetVoiceReply();
          this.#reasoningPartIndexes.clear();
        }
        if (active.root === "starting") {
          this.#beginFollowUpTurn(active, turnId);
          break;
        }
        if (this.#context.voiceCall) active.root = "executing";
        this.#setActiveTurnId(active, turnId);
        this.#ensureRunStarted(active);
        break;
      }
      case "turn/completed":
        this.#handleTurnCompleted(params);
        break;
      case "error": {
        const active = this.#activeTurn;
        if (!active || active.terminal) return;
        const turnId = optionalString(params.turnId);
        if (turnId && active.providerTurnId && active.providerTurnId !== turnId) return;
        const error = isRecord(params.error) ? params.error : {};
        const rawMessage = optionalString(error.message) ?? "Codex provider error";
        const additionalDetails = optionalString(error.additionalDetails)?.trim();
        const detailMessage = additionalDetails || rawMessage;
        const codexErrorInfo = error.codexErrorInfo;
        if (params.willRetry !== true) {
          active.latestError = { message: detailMessage, codexErrorInfo };
          break;
        }
        const progress = parseCodexRetryProgress(rawMessage);
        this.#ensureRunStarted(active);
        active.retry.noteRetry({
          attempt: progress?.attempt ?? null,
          maxAttempts: progress?.maxAttempts ?? null,
          code: codexErrorVariant(codexErrorInfo) ?? null,
          message: detailMessage,
          ...(codexErrorInfo === undefined ? {} : { meta: { codexErrorInfo } }),
        });
        break;
      }
      case "item/agentMessage/delta": {
        if (!this.#isActiveTurn(params)) return;
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (delta.length > 0) this.#activeTurn?.retry.recover();
        this.#publish({ data: { text: delta }, type: "assistant.delta" });
        break;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        if (this.#isActiveTurn(params)) {
          if (typeof params.delta === "string" && params.delta.length > 0) {
            this.#activeTurn?.retry.recover();
          }
          this.#publishReasoningDelta(params);
        }
        break;
      case "item/reasoning/summaryPartAdded":
        // The paragraph break is derived from the delta indexes instead.
        break;
      case "item/started":
        if (this.#isActiveTurn(params)) {
          if (
            this.#context.voiceCall &&
            isRecord(params.item) &&
            params.item.type !== "agentMessage"
          )
            this.#voiceUnphased = "";
          if (
            isRecord(params.item) &&
            typeof params.item.type === "string" &&
            codexModelProgressStartItems.has(params.item.type)
          ) {
            this.#activeTurn?.retry.recover();
          }
          if (!isRecord(params.item) || params.item.type !== "imageGeneration")
            this.#continueAnsweredTurn();
          this.#noteSubagentActivity(params.item, this.#requireCodexThreadId());
          this.#publishToolStarted(params.item);
        }
        break;
      case "item/completed":
        if (this.#isActiveTurn(params)) {
          if (this.#context.voiceCall && isRecord(params.item)) {
            const { id, type } = params.item;
            if (type !== "agentMessage") this.#voiceUnphased = "";
            else if (typeof id === "string") {
              if (this.#voiceMessageIds.has(id)) return;
              this.#voiceMessageIds.add(id);
            }
          }
          if (
            isRecord(params.item) &&
            (params.item.type === "agentMessage" || params.item.type === "reasoning")
          ) {
            this.#activeTurn?.retry.recover();
          }

          if (!isRecord(params.item) || params.item.type !== "imageGeneration")
            this.#continueAnsweredTurn();
          this.#noteSubagentActivity(params.item, this.#requireCodexThreadId());
          this.#publishItemCompleted(params.item);
        }
        break;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        if (this.#isActiveTurn(params)) this.#publishToolDelta(params.itemId, params.delta);
        break;
      case "item/mcpToolCall/progress":
        if (this.#isActiveTurn(params)) this.#publishToolDelta(params.itemId, params.message);
        break;
      default:
        break;
    }
  }

  #childContext(threadId: string): CodexChildContext {
    const active = this.#activeTurn!;
    let context = active.children.get(threadId);
    if (!context) {
      context = {
        model: null,
        effort: null,
        title: null,
        pending: [],
        seen: new Set(),
        completedTurns: new Map(),
        ...this.#childParents.get(threadId),
      };
      active.children.set(threadId, context);
    }
    return context;
  }

  #ensureChild(threadId: string, nativeRef?: string): ExecutionNodeId {
    const active = this.#activeTurn!;
    const context = this.#childContext(threadId);
    const nodeId = active.nodes.ensure(threadId, {
      ...context,
      stopSupported: active.childTurns.has(threadId),
      ...(nativeRef ? { nativeRef } : {}),
      sessionRef: threadId,
    });
    active.nodes.update(threadId, context);
    for (const [key, child] of active.children) {
      if (child.parentKey === threadId) active.nodes.update(key, { parentKey: threadId });
    }
    return nodeId;
  }

  // Child selection lookup follows T3 Code's CodexAdapterV2 (MIT).
  #readChildSelection(threadId: string): void {
    const active = this.#activeTurn!;
    const context = this.#childContext(threadId);
    if (context.selection) return;
    const previousModel = context.model;
    const previousEffort = context.effort;
    context.selection = this.#requireClient()
      .request("thread/read", { threadId, includeTurns: false }, 5_000)
      .then((value) => {
        if (this.#activeTurn !== active || active.terminal) return;
        const result = requireObject(value, "child thread/read");
        const thread = requireObject(result.thread, "child thread/read thread");
        if (thread.id !== threadId) return;
        if (context.model === previousModel) context.model = optionalString(thread.model) ?? null;
        if (context.effort === previousEffort)
          context.effort = optionalString(thread.reasoningEffort) ?? null;
        active.nodes.update(threadId, context);
      })
      .catch(() => undefined)
      .finally(() => {
        delete context.selection;
      });
  }

  // A parent can receive the terminal activity (or a wait result) before the
  // child stream catches up. Settle the same invocation through the ordinary
  // child path so usage, retries, Stop and late child frames agree.
  #reportedChildEnd(
    childThreadId: string,
    status: "completed" | "failed" | "interrupted",
    reportedTurn?: string,
    result?: string,
  ): void {
    const active = this.#activeTurn;
    const context = active?.children.get(childThreadId);
    if (!active || active.terminal || !context) return;
    if (context.finishing) {
      // A follow-up start may be queued behind the previous completion. Keep
      // its parent's wait result in the same order as the child notifications.
      context.pending.push({
        method: "parentEnd",
        report: () => this.#reportedChildEnd(childThreadId, status, reportedTurn, result),
      });
      return;
    }
    if (
      !active.nodes.nodeId(childThreadId) ||
      (reportedTurn && context.completedTurns.has(reportedTurn))
    ) {
      const ended = reportedTurn ? context.completedTurns.get(reportedTurn) : context.lastEnd;
      if (ended && result) active.nodes.noteResult(ended, result);
      return;
    }
    const current = active.childTurns.get(childThreadId);
    if (reportedTurn && current && current !== reportedTurn) return;
    // After a resumption a wait snapshot may still describe the previous turn.
    // Ask Codex only for turn headers, never for the child's conversation.
    if (!reportedTurn && current && context.completedTurns.size > 0) {
      // Two successive waits can straddle completion. Each snapshot needs
      // its own check, even when the first check is still in flight.
      void this.#childTurnHeaders(childThreadId).then((headers) => {
        if (this.#activeTurn !== active || active.terminal) return;
        const turn = headers.find((t) => t.id === current);
        if (turn) this.#reportedChildEnd(childThreadId, turn.status, current, result);
      });
      return;
    }
    const id = reportedTurn ?? current;
    if (id && context.completedTurns.has(id)) return;
    if (!id) {
      if (context.completedTurns.size || context.unboundEnd) return;
      context.unboundEnd = true;
    }
    if (result) active.nodes.noteResult(childThreadId, result);
    this.#handleChildNotification("turn/completed", {
      threadId: childThreadId,
      turn: { ...(id ? { id } : {}), status },
    });
    if (!id) {
      // The parent finished a spawn before its child stream was attached.
      // Bind that completion before replaying any delayed starts or follow-ups.
      context.finishing = true;
      const parentTurns = active.turns.get(context.parentKey ?? this.#requireCodexThreadId());
      void this.#childTurnHeaders(childThreadId, parentTurns).then((headers) => {
        if (this.#activeTurn !== active || active.terminal) return;
        // Only the first invocation can be missing its start here. Even the
        // earliest queued frame may already belong to a finished follow-up.
        const ended = headers.at(-1)?.id;
        if (ended) {
          context.completedTurns.set(ended, context.lastEnd);
          delete context.unboundEnd;
          if (this.#openTurns.get(childThreadId) === ended) this.#openTurns.delete(childThreadId);
        }
        delete context.finishing;
        this.#replayChild(context);
        this.#settleIfDone(active);
      });
    }
  }

  async #childTurnHeaders(
    threadId: string,
    parentTurns?: ReadonlySet<string>,
  ): Promise<{ id: string; status: "completed" | "interrupted" | "failed" }[]> {
    try {
      const response = await this.#requireClient().request(
        "thread/turns/list",
        {
          threadId,
          sortDirection: "desc",
          limit: parentTurns ? childFramesHeldMax : 2,
          itemsView: "notLoaded",
        },
        2_000,
      );
      if (!isRecord(response) || !Array.isArray(response.data)) return [];
      // A fork may include the spawner's own turns before the child's first one.
      const data = response.data;
      const inherited = parentTurns
        ? data.findIndex((t) => isRecord(t) && typeof t.id === "string" && parentTurns.has(t.id))
        : -1;
      return (inherited < 0 ? data : data.slice(0, inherited)).flatMap((turn) => {
        if (!isRecord(turn) || typeof turn.id !== "string") return [];
        const status = turn.status;
        return status === "completed" || status === "failed" || status === "interrupted"
          ? [{ id: turn.id, status }]
          : [];
      });
    } catch {
      // Older app servers still deliver native turn/completed.
      return [];
    }
  }

  #noteSubagentActivity(value: unknown, spawningThreadId: string): void {
    const active = this.#activeTurn;
    const item = requireObject(value, "item params.item");
    if (!active || active.terminal) return;
    if (item.type === "collabAgentToolCall") {
      if (
        ["sendInput", "resumeAgent", "sendMessage", "followupTask"].includes(String(item.tool)) &&
        Array.isArray(item.receiverThreadIds)
      ) {
        for (const id of item.receiverThreadIds) {
          const child = typeof id === "string" && active.children.get(id);
          if (child) delete child.unboundEnd;
        }
      }
      if (!isRecord(item.agentsStates)) return;
      for (const [threadId, state] of Object.entries(item.agentsStates)) {
        if (!isRecord(state)) continue;
        const status = state.status;
        const result = optionalString(state.message);
        if (status === "completed" || status === "interrupted")
          this.#reportedChildEnd(threadId, status, undefined, result);
        else if (status === "errored")
          this.#reportedChildEnd(threadId, "failed", undefined, result);
        else if (status === "shutdown") this.#reportedChildEnd(threadId, "interrupted");
      }
      return;
    }
    if (item.type !== "subAgentActivity") return;
    const childThreadId = optionalString(item.agentThreadId);
    const activityId = optionalString(item.id);
    if (!childThreadId || !activityId || childThreadId === this.#codexThreadId) return;
    const context = this.#childContext(childThreadId);
    if (
      item.kind === "interacted" ||
      (item.kind === "started" && context.originCallId !== activityId)
    )
      delete context.unboundEnd;
    if (item.kind !== "started") {
      // A follow-up to a child whose spawn this process never saw, such as one
      // resumed after a restart: it proves the child, not who started it.
      this.#childThreads.add(childThreadId);
      try {
        this.#server?.claim(childThreadId, this);
      } catch {
        // Another session's conversation is never this one's subagent.
      }
      if (context.parentKey === undefined) this.#adoptChild(context);
      if (item.kind === "completed" || item.kind === "interrupted") {
        const prefix = `subagent-${item.kind}-`;
        const turn = activityId.startsWith(prefix) ? activityId.slice(prefix.length) : undefined;
        this.#reportedChildEnd(childThreadId, item.kind, turn);
      }
      return;
    }
    const first = context.originCallId === undefined;
    if (context.parentKey === undefined)
      context.parentKey = spawningThreadId === this.#codexThreadId ? null : spawningThreadId;
    context.title = codexAgentTitle(item.agentPath);
    this.#childParents.set(childThreadId, { parentKey: context.parentKey, title: context.title });
    context.originCallId ??= activityId;
    this.#childThreads.add(childThreadId);
    if (first) {
      this.#ensureChild(childThreadId, activityId);
      this.#readChildSelection(childThreadId);
    } else active.nodes.update(childThreadId, context);
    this.#replayChild(context);
  }

  #replayChild(context: CodexChildContext, replayed = true): void {
    // Keep the remaining frames visible to settlement until all have been processed.
    while (!context.finishing && context.pending.length > 0) {
      const frame = context.pending.shift()!;
      if ("report" in frame) frame.report();
      else this.#handleChildNotification(frame.method, frame.params, replayed);
    }
  }

  /** A child nothing named the spawner of belongs to the Run, never to a guessed parent. */
  #adoptChild(context: CodexChildContext): void {
    context.parentKey = null;
    this.#replayChild(context);
  }

  /**
   * A child agent's own thread. Its tools are the subagent's steps; its text is
   * its result, never the Run's message; its turn ending ends the node.
   */
  #handleChildNotification(method: string, params: JsonObject, replayed = false): void {
    const active = this.#activeTurn;
    const thread = params.thread ? requireObject(params.thread, "thread") : undefined;
    const childThreadId = optionalString(params.threadId) ?? optionalString(thread?.id);
    if (!childThreadId || childThreadId === this.#codexThreadId) return;
    const nativeTurn = params.turn
      ? optionalString(requireObject(params.turn, "turn").id)
      : undefined;
    const turnId = optionalString(params.turnId) ?? nativeTurn;
    const known = active?.children.get(childThreadId);
    if (method === "turn/started" && turnId && known?.completedTurns.has(turnId)) return;
    // Track child turns even after the active turn is terminal or cleared so a
    // late child turn/started during Stop is still interrupted once and unloaded.
    if (method === "turn/started" && turnId) {
      this.#childThreads.add(childThreadId);
      try {
        this.#server?.claim(childThreadId, this);
      } catch {
        // Another session's conversation is never this one's subagent.
      }
      this.#noteOpenTurn(childThreadId, turnId);
    } else if (method === "turn/completed" && turnId) {
      if (this.#openTurns.get(childThreadId) === turnId) this.#openTurns.delete(childThreadId);
    }
    if (!active || active.terminal) return;
    const context = this.#childContext(childThreadId);
    if (context.finishing) {
      context.pending.push({ method, params });
      return;
    }
    if (
      method === "thread/started" ||
      method === "thread/settings/updated" ||
      method === "model/rerouted"
    ) {
      const settings = params.threadSettings
        ? requireObject(params.threadSettings, "threadSettings")
        : thread;
      const model = optionalString(params.toModel) ?? optionalString(settings?.model);
      const effort = optionalString(settings?.effort) ?? optionalString(settings?.reasoningEffort);
      if (model) context.model = model;
      if (effort) context.effort = effort;
      active.nodes.update(childThreadId, context);
      return;
    }
    if (context.unboundEnd && method === "turn/completed" && nativeTurn) {
      context.completedTurns.set(nativeTurn, context.lastEnd);
      delete context.unboundEnd;
      return;
    }
    const ended = context.unboundEnd
      ? context.lastEnd
      : turnId
        ? context.completedTurns.get(turnId)
        : undefined;
    if (
      ((turnId && context.completedTurns.has(turnId)) ||
        (context.unboundEnd && method !== "turn/completed")) &&
      !(
        method === "item/completed" &&
        isRecord(params.item) &&
        ((params.item.type === "imageGeneration" &&
          typeof params.item.id === "string" &&
          active.imageGenerations.has(params.item.id)) ||
          (params.item.type === "agentMessage" && ended))
      )
    )
      return;
    if (method === "turn/started" && turnId) {
      active.childTurns.set(childThreadId, turnId);
      active.nodes.update(childThreadId, { stopSupported: true });
      this.#ownTurn(active, childThreadId, turnId);
      if (context.stopRequested) {
        const deferred = context.stopDeferred;
        context.stopRequested = false;
        delete context.stopDeferred;
        const request = this.#interruptTurnOnce(this.#requireClient(), childThreadId, turnId);
        if (request) {
          void request.then(
            () => deferred?.resolve(),
            (error) => deferred?.reject(error),
          );
        } else {
          deferred?.resolve();
        }
      }
    }
    if (method === "error") {
      if (
        params.willRetry === true &&
        (active.childTurns.has(childThreadId) || context.parentKey !== undefined)
      ) {
        const error = isRecord(params.error) ? params.error : {};
        const rawMessage = optionalString(error.message) ?? "Codex provider error";
        const additionalDetails = optionalString(error.additionalDetails)?.trim();
        const detailMessage = additionalDetails || rawMessage;
        const codexErrorInfo = error.codexErrorInfo;
        const progress = parseCodexRetryProgress(rawMessage);
        this.#ensureRunStarted(active);
        active.retry.noteRetry({
          source: childThreadId,
          attempt: progress?.attempt ?? null,
          maxAttempts: progress?.maxAttempts ?? null,
          code: codexErrorVariant(codexErrorInfo) ?? null,
          message: detailMessage,
          ...(codexErrorInfo === undefined ? {} : { meta: { codexErrorInfo } }),
        });
      }
      return;
    }
    if (
      method === "item/agentMessage/delta" ||
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta"
    ) {
      if (typeof params.delta === "string" && params.delta.length > 0) {
        active.retry.recover(childThreadId);
      }
      return;
    }
    if (context.parentKey === undefined) {
      if (method === "item/started" && isRecord(params.item)) {
        const type = optionalString(params.item.type);
        if (type && codexModelProgressStartItems.has(type)) {
          active.retry.recover(childThreadId);
        }
      } else if (method === "item/completed" && isRecord(params.item)) {
        const type = optionalString(params.item.type);
        if (type === "agentMessage" || type === "reasoning") {
          active.retry.recover(childThreadId);
        }
      }
      if (
        method === "turn/started" ||
        method === "turn/completed" ||
        method === "item/started" ||
        method === "item/completed"
      )
        context.pending.push({ method, params });
      if (method === "turn/completed" || context.pending.length >= childFramesHeldMax)
        this.#adoptChild(context);
      return;
    }
    if (method === "turn/completed" && context.selection && active.childTurns.has(childThreadId)) {
      if (active.childTurns.get(childThreadId) === nativeTurn) {
        active.retry.recover(childThreadId);
      }
      context.finishing = true;
      void context.selection.then(() => {
        delete context.finishing;
        if (this.#activeTurn !== active || active.terminal) return;
        this.#handleChildNotification(method, params, true);
        this.#replayChild(context, false);
        this.#settleIfDone(active);
      });
      return;
    }
    const itemId = params.item ? optionalString(requireObject(params.item, "item").id) : undefined;
    if (nativeTurn || itemId) {
      const key = JSON.stringify([method, turnId, itemId]);
      if (context.seen.has(key)) return;
      context.seen.add(key);
      if (
        method === "item/started" &&
        context.seen.has(JSON.stringify(["item/completed", turnId, itemId]))
      )
        return;
    }
    const ensure = (nativeRef: string | undefined) => this.#ensureChild(childThreadId, nativeRef);
    switch (method) {
      case "thread/tokenUsage/updated":
        this.#countTokens(parseCodexTokenUsageUpdate(params));
        break;
      case "turn/started": {
        const turn = requireObject(params.turn, "turn/started params.turn");
        const turnId = requireString(turn.id, "turn/started params.turn.id");
        // A new turn on a child whose last invocation ended is a resumption.
        ensure(`${childThreadId}:${turnId}`);
        this.#readChildSelection(childThreadId);
        break;
      }
      case "turn/completed": {
        const turn = requireObject(params.turn, "turn/completed params.turn");
        const status = optionalString(turn.status);
        const current = active.childTurns.get(childThreadId);
        // A spawn followed by a terminal child frame is sufficient even
        // when Codex never delivered its first turn/started.
        const first = !current && context.originCallId && context.completedTurns.size === 0;
        if (!first && (!current || current !== nativeTurn)) {
          if (nativeTurn) context.completedTurns.set(nativeTurn, undefined);
          return;
        }
        active.retry.recover(childThreadId);
        active.childTurns.delete(childThreadId);
        context.stopDeferred?.resolve();
        delete context.stopDeferred;
        delete context.stopRequested;
        if (this.#openTurns.get(childThreadId) === nativeTurn)
          this.#openTurns.delete(childThreadId);
        const result = active.nodes.state(childThreadId)?.result;
        const closed = active.nodes.complete(
          childThreadId,
          status === "failed" ? "failed" : status === "interrupted" ? "interrupted" : "completed",
          { usage: this.#takeNodeUsage(active, childThreadId) },
        );
        if (closed) {
          context.lastEnd = closed;
          if (
            active.root === "idle" &&
            !active.retryPending &&
            context.parentKey === null &&
            status !== "interrupted"
          )
            active.childResults.push(result ?? status ?? "completed");
        }
        if (nativeTurn) context.completedTurns.set(nativeTurn, closed);
        if (context.pending.length === 0) this.#settleIfDone(active);
        break;
      }
      case "item/started":
      case "item/completed": {
        const item = requireObject(params.item, `${method} params.item`);
        const type = optionalString(item.type);
        const turnId = optionalString(params.turnId);
        const invocation = turnId ? `${childThreadId}:${turnId}` : undefined;
        if (type === "userMessage") {
          ensure(invocation);
          active.nodes.update(childThreadId, { prompt: codexUserMessageText(item) });
          return;
        }
        if (type === "agentMessage") {
          if (!ended && !replayed) active.retry.recover(childThreadId);
          if (method === "item/completed" && typeof item.text === "string") {
            if (!ended) ensure(invocation);
            active.nodes.message(
              ended ?? childThreadId,
              item.text,
              item.phase === "commentary" ? "commentary" : "answer",
            );
          }
          return;
        }
        if (type === "reasoning") {
          if (!replayed) active.retry.recover(childThreadId);
          if (method === "item/completed" && itemId) {
            ensure(invocation);
            const content = stringArray(item.content);
            active.nodes.reasoning(
              childThreadId,
              itemId,
              (content.length ? content : stringArray(item.summary)).join("\n\n"),
            );
          }
          return;
        }
        if (
          !replayed &&
          method === "item/started" &&
          type &&
          codexModelProgressStartItems.has(type)
        ) {
          active.retry.recover(childThreadId);
        }
        if (type === "subAgentActivity") {
          ensure(invocation);
          this.#noteSubagentActivity(item, childThreadId);
          return;
        }
        if (type === "collabAgentToolCall") this.#noteSubagentActivity(item, childThreadId);
        const descriptor = toolDescriptor(item);
        if (!descriptor) return;
        if (type === "imageGeneration") {
          const nodeId = active.imageGenerations.get(descriptor.callId) ?? ensure(invocation);
          if (method === "item/started") this.#publishToolStarted(item, nodeId, childThreadId);
          else this.#publishItemCompleted(item, nodeId);
          break;
        }
        const nodeId = ensure(invocation);
        if (method === "item/started") {
          active.nodes.progress(
            childThreadId,
            typeof item.command === "string"
              ? `Running ${item.command}`
              : `Using ${descriptor.tool.name}`,
          );
          this.#publishToolStarted(item, nodeId, childThreadId);
        } else {
          if (type === "commandExecution") active.runningCommands.delete(descriptor.callId);
          this.#publish({
            data: {
              callId: descriptor.callId,
              isError: toolItemFailed(item),
              ...toolItemOutcome(item),
              nodeId,
              output: codexToolOutput(item, this.#context.imageStore),
            },
            type: "tool.completed",
          });
        }
        break;
      }
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        if (active.nodes.nodeId(childThreadId)) this.#publishToolDelta(params.itemId, params.delta);
        break;
      default:
        break;
    }
  }

  /** The subagent a child thread's request comes from, opened now if nothing named it yet. */
  #childNode(params: JsonObject): ExecutionNodeId | undefined {
    const active = this.#activeTurn;
    const threadId = optionalString(params.threadId);
    if (!active || !threadId || threadId === this.#codexThreadId) return undefined;
    this.#childThreads.add(threadId);
    const turnId = optionalString(params.turnId);
    return this.#ensureChild(threadId, turnId ? `${threadId}:${turnId}` : undefined);
  }

  #handleServerRequest(message: CodexMethodMessage & { readonly id: JsonRpcId }): void {
    const params = requireObject(message.params ?? {}, `${message.method} params`);
    const isElicitation = message.method === "mcpServer/elicitation/request";
    if (!this.#isLiveRunRequest(params, { allowMissingTurnId: isElicitation })) {
      if (isElicitation) {
        void this.#respondResult(message.id, { _meta: null, action: "cancel", content: null });
        return;
      }
      void this.#respondError(
        message.id,
        -32_602,
        "Request does not belong to the active Opensteer turn",
      );
      return;
    }
    const providerKey = requestKey(message.id);
    if (
      [...this.#pendingRequests.values()].some((pending) => pending.providerKey === providerKey)
    ) {
      throw protocolError(`Codex app-server reused active server request id ${providerKey}`);
    }

    switch (message.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "item/permissions/requestApproval": {
        const kind =
          message.method === "item/commandExecution/requestApproval"
            ? "command"
            : message.method === "item/fileChange/requestApproval"
              ? "file"
              : "permissions";
        const approval = codexApproval(kind, params);
        const callId = requireString(params.itemId, `${message.method} params.itemId`);
        const requestId = createId("request");
        const pending: PendingApproval = {
          id: message.id,
          kind,
          providerKey,
          responses: approval.responses,
          type: "approval",
        };
        this.#pendingRequests.set(requestId, pending);
        this.#publish({
          data: {
            request: this.#pendingRequest(
              requestId,
              callId,
              "harness.approval",
              approval.presentation,
              this.#childNode(params),
            ),
          },
          type: "request.opened",
        });
        break;
      }
      case "mcpServer/elicitation/request": {
        this.#handleMcpElicitationRequest(message.id, providerKey, params);
        break;
      }
      case "item/tool/requestUserInput": {
        const questions = parseInputQuestions(params.questions);
        const callId = requireString(params.itemId, "item/tool/requestUserInput params.itemId");
        const requestId = createId("request");
        this.#pendingRequests.set(requestId, {
          id: message.id,
          providerKey,
          questionIds: questions.map((question) => question.id),
          type: "input",
        });
        this.#publish({
          data: {
            request: this.#pendingRequest(
              requestId,
              callId,
              "harness.input",
              {
                fields: questions.map((question) => ({
                  ...(question.choices ? { choices: question.choices } : {}),
                  custom: question.custom,
                  id: question.id,
                  multiSelect: question.multiSelect,
                  prompt: question.prompt,
                  secret: question.secret,
                })),
                kind: "form",
                title: "More information needed",
              },
              this.#childNode(params),
            ),
          },
          type: "request.opened",
        });
        break;
      }
      default:
        void this.#respondError(
          message.id,
          -32_601,
          `Unsupported Codex server request: ${message.method}`,
        );
        break;
    }
  }

  /**
   * Handles Codex `mcpServer/elicitation/request` cleanly across both `form`
   * and `url` modes, matching T3 Code's granular `approvalPolicy` behavior:
   * - `mode === "form"` with non-empty schema properties -> opens a `harness.input` form.
   * - `mode === "form"` with empty schema -> auto-accepts MCP tool-call approvals
   *   in `full-access` mode, otherwise opens a `harness.approval` choice request.
   * - `mode === "url"` -> opens a `harness.approval` choice request showing the URL.
   * - Unsupported modes -> cancels cleanly (`{ action: "cancel" }`).
   */
  #handleMcpElicitationRequest(id: JsonRpcId, providerKey: string, params: JsonObject): void {
    const serverName = optionalString(params.serverName) ?? "MCP server";
    const mode = optionalString(params.mode);
    const promptMessage = optionalString(params.message)?.trim() ?? "";
    const callId =
      optionalString(params.elicitationId) ?? `mcp-elicitation:${serverName}:${providerKey}`;

    this.protocolLogger.logMeta("mcp_elicitation_request", {
      mode: mode ?? "unknown",
      serverName,
    });

    if (mode === "form") {
      const form = parseMcpElicitationForm(params.requestedSchema);
      if (form && form.fields.length > 0) {
        const requestId = createId("request");
        this.#pendingRequests.set(requestId, {
          fields: form.metaFields,
          id,
          providerKey,
          type: "elicitation-form",
        });
        this.#publish({
          data: {
            request: this.#pendingRequest(
              requestId,
              callId,
              "harness.input",
              {
                ...(promptMessage ? { detail: promptMessage } : {}),
                fields: form.fields,
                kind: "form",
                title: `Input requested by ${serverName}`,
              },
              this.#childNode(params),
            ),
          },
          type: "request.opened",
        });
        return;
      }
      if (this.#context.accessMode === "full-access" && isCodexMcpToolApprovalElicitation(params)) {
        void this.#respondResult(id, { _meta: null, action: "accept", content: {} });
        return;
      }
      const allowSession = codexMcpElicitationSupportsSessionPersist(params);
      const options: RequestOption[] = [
        { hint: "allow-once", id: "allow-once", label: "Allow once" },
        ...(allowSession
          ? [{ hint: "allow-for-run" as const, id: "allow-run", label: "Allow for this Run" }]
          : []),
        { hint: "reject-once", id: "reject", label: "Reject" },
        { hint: "cancel", id: "cancel", label: "Cancel" },
      ];
      const responses = new Map<string, unknown>([
        ["allow-once", { _meta: null, action: "accept", content: {} }],
        ...(allowSession
          ? [
              [
                "allow-run",
                { _meta: { persist: "session" }, action: "accept", content: {} },
              ] as const,
            ]
          : []),
        ["reject", { _meta: null, action: "decline", content: null }],
        ["cancel", { _meta: null, action: "cancel", content: null }],
      ]);
      const requestId = createId("request");
      this.#pendingRequests.set(requestId, {
        id,
        kind: "mcp-elicitation",
        providerKey,
        responses,
        type: "approval",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.approval",
            {
              detail: promptMessage || `Allow ${serverName} to continue?`,
              kind: "choice",
              options,
              risk: "medium",
              title: `Allow ${serverName}?`,
            },
            this.#childNode(params),
          ),
        },
        type: "request.opened",
      });
      return;
    }

    if (mode === "url") {
      const url = optionalString(params.url)?.trim();
      const detail = [promptMessage, url].filter(Boolean).join("\n\n") || `Open ${serverName} link`;
      const options: RequestOption[] = [
        { hint: "allow-once", id: "allow-once", label: "Continue" },
        { hint: "reject-once", id: "reject", label: "Decline" },
        { hint: "cancel", id: "cancel", label: "Cancel" },
      ];
      const responses = new Map<string, unknown>([
        ["allow-once", { _meta: null, action: "accept", content: null }],
        ["reject", { _meta: null, action: "decline", content: null }],
        ["cancel", { _meta: null, action: "cancel", content: null }],
      ]);
      const requestId = createId("request");
      this.#pendingRequests.set(requestId, {
        id,
        kind: "mcp-elicitation",
        providerKey,
        responses,
        type: "approval",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.approval",
            {
              detail,
              kind: "choice",
              options,
              risk: "medium",
              title: `${serverName} requests authorization`,
            },
            this.#childNode(params),
          ),
        },
        type: "request.opened",
      });
      return;
    }

    this.#log?.("warn", "codex.elicitation.unsupported-mode", {
      mode: mode ?? "unknown",
      serverName,
    });
    void this.#respondResult(id, { _meta: null, action: "cancel", content: null });
  }

  #pendingRequest(
    id: RequestId,
    callId: string,
    kind: "harness.approval" | "harness.input",
    presentation: PendingRequest["presentation"],
    nodeId: ExecutionNodeId | undefined,
  ): PendingRequest {
    const active = this.#activeTurn;
    if (!active || active.terminal) {
      throw protocolError("Codex opened a Request without an active turn");
    }
    return {
      callId,
      cancellationReason: null,
      createdAt: new Date().toISOString(),
      id,
      kind,
      mode: "live",
      ...(nodeId ? { originatingNodeId: nodeId } : {}),
      originatingOccurrenceId: null,
      originatingRunId: active.runId,
      originatingThreadId: this.#context.threadId,
      payload: { kind },
      presentation,
      requestedBy: active.requestedBy,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    };
  }

  async #steerDenialNote(kind: PendingApproval["kind"], note: string): Promise<void> {
    const active = this.#activeTurn;
    if (!active) throw invalidCodexRequestResponse();
    await Promise.race([active.idReady.promise, active.completion.promise]);
    if (active.terminal || active.interruptRequested || !active.providerTurnId) {
      throw invalidCodexRequestResponse();
    }
    await this.#requireClient().request("turn/steer", {
      expectedTurnId: active.providerTurnId,
      input: [{ text: codexDenialNote(kind, note), text_elements: [], type: "text" }],
      threadId: this.#requireCodexThreadId(),
    });
  }

  /**
   * The turn went on after Codex's final answer: the answer was that turn's
   * reply, and what follows answers a message steered in, as Claude Code's
   * turns of their own do.
   */
  #continueAnsweredTurn(): void {
    const active = this.#activeTurn;
    if (!active?.answered || active.terminal) return;
    active.answered = false;
    if (active.imageGenerations.size) return;
    this.#publish({ data: { phase: "background" }, type: "run.phase" });
    this.#publish({ data: { phase: "turn" }, type: "run.phase" });
  }

  #handleTurnCompleted(params: JsonObject): void {
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    active.answered = false;
    const turn = requireObject(params.turn, "turn/completed params.turn");
    const turnId = requireString(turn.id, "turn/completed params.turn.id");
    if (active.providerTurnId && active.providerTurnId !== turnId) return;
    this.#setActiveTurnId(active, turnId);
    const status = requireString(turn.status, "turn/completed params.turn.status");
    active.providerTurnOpen = false;
    if (this.#codexThreadId && this.#openTurns.get(this.#codexThreadId) === turnId) {
      this.#openTurns.delete(this.#codexThreadId);
    }
    this.#restoreAdditionalContext();
    if (active.compacting)
      this.#compaction(
        active,
        status === "completed" ? "created" : status === "interrupted" ? "stopped" : "failed",
      );
    if (active.resolvingFailure || active.retryPending) return;
    if (this.#context.voiceCall) {
      // A failed turn is one request that didn't go through, not the end of the call.
      // Clear any retry timer scoped to this settled turn so it cannot fire later.
      active.retry.recover();
      this.#settleVoiceTurn();
      const spoken =
        status === "completed"
          ? this.#voiceFinal || this.#voiceUnphased
          : status === "failed"
            ? "Sorry, that didn't go through."
            : "";
      if (spoken)
        void this.#context.voiceCall
          .speak(`turn:${turnId}`, spoken)
          .catch(() => this.#context.voiceCall?.end());
      delete active.providerTurnId;
      this.#resetVoiceReply();
      active.root = "idle";
      void this.#deliverVoiceNotes().catch(() => this.#context.voiceCall?.end());
      return;
    }
    if (status === "completed" && active.imageGenerations.size > 0) {
      active.retry.recover();
      active.root = "idle";
      return;
    }
    // Children keep their Run so their final steps and the root’s report stay together.
    if (status === "completed" && hasChildWork(active)) {
      active.retry.recover();
      active.root = "idle";
      if (active.interruptRequested) {
        if (active.childInterruptsDispatched) {
          this.#publishTerminal(active, "interrupted");
        }
      } else {
        this.#publish({ data: { phase: "background" }, type: "run.phase" });
      }
      return;
    }
    if (status === "completed") {
      if (
        !active.interruptRequested &&
        (this.#server?.hasPendingDiscoveries ||
          (active.runningCommands.size > 0 && this.#server?.backgroundTerminalsListSupported))
      ) {
        active.retry.recover();
        active.root = "idle";
        this.#finalizeCompletedTurn(active);
        return;
      }
      this.#publishTerminal(active, active.interruptRequested ? "interrupted" : "completed");
    } else if (status === "interrupted") this.#publishTerminal(active, "interrupted");
    else if (status === "failed") {
      const error =
        typeof turn.error === "object" && turn.error !== null ? (turn.error as JsonObject) : {};
      const codexErrorInfo = error.codexErrorInfo ?? active.latestError?.codexErrorInfo;
      const mergedError: JsonObject =
        codexErrorInfo !== undefined ? { ...error, codexErrorInfo } : error;
      const turnMessage = optionalString(error.message)?.trim();
      const message =
        active.stopReason ||
        optionalString(error.additionalDetails)?.trim() ||
        (turnMessage && turnMessage !== "Turn failed" ? turnMessage : undefined) ||
        active.latestError?.message ||
        turnMessage ||
        "Codex turn failed";
      if (this.#retryFailure(active, codexErrorVariant(codexErrorInfo), message)) return;
      // On a worker, a sign-in the computer could not supply is said in
      // Opensteer's words, not the engine's advice to sign out and in there.
      const signIn = this.#server?.accountFailure;
      if (signIn ? signIn.refused : codexErrorVariant(codexErrorInfo) === "unauthorized")
        this.#context.worker?.signInRefused?.(signIn?.pauseMs);
      const failure = signIn
        ? new OpensteerError({
            code: signIn.signedOut ? "unauthorized" : "harness_error",
            details: { workerSignIn: signIn.signedOut ? "signed-out" : "unavailable" },
            message: signIn.message,
            retryable: !signIn.signedOut,
          })
        : new OpensteerError({
            code: "harness_error",
            details: { codexError: mergedError },
            message,
            retryable: codexErrorIsRetryable(codexErrorInfo),
          });
      this.#resolveAndPublishFailure(active, failure);
    } else {
      throw protocolError(`Unknown Codex turn status ${status}`);
    }
  }

  /**
   * Brief bounded flush for (a) any in-flight unclaimed subagent discovery so
   * child events belonging to this turn are not dropped before `run.completed`,
   * and (b) reconciling still-running `commandExecution` items via
   * `thread/backgroundTerminals/list` when supported.
   */
  #finalizeCompletedTurn(active: ActiveTurn): void {
    const server = this.#server;
    if (!server) {
      this.#settleIfDone(active);
      return;
    }
    const needsDiscovery = !active.discoveryFlushed && server.hasPendingDiscoveries;
    const needsTerminals =
      !active.terminalsReconciled &&
      active.runningCommands.size > 0 &&
      server.backgroundTerminalsListSupported;
    if (needsDiscovery) {
      active.awaitingDiscovery = true;
      active.discoveryFlushed = true;
    }
    if (needsTerminals) {
      active.reconcilingTerminals = true;
      active.terminalsReconciled = true;
    }
    void (async () => {
      try {
        if (needsDiscovery) {
          await server.discoveries(150);
        }
        if (needsTerminals && !active.terminal && !active.interruptRequested) {
          await this.#reconcileExitedRunningCommands(server, active);
        }
      } finally {
        active.awaitingDiscovery = false;
        active.reconcilingTerminals = false;
        if (!active.terminal && hasChildWork(active) && !active.interruptRequested) {
          this.#publish({ data: { phase: "background" }, type: "run.phase" });
        } else {
          this.#settleIfDone(active);
        }
      }
    })();
  }

  async #reconcileExitedRunningCommands(server: CodexAppServer, active: ActiveTurn): Promise<void> {
    const byThread = new Map<
      string,
      Array<{
        readonly itemId: string;
        readonly processId?: string | undefined;
        readonly nodeId?: ExecutionNodeId | undefined;
      }>
    >();
    for (const command of active.runningCommands.values()) {
      const list = byThread.get(command.threadId) ?? [];
      list.push(command);
      byThread.set(command.threadId, list);
    }
    for (const [threadId, commands] of byThread) {
      const live = await listCodexBackgroundTerminals(
        server,
        threadId,
        Math.min(10_000, this.#transport.startupTimeoutMs),
        this.#log,
      );
      if (live === undefined || active.terminal || active.interruptRequested) return;
      const liveProcessIds = new Set(live.map((entry) => entry.processId));
      const trackedProcessIds = new Set(
        commands.flatMap((entry) => (entry.processId ? [entry.processId] : [])),
      );
      const hasUntrackedLive = live.some((entry) => !trackedProcessIds.has(entry.processId));
      for (const command of commands) {
        if (!active.runningCommands.has(command.itemId)) continue;
        const stillLive =
          command.processId !== undefined
            ? liveProcessIds.has(command.processId)
            : hasUntrackedLive;
        if (stillLive) continue;
        active.runningCommands.delete(command.itemId);
        this.#publish({
          data: {
            callId: command.itemId,
            isError: true,
            ...(command.nodeId ? { nodeId: command.nodeId } : {}),
            outcome: "cancelled",
            output: normalizeToolOutput("Background command exited before reporting completion."),
          },
          type: "tool.completed",
        });
      }
    }
  }

  #publishToolStarted(
    value: unknown,
    nodeId?: ExecutionNodeId,
    threadId = this.#codexThreadId,
  ): void {
    const item = requireObject(value, "item/started params.item");
    const descriptor = toolDescriptor(item);
    if (!descriptor) return;
    if (item.type === "commandExecution" && !codexItemIsTerminal(item)) {
      const active = this.#activeTurn;
      if (active && threadId) {
        active.runningCommands.set(descriptor.callId, {
          itemId: descriptor.callId,
          label: optionalString(item.command) ?? "Command",
          output: "",
          ...(nodeId ? { nodeId } : {}),
          ...(optionalString(item.processId) ? { processId: optionalString(item.processId) } : {}),
          threadId,
        });
      }
    }
    if (item.type === "imageGeneration") {
      const active = this.#activeTurn;
      if (
        !active ||
        active.interruptRequested ||
        active.finishedImageGenerations.has(descriptor.callId)
      )
        return;
      if (active.root === "idle" && !active.imageGenerations.size)
        this.#publish({ type: "run.phase", data: { phase: "turn" } });
      active.imageGenerations.set(descriptor.callId, nodeId);
    }
    this.#publish({
      data: {
        arguments: descriptor.arguments,
        nodeId,
        callId: descriptor.callId,
        tool: descriptor.tool,
      },
      type: "tool.started",
    });
  }

  #publishReasoningDelta(params: JsonObject): void {
    const itemId = optionalString(params.itemId);
    if (!itemId) return;
    const delta = typeof params.delta === "string" ? params.delta : "";
    const index =
      typeof params.summaryIndex === "number"
        ? params.summaryIndex
        : typeof params.contentIndex === "number"
          ? params.contentIndex
          : 0;
    const previous = this.#reasoningPartIndexes.get(itemId);
    this.#reasoningPartIndexes.set(
      itemId,
      previous === undefined ? index : Math.max(previous, index),
    );
    const text = previous !== undefined && index > previous ? `\n\n${delta}` : delta;
    this.#publish({ data: { blockId: itemId, text }, type: "reasoning.delta" });
  }

  #publishItemCompleted(value: unknown, nodeId?: ExecutionNodeId): void {
    const item = requireObject(value, "item/completed params.item");
    const type = optionalString(item.type);
    // A hand-off restates words the realtime transcript already recorded.
    if (type === "userMessage" && this.#context.voiceCall) return;
    if (type === "agentMessage") {
      this.#publish({
        data: {
          content: [{ text: typeof item.text === "string" ? item.text : "", type: "text" }],
          ...(item.phase === "commentary" ||
          item.phase === "partial_answer" ||
          item.phase === "final_answer"
            ? { phase: item.phase }
            : {}),
          messageId: createId("message"),
        },
        type: "assistant.message",
      });
      const call = this.#context.voiceCall;
      if (call && typeof item.text === "string" && item.text.trim()) {
        if (item.phase === "commentary") {
          this.#voiceUnphased = "";
          void call.speak(createId("message"), item.text).catch(() => call.end());
        } else if (item.phase == null) this.#voiceUnphased = item.text;
      }
      const active = this.#activeTurn;
      if (active && optionalString(item.phase) === "final_answer") {
        active.answered = true;
        if (this.#context.voiceCall && typeof item.text === "string" && item.text.trim())
          this.#voiceFinal = item.text;
      }
      return;
    }
    if (type === "reasoning") {
      const blockId = optionalString(item.id);
      if (!blockId) return;
      this.#reasoningPartIndexes.delete(blockId);
      const content = stringArray(item.content);
      const parts = content.length > 0 ? content : stringArray(item.summary);
      const joined = parts.join("\n\n");
      const text = joined.length > 250_000 ? `${joined.slice(0, 250_000)}…` : joined;
      if (!text) return;
      this.#publish({ data: { blockId, text }, type: "reasoning.completed" });
      return;
    }
    if (type === "imageGeneration") {
      const active = this.#activeTurn;
      const callId = optionalString(item.id);
      if (!active || active.terminal || !callId || active.finishedImageGenerations.has(callId))
        return;
      if (!active.imageGenerations.has(callId)) this.#publishToolStarted(item, nodeId);
      if (item.status !== "completed" && !toolItemFailed(item)) return;
      this.#publish({
        type: "tool.completed",
        data: {
          callId,
          isError: toolItemFailed(item),
          ...toolItemOutcome(item),
          output: codexImageOutput(item),
          nodeId,
        },
      });
      active.imageGenerations.delete(callId);
      active.finishedImageGenerations.add(callId);
      this.#settleIfDone(active);
      return;
    }
    const descriptor = toolDescriptor(item);
    if (!descriptor) return;
    if (item.type === "commandExecution") {
      this.#activeTurn?.runningCommands.delete(descriptor.callId);
    }
    this.#publish({
      data: {
        callId: descriptor.callId,
        isError: toolItemFailed(item),
        ...toolItemOutcome(item),
        output: codexToolOutput(item, this.#context.imageStore),
      },
      type: "tool.completed",
    });
  }

  #publishToolDelta(callId: unknown, delta: unknown): void {
    if (typeof callId !== "string" || typeof delta !== "string") return;
    const command = this.#activeTurn?.runningCommands.get(callId);
    if (command) command.output = utf8Tail(command.output + delta, 4096);
    this.#publish({ data: { callId, text: normalizeToolOutput(delta).text }, type: "tool.delta" });
  }

  #isOwnThread(params: JsonObject): boolean {
    return Boolean(this.#codexThreadId && params.threadId === this.#codexThreadId);
  }

  #isActiveTurn(params: JsonObject): boolean {
    const active = this.#activeTurn;
    if (!active || active.terminal || active.retryPending) return false;
    const turnId = params.turnId;
    if (typeof turnId !== "string") return false;
    if (active.providerTurnId && active.providerTurnId !== turnId) return false;
    this.#setActiveTurnId(active, turnId);
    return true;
  }

  /**
   * A Codex app-server process belongs to exactly one live Opensteer Run. The
   * root provider turn keeps its CAS check; native child turns use their own
   * provider ids but execute with the same Run capability and lifetime.
   */
  #isLiveRunRequest(
    params: JsonObject,
    options?: { readonly allowMissingTurnId?: boolean },
  ): boolean {
    const active = this.#activeTurn;
    if (this.#closed || !active || active.terminal || active.interruptRequested) return false;
    const threadId = optionalString(params.threadId);
    const turnId = optionalString(params.turnId);
    if (!threadId) return false;
    if (!turnId) {
      if (!options?.allowMissingTurnId) return false;
      return (
        threadId === this.#codexThreadId ||
        this.#childThreads.has(threadId) ||
        active.children.has(threadId) ||
        active.childTurns.has(threadId)
      );
    }
    return threadId === this.#codexThreadId ? this.#isActiveTurn(params) : true;
  }

  #setActiveTurnId(active: ActiveTurn, turnId: string): void {
    if (active.providerTurnId && active.providerTurnId !== turnId) {
      throw protocolError(
        `Codex emitted turn ${turnId} while ${active.providerTurnId} is active in this session`,
      );
    }
    if (!active.providerTurnId) {
      active.providerTurnId = turnId;
      active.providerTurnOpen = true;
      const rootThreadId = this.#requireCodexThreadId();
      this.#noteOpenTurn(rootThreadId, turnId);
      this.#ownTurn(active, rootThreadId, turnId);
      active.idReady.resolve();
    }
  }

  #ownTurn(active: ActiveTurn, threadId: string, turnId: string): void {
    const turns = active.turns.get(threadId) ?? new Set<string>();
    turns.add(turnId);
    active.turns.set(threadId, turns);
  }

  /**
   * Counts what a statement added toward the Run that ran the turn it names,
   * and toward the subagent invocation that turn is. A statement no live Run
   * ran — between Runs, or of a turn another Run ran — only moves its
   * thread's baseline.
   */
  #countTokens(update: CodexTokenUsageUpdate): void {
    const added = this.#tokenLedger.observe(update);
    const active = this.#activeTurn;
    const { threadId, turnId } = update;
    if (!active || active.terminal || !active.turns.get(threadId)?.has(turnId)) return;
    // Once the root turn has emitted `turn/completed`, any later usage frame for
    // the root thread is a late statement arriving while subagent discovery or
    // terminal reconciliation finishes; update the ledger baseline only.
    if (threadId === this.#codexThreadId && !active.providerTurnOpen) return;
    if (threadId === this.#codexThreadId) {
      this.#ensureRunStarted(active);
      this.#publish({
        type: "run.context-measured",
        data: {
          usedTokens: update.last.totalTokens,
          ...(update.contextWindow ? { windowTokens: update.contextWindow } : {}),
          measuredAt: Date.now(),
          requestStartedAt: null,
          promptCacheTtlMs: null,
        },
      });
    }
    active.tokens = addTokenCounts(active.tokens, added);
    if (active.childTurns.get(threadId) === turnId && active.nodes.nodeId(threadId)) {
      active.nodeTokens.set(threadId, addTokenCounts(active.nodeTokens.get(threadId), added));
    }
  }

  /** The ending subagent invocation's own usage, which the Run's already includes. */
  #takeNodeUsage(active: ActiveTurn, childThreadId: string): RunUsage | null {
    const tokens = active.nodeTokens.get(childThreadId);
    active.nodeTokens.delete(childThreadId);
    return tokens ? codexRunUsage(tokens) : null;
  }

  /** Ends every subagent still running as the Run ends. */
  #endNodes(active: ActiveTurn): void {
    for (const childThreadId of active.nodes.liveKeys()) {
      active.nodes.complete(childThreadId, "interrupted", {
        usage: this.#takeNodeUsage(active, childThreadId),
      });
    }
  }

  /** What the Run consumed, stated once and before its terminal event, when Codex stated any. */
  #publishUsage(active: ActiveTurn): void {
    if (active.tokens) this.#publish({ data: codexRunUsage(active.tokens), type: "run.usage" });
  }

  #ensureRunStarted(active: ActiveTurn): void {
    if (active.started) return;
    active.started = true;
    this.#publish(runStartedEvent());
  }

  #cancelImageGenerations(active: ActiveTurn): void {
    for (const [callId, nodeId] of active.imageGenerations) {
      this.#publish({
        type: "tool.completed",
        data: {
          callId,
          isError: true,
          outcome: "cancelled",
          output: createToolOutput("Image generation cancelled"),
          nodeId,
        },
      });
    }
    for (const callId of active.imageGenerations.keys())
      active.finishedImageGenerations.add(callId);
    active.imageGenerations.clear();
  }

  #failStalledRetry(active: ActiveTurn, record: ProviderRetryRecord): void {
    if (active.terminal || active.interruptRequested) return;
    active.interruptRequested = true;
    // Preserve Codex's own structured error info without misclassifying plain
    // HTTP 429 rate limits as account-quota exhaustion unless usage-limit text
    // or live rate-limit windows confirm quota exhaustion (matching T3 Code).
    const codexErrorInfo = record.meta?.codexErrorInfo;
    const failure = new OpensteerError({
      code: "harness_error",
      details: {
        codexError: {
          ...(codexErrorInfo !== undefined ? { codexErrorInfo } : {}),
          message: record.message,
        },
      },
      message: formatRetryBudgetMessage(record, active.retry.budgetMs),
      retryable: true,
    });
    active.stalledCleanup = this.#interruptStalledTurn(active, failure);
    this.#publisher.latchUnusable(failure);
    this.#context.voiceCall?.end();
    this.#resolveAndPublishFailure(active, failure, { allowQuotaProbeOn429: true });
  }

  async #interruptStalledTurn(active: ActiveTurn, failure: OpensteerError): Promise<void> {
    try {
      const client = this.#server?.client;
      if (!client || this.#closed) return;
      const requests: Promise<unknown>[] = [...active.childTurns].map(([threadId, turnId]) =>
        client.request("turn/interrupt", { threadId, turnId }, 10_000),
      );
      if (active.providerTurnId && this.#codexThreadId) {
        requests.push(
          client.request(
            "turn/interrupt",
            { threadId: this.#codexThreadId, turnId: active.providerTurnId },
            10_000,
          ),
        );
      }
      const results = await Promise.allSettled(requests);
      if (results.some((result) => result.status === "rejected")) {
        this.#publisher.latchUnusable(failure);
        this.#closeEventStream(failure);
      }
    } catch {
      this.#publisher.latchUnusable(failure);
      this.#closeEventStream(failure);
    }
  }

  #publishTerminal(
    active: ActiveTurn,
    status: "completed" | "interrupted",
    options?: { readonly cause?: import("@opensteer/core").RunnerInterruptedCause },
  ): void {
    active.retry.dispose();
    this.#cancelImageGenerations(active);
    if (!this.#publisher.claimTerminal(active)) return;
    if (active.compacting)
      this.#compaction(active, status === "interrupted" ? "stopped" : "created");
    if (status === "completed" && this.#context.onBackgroundWork) {
      for (const command of active.runningCommands.values()) {
        this.#background.set(command.itemId, command);
        this.#reportCommand(command);
      }
    }
    void this.#trackCancellation(this.#drainPendingRequests("run-ended"));
    active.toolLifetime.abort(new Error(`Codex turn ${status}`));
    try {
      if (status === "completed") this.#ensureRunStarted(active);
      this.#endNodes(active);
      this.#publishUsage(active);
      this.#publish(runEndedEvent(status, { ...options, nativeTurnId: active.providerTurnId }));
    } finally {
      active.rootStart?.resolve();
      active.completion.resolve();
    }
  }

  /**
   * Aligns usage-limit classification and reset-timestamp enrichment with T3 Code:
   * - If the failure is already a usage limit and has a reset timestamp from
   *   `account/rateLimits/updated` or the error message, publishes synchronously.
   * - If a usage limit lacks a reset timestamp (and isn't a sharing limit), or a
   *   stalled/transport HTTP 429 needs quota confirmation, queries
   *   `account/rateLimits/read` with a short bounded timeout before publishing.
   */
  #resolveAndPublishFailure(
    active: ActiveTurn,
    error: OpensteerError,
    options?: { readonly allowQuotaProbeOn429?: boolean },
  ): void {
    if (active.terminal || active.resolvingFailure) return;
    active.retry.dispose();
    const server = this.#server;
    const rawCode = codexErrorCode(error);
    const codexErrorInfo = isRecord(error.details?.codexError)
      ? error.details.codexError.codexErrorInfo
      : undefined;
    const needsQuotaCheck =
      options?.allowQuotaProbeOn429 === true &&
      rawCode !== harnessUsageLimitFailureCode &&
      isCodexTransport429(codexErrorInfo);
    const isUsageLimit = rawCode === harnessUsageLimitFailureCode;
    const message =
      server?.client.redactDiagnostic(error.message) ??
      redactNetworkCredentials(error.message, networkCredentialSecrets(this.#context.environment));
    const providerCode = codexProviderFailureCode(error, message);
    const nowMs = Date.now();
    const tz = this.#context.environment.TZ;

    const existingResetAt = isUsageLimit
      ? codexUsageLimitResetAt({
          message,
          nowMs,
          providerCode,
          rateLimits: server?.latestRateLimits,
          tz,
        })
      : null;

    const existingQuotaHit = needsQuotaCheck
      ? activeCodexUsageLimit(server?.latestRateLimits, nowMs)
      : undefined;

    if (existingQuotaHit !== undefined) {
      this.#publishFailure(active, error, {
        codeOverride: harnessUsageLimitFailureCode,
        usageLimitResetAt: existingQuotaHit.resetAt,
      });
      return;
    }

    const canProbeRateLimits =
      server !== undefined &&
      !server.ended &&
      !server.client.failed &&
      !this.#closed &&
      ((isUsageLimit &&
        existingResetAt === null &&
        !isChatGptSharingLimitCode(providerCode, message) &&
        activeCodexUsageLimit(server.latestRateLimits, nowMs) === undefined) ||
        needsQuotaCheck);

    if (!canProbeRateLimits) {
      this.#publishFailure(
        active,
        error,
        existingResetAt ? { usageLimitResetAt: existingResetAt } : undefined,
      );
      return;
    }

    active.resolvingFailure = true;
    void (async () => {
      try {
        const response = await server.client.request("account/rateLimits/read", null, 2_000);
        if (isRecord(response)) {
          const byId = isRecord(response.rateLimitsByLimitId)
            ? response.rateLimitsByLimitId.codex
            : undefined;
          server.observeRateLimits(byId ?? response.rateLimits);
        }
      } catch {
        // Best-effort enrichment; never block failure reporting.
      } finally {
        active.resolvingFailure = false;
      }
      if (active.terminal) return;
      if (needsQuotaCheck) {
        const quota = activeCodexUsageLimit(server.latestRateLimits, Date.now());
        if (quota !== undefined) {
          this.#publishFailure(active, error, {
            codeOverride: harnessUsageLimitFailureCode,
            usageLimitResetAt: quota.resetAt,
          });
          return;
        }
        this.#publishFailure(active, error);
        return;
      }
      const resetAt = codexUsageLimitResetAt({
        message,
        nowMs: Date.now(),
        providerCode,
        rateLimits: server.latestRateLimits,
        tz,
      });
      this.#publishFailure(active, error, resetAt ? { usageLimitResetAt: resetAt } : undefined);
    })();
  }

  #publishFailure(
    active: ActiveTurn,
    error: OpensteerError,
    overrides?: {
      readonly codeOverride?: string;
      readonly usageLimitResetAt?: string | null;
    },
  ): void {
    active.retry.dispose();
    if (active.compacting) this.#compaction(active, "failed");
    this.#cancelImageGenerations(active);
    if (!this.#publisher.claimTerminal(active)) return;
    void this.#trackCancellation(this.#drainPendingRequests("run-ended"));
    active.toolLifetime.abort(error);
    try {
      this.#endNodes(active);
      this.#publishUsage(active);
      const code = overrides?.codeOverride ?? codexErrorCode(error);
      const message =
        this.#server?.client.redactDiagnostic(error.message) ??
        redactNetworkCredentials(
          error.message,
          networkCredentialSecrets(this.#context.environment),
        );
      const providerCode = codexProviderFailureCode(error, message);
      const usageLimitResetAt =
        overrides?.usageLimitResetAt !== undefined
          ? overrides.usageLimitResetAt
          : code === harnessUsageLimitFailureCode
            ? codexUsageLimitResetAt({
                message,
                nowMs: Date.now(),
                providerCode,
                rateLimits: this.#server?.latestRateLimits,
                tz: this.#context.environment.TZ,
              })
            : null;
      this.#publish(
        runFailedEvent({
          code,
          message,
          ...(providerCode ? { providerCode } : {}),
          ...(code !== harnessUsageLimitFailureCode &&
          code !== harnessSessionBrokenFailureCode &&
          code !== "unauthorized" &&
          code !== "forbidden"
            ? {
                ownerMessage:
                  "Codex could not finish this reply. " +
                  message +
                  " " +
                  (error.retryable
                    ? "Try again in a moment."
                    : "Check the last action before trying again."),
              }
            : {}),
          retryable: error.retryable,
          ...(usageLimitResetAt ? { usageLimitResetAt } : {}),
        }),
      );
    } finally {
      active.rootStart?.resolve();
      active.completion.resolve();
    }
  }

  /**
   * The app-server is gone, or no longer speaks its protocol, so nothing it
   * owes will arrive — least of all the end of a turn a stop is waiting on.
   * The Run ends now, as the stop it was asked for if one was, and the session
   * stops, which frees its conversation for the next Run at once.
   */
  #handleConnectionFailure(
    error: OpensteerError,
    options?: { readonly interrupted?: boolean; readonly engineRetired?: boolean },
  ): void {
    if (!this.#publisher.unusable) {
      this.#publisher.latchUnusable(error);
      for (const command of this.#background.values())
        this.#context.onBackgroundWork?.({
          type: "ended",
          id: command.itemId,
          outcome: "failed",
          output: error.message,
        });
      this.#background.clear();
      const active = this.#activeTurn;
      if (active) {
        try {
          if (this.#closed || active.interruptRequested || options?.interrupted === true) {
            const engineRetired =
              options?.engineRetired === true && !this.#closed && !active.interruptRequested;
            this.#publishTerminal(
              active,
              "interrupted",
              engineRetired ? { cause: "engine-retired" } : undefined,
            );
          } else this.#publishFailure(active, error);
        } catch {
          // The active turn is terminal even when its terminal event could not fit.
        }
      }
      this.#closeEventStream(error);
    }
    void this.stop();
  }

  #publish(event: HarnessEvent): void {
    if (this.#publisher.streamClosed) return;
    if (this.#context.voiceCall) this.#trackVoiceStream(event);
    try {
      this.#publisher.publish(event);
    } catch (error) {
      const failure = toHarnessError(error, "Codex event buffer failed");
      this.#publisher.latchUnusable(failure);
      const active = this.#activeTurn;
      if (active && this.#publisher.claimTerminal(active)) {
        active.toolLifetime.abort(failure);
        active.completion.resolve();
      }
      this.#closeEventStream(failure);
      void this.stop();
      throw failure;
    }
  }

  #closeEventStream(error?: unknown): void {
    this.#publisher.closeStream(error);
  }

  async #respondResult(id: JsonRpcId, result: unknown): Promise<void> {
    try {
      await this.#requireClient().respond(id, result);
    } catch (error) {
      this.#handleConnectionFailure(toHarnessError(error, "Failed to answer Codex server request"));
    }
  }

  async #respondError(id: JsonRpcId, code: number, message: string): Promise<void> {
    try {
      await this.#requireClient().respondError(id, code, message);
    } catch (error) {
      this.#handleConnectionFailure(toHarnessError(error, "Failed to reject Codex server request"));
    }
  }

  async #respondToPendingRequest(
    requestId: RequestId,
    providerKey: string,
    id: JsonRpcId,
    result: unknown,
  ): Promise<void> {
    this.#respondingProviderRequests.add(providerKey);
    try {
      await this.#requireClient().respond(id, result);
      this.#pendingRequests.delete(requestId);
    } finally {
      this.#respondingProviderRequests.delete(providerKey);
    }
  }

  async #drainPendingRequests(reason: "run-ended" | "source-closed"): Promise<void> {
    const pending = [...this.#pendingRequests.entries()];
    await Promise.allSettled(
      pending.map(([requestId, request]) => this.#cancelPendingRequest(requestId, request, reason)),
    );
  }

  #trackCancellation(task: Promise<void>): Promise<void> {
    this.#pendingCancellationResponses.add(task);
    void task.then(
      () => this.#pendingCancellationResponses.delete(task),
      () => this.#pendingCancellationResponses.delete(task),
    );
    return task;
  }

  async #cancelPendingRequest(
    requestId: RequestId,
    pending: PendingServerRequest,
    reason: "run-ended" | "source-closed",
  ): Promise<void> {
    if (this.#pendingRequests.get(requestId) !== pending) return;
    this.#pendingRequests.delete(requestId);
    let publishError: unknown;
    try {
      this.#publish({ data: { reason, requestId }, type: "request.cancelled" });
    } catch (error) {
      publishError = error;
    }
    // `serverRequest/resolved` means Codex already settled the provider-side
    // callback. A second JSON-RPC response would itself be a protocol error.
    if (reason === "source-closed") {
      if (publishError) throw publishError;
      return;
    }
    const client = this.#server?.client;
    if (!client || client.failed) {
      if (publishError) throw publishError;
      return;
    }
    this.#respondingProviderRequests.add(pending.providerKey);
    try {
      if (pending.type === "approval") {
        const result = pending.responses.get("cancel") ?? pending.responses.get("reject");
        if (result === undefined) {
          await client.respondError(pending.id, -32_800, "Opensteer cancelled the approval");
        } else {
          await client.respond(pending.id, result);
        }
      } else if (pending.type === "elicitation-form") {
        await client.respond(pending.id, { _meta: null, action: "cancel", content: null });
      } else {
        await client.respondError(pending.id, -32_800, "Opensteer cancelled the input request");
      }
    } catch (error) {
      if (!this.#closed && !this.#publisher.unusable) {
        this.#handleConnectionFailure(
          toHarnessError(error, "Failed to cancel Codex server request"),
        );
      }
    } finally {
      this.#respondingProviderRequests.delete(pending.providerKey);
    }
    if (publishError) throw publishError;
  }

  #requireClient(): CodexStdioClient {
    const server = this.#server;
    if (!server) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Codex app-server is not connected",
      });
    }
    if (server.failure) throw server.failure;
    return server.client;
  }

  #requireCodexThreadId(): string {
    if (!this.#codexThreadId) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Codex thread has not finished opening",
      });
    }
    return this.#codexThreadId;
  }

  #assertUsable(): void {
    if (this.#closed)
      throw new OpensteerError({ code: "harness_error", message: "Codex session is closed" });
    if (this.#publisher.unusable) throw this.#publisher.unusable;
  }
}

async function inspectCodexHarness(
  config: CodexHarnessConfig,
  context: HarnessInspectionContext,
  launch: CodexLaunch,
  transport: CodexTransport,
): Promise<HarnessInspectionResult> {
  const lifetime = new AbortController();
  const abort = () => lifetime.abort(context.signal.reason);
  if (context.signal.aborted) abort();
  else context.signal.addEventListener("abort", abort, { once: true });
  let client: CodexStdioClient | undefined;
  try {
    const processEnvironment = await codexProcessEnvironment(
      context.environment,
      context.providerState,
      codexSourceSelection(config, context.sourceId),
      { ...context, launch, transport },
    );
    const spawnedAt = Date.now();
    client = await CodexStdioClient.start({
      appServerArgs: codexProcessArgs(context.providerState),
      transport,
      cwd: context.workingDirectory,
      environment: processEnvironment,
      launch,
      onFailure: () => undefined,
      onMethodMessage: () => undefined,
      signal: lifetime.signal,
    });
    await initializeCodexClient(client, {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "Opensteer", title: "Opensteer", version: "0.0.0" },
    });
    const account = requireObject(
      await client.request("account/read", { refreshToken: false }),
      "account/read result",
    );
    // `account/read` reports a signed-out installation as a null account. There
    // is no other evidence of a connection, so it is never reported as one.
    if (account.account === null || account.account === undefined) {
      return {
        connections: [
          {
            connectionSlot: "primary",
            label: "Codex",
            status: "authentication-required",
          },
        ],
        detail: "Sign in to Codex on this Runner before using the Codex engine",
        setupMethods: codexSetupMethods(context.providerState),
        status: "authentication-required",
      };
    }
    const home =
      isRecord(account.account) && account.account.type === "chatgpt"
        ? codexAmbientHome(processEnvironment)
        : undefined;
    const [rawModels, usage, commands] = await Promise.all([
      refreshedModels(client, home, spawnedAt, context.signal),
      readCodexUsage(client),
      codexCommands(client, context.workingDirectory),
    ]);
    const parsed = codexCatalogModels(rawModels, context.sourceId);
    if (parsed.length === 0) {
      return { detail: "Codex did not report any available models", status: "unavailable" };
    }
    const connection = codexConnectionSummary(account.account, usage);
    return {
      connections: [connection],
      detail: "Codex is signed in and ready",
      commands,
      models: parsed,
      lightModel: resolveLightModel(parsed, codexLightModels),
      setupMethods: codexSetupMethods(context.providerState),
      workerEligibility: workerEligibility(connection.authKind, { subscription: true }),
      status: "ready",
    };
  } catch (error) {
    if (
      error instanceof OpensteerError &&
      (error.code === "not_found" ||
        error.code === "forbidden" ||
        error.details?.minimumVersion !== undefined)
    ) {
      return { detail: error.message, status: "unavailable" };
    }
    throw error;
  } finally {
    context.signal.removeEventListener("abort", abort);
    lifetime.abort(new Error("Codex inspection completed"));
    await client?.close().catch(() => undefined);
  }
}

async function refreshedModels(
  client: CodexStdioClient,
  home: string | undefined,
  spawnedAt: number,
  signal: AbortSignal,
) {
  const cached = await listCodexModels(client);
  if (!home) return cached;
  const until = Date.now() + 3000;
  do {
    signal.throwIfAborted();
    const stamp = await readFile(join(home, "models_cache.json"), "utf8")
      .then((text) => {
        const value: unknown = JSON.parse(text);
        return isRecord(value) && typeof value.fetched_at === "string"
          ? Date.parse(value.fetched_at)
          : NaN;
      })
      .catch(() => NaN);
    if (stamp >= spawnedAt) return listCodexModels(client).catch(() => cached);
    await delay(100, undefined, { signal });
  } while (Date.now() < until);
  return cached;
}

async function codexCommands(client: CodexStdioClient, cwd: string) {
  const skills = await codexSkills(client, cwd).catch(() => []);
  return engineCommands([
    { name: "compact", description: "Summarize this conversation to free context." },
    // Read for no task, so a skill of whatever project this folder is in is not one to offer.
    ...skills
      .filter(({ scope }) => scope !== "repo")
      .map(({ description, name }) => ({ description, kind: "skill", name })),
  ]);
}

/** The enabled skills Codex finds for a folder. */
async function codexSkills(client: CodexStdioClient, cwd: string): Promise<readonly JsonObject[]> {
  const result = await client.request("skills/list", { cwds: [cwd] });
  if (!isRecord(result) || !Array.isArray(result.data)) return [];
  return result.data
    .flatMap((group) => (isRecord(group) && Array.isArray(group.skills) ? group.skills : []))
    .filter((skill): skill is JsonObject => isRecord(skill) && skill.enabled !== false);
}

/** Codex runs a skill it reads as `$name`; a person opens with `/name`, as in every engine. */
async function withCodexSkillMention(
  inputs: readonly HarnessInput[],
  skills: () => Promise<readonly JsonObject[]>,
): Promise<readonly HarnessInput[]> {
  const [first, ...rest] = inputs;
  const opening = first?.content[0];
  if (!first || !slashInput(first) || opening?.type !== "text") return inputs;
  const name = /^\/([^\s/]+)(?=\s|$)/u.exec(opening.text)?.[1];
  if (!name || !(await skills().catch(() => [])).some((skill) => skill.name === name))
    return inputs;
  const mention = { ...opening, text: `$${opening.text.slice(1)}` };
  return [{ ...first, content: [mention, ...first.content.slice(1)] }, ...rest];
}

const codexEffortOptionId = "effort";
const codexSpeedOptionId = "speed";
/** The tier id Codex reads as "no tier": standard speed, whatever the model's catalog default. */
const codexStandardServiceTier = "default";
const codexModelListPageSize = 256;

const codexLightModels = backgroundLightModels("codex");

/**
 * Every page of `model/list`. The protocol's catalog limit bounds the walk, in
 * models and in requests, so an app-server that keeps handing out cursors
 * ends in an account error rather than a partial list or an endless one.
 */
async function listCodexModels(client: CodexStdioClient): Promise<unknown[]> {
  const models: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    if (cursor !== undefined) {
      if (
        cursors.has(cursor) ||
        cursors.size * codexModelListPageSize > maxHarnessModelsPerCatalog
      ) {
        throw protocolError("Codex model/list kept paging without finishing its catalog");
      }
      cursors.add(cursor);
    }
    const page = requireObject(
      await client.request("model/list", {
        ...(cursor === undefined ? {} : { cursor }),
        limit: codexModelListPageSize,
      }),
      "model/list result",
    );
    if (!Array.isArray(page.data)) {
      throw protocolError("Codex model/list result.data must be an array");
    }
    models.push(...page.data);
    if (models.length > maxHarnessModelsPerCatalog) {
      throw protocolError(
        `Codex reported more than ${maxHarnessModelsPerCatalog} models, exceeding Opensteer's complete-catalog limit`,
      );
    }
    cursor =
      page.nextCursor === null || page.nextCursor === undefined
        ? undefined
        : requireString(page.nextCursor, "model/list nextCursor");
  } while (cursor !== undefined);
  return models;
}

/**
 * The speed tiers a model's catalog offers beyond standard, as one select
 * whose default is the tier the catalog names for that model. Tier ids reach
 * Codex verbatim. A malformed optional entry can be discarded; the declared
 * default must name a usable tier or inspection fails.
 */
function codexServiceTierOption(
  model: JsonObject,
  modelId: string,
): HarnessModelDescriptor["options"][number] | undefined {
  const declaredDefault =
    model.defaultServiceTier === null || model.defaultServiceTier === undefined
      ? codexStandardServiceTier
      : requireString(model.defaultServiceTier, "model/list defaultServiceTier");
  const seen = new Set([codexStandardServiceTier]);
  const tiers = (Array.isArray(model.serviceTiers) ? model.serviceTiers : []).flatMap((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
    const tier = entry as JsonObject;
    const id = typeof tier.id === "string" ? tier.id : "";
    if (!id.trim() || id.length > 255 || seen.has(id)) return [];
    seen.add(id);
    const name = typeof tier.name === "string" && tier.name.trim() ? tier.name.trim() : id;
    const description = typeof tier.description === "string" ? tier.description.trim() : "";
    return [
      {
        ...(description ? { description: description.slice(0, 500) } : {}),
        label: name.slice(0, 120),
        value: id,
      },
    ];
  });
  if (
    declaredDefault !== codexStandardServiceTier &&
    !tiers.some((tier) => tier.value === declaredDefault)
  ) {
    throw protocolError(`Codex model ${modelId} does not name a listed default service tier`);
  }
  if (tiers.length === 0) return undefined;
  return {
    defaultValue: declaredDefault,
    id: codexSpeedOptionId,
    label: "Speed",
    type: "select",
    values: [{ label: "Standard", value: codexStandardServiceTier }, ...tiers],
  };
}

const compatibleAmbientDetail =
  "An OpenAI-compatible endpoint needs a private Codex profile: the computer's own Codex home is shared with its OpenAI sign-in and must not be pointed elsewhere.";
const compatibleModelsTimeoutMs = 5_000;
const compatibleModelsMaxBytes = 2 * 1_024 * 1_024;

/**
 * A gateway's catalog is foreign input, so it is bounded twice: the parse
 * refuses a list no endpoint plausibly serves, and the descriptors are cut to
 * the protocol's own catalog cap after canonical folding, where the count that
 * has to fit is finally known.
 */
const compatibleModelListMaxEntries = 1_024;
const compatibleModelsMax = 256;

const CodexCompatibleModelListSchema = z.looseObject({
  data: z
    .array(z.looseObject({ id: z.string().trim().min(1).max(255) }))
    .max(compatibleModelListMaxEntries),
});

/**
 * A foreign endpoint's catalog comes from the endpoint itself. Codex's own
 * `model/list` answers with the bundled OpenAI catalog whatever the endpoint
 * is, so it would describe models this account cannot reach; there is no other
 * catalog to fall back to, and an endpoint that cannot be read is unavailable.
 */
async function inspectCodexCompatibleEndpoint(
  config: CodexHarnessConfig,
  context: HarnessInspectionContext,
  fetchModels: typeof fetch = fetch,
): Promise<HarnessInspectionResult> {
  if (context.providerState.kind !== "isolated") {
    return { detail: compatibleAmbientDetail, status: "unavailable" };
  }
  const baseUrl = config.baseUrl;
  if (baseUrl === undefined) {
    return {
      detail: "This account has no base URL for its OpenAI-compatible endpoint",
      status: "unavailable",
    };
  }
  const host = compatibleEndpointHost(baseUrl);
  await materializeCodexProviderHome(
    context.providerState,
    codexSourceSelection(config, context.sourceId),
    undefined,
  );
  const apiKey = await codexSourceApiKey(context.providerState).read();
  if (apiKey === undefined) {
    return {
      connections: [
        {
          authKind: "api-key",
          connectionSlot: "primary",
          label: host,
          status: "authentication-required",
        },
      ],
      detail: `Add an API key for ${host} before using this account`,
      setupMethods: [codexCompatibleApiKeySetupMethod],
      status: "authentication-required",
    };
  }
  let payload: unknown;
  try {
    const response = await fetchModels(`${baseUrl.replace(/\/+$/u, "")}/models`, {
      headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(compatibleModelsTimeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return compatibleEndpointUnavailable(host, `it answered HTTP ${response.status}`);
    }
    payload = await readBoundedJson(response, { maximumBytes: compatibleModelsMaxBytes });
  } catch (error) {
    return compatibleEndpointUnavailable(host, safeEndpointFailure(error));
  }
  const parsed = CodexCompatibleModelListSchema.safeParse(payload);
  if (!parsed.success) {
    return compatibleEndpointUnavailable(host, "its model list is not an OpenAI model list");
  }
  const models = compatibleModelDescriptors(
    parsed.data.data,
    compatibleModelHint(baseUrl, codexCompatibleSourceId),
  ).slice(0, compatibleModelsMax);
  if (models.length === 0) {
    return compatibleEndpointUnavailable(host, "it reported no models");
  }
  return {
    connections: [
      {
        authKind: "api-key",
        connectionSlot: "primary",
        label: host,
        logoutSupported: true,
        status: "connected",
      },
    ],
    detail: `${host} is reachable and ready`,
    models,
    setupMethods: [codexCompatibleApiKeySetupMethod],
    workerEligibility: workerEligibility("api-key"),
    status: "ready",
  };
}

function compatibleEndpointUnavailable(host: string, failure: string): HarnessInspectionResult {
  return {
    detail: `${host} did not return a model list: ${failure}`,
    setupMethods: [codexCompatibleApiKeySetupMethod],
    status: "unavailable",
  };
}

function safeEndpointFailure(error: unknown): string {
  if (error instanceof SyntaxError) return "its model list is not JSON";
  if (error instanceof Error && error.name === "TimeoutError") {
    return `it did not answer within ${compatibleModelsTimeoutMs / 1_000} seconds`;
  }
  return error instanceof Error ? error.message.slice(0, 200) : "it could not be reached";
}

function codexConnectionSummary(
  value: unknown,
  usage: HarnessObservedUsage | undefined,
): HarnessObservedConnection {
  const account =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const accountLabel = clampConnectionLabel(identityString(account.email));
  const authKind = codexAuthKind(identityString(account.type));
  const rawBilling =
    identityString(account.planType) ??
    identityString(account.subscriptionType) ??
    identityString(account.type);
  const billingLabel = rawBilling
    ? /api.?key/iu.test(rawBilling)
      ? "OpenAI API key"
      : rawBilling === "amazonBedrock"
        ? "Amazon Bedrock"
        : rawBilling === "gcp"
          ? "Google Cloud Vertex AI"
          : clampConnectionLabel(titleCase(rawBilling.replaceAll("_", " ")))
    : undefined;
  return {
    ...(accountLabel ? { accountLabel } : {}),
    ...(authKind ? { authKind } : {}),
    ...(billingLabel ? { billingLabel } : {}),
    connectionSlot: "primary",
    label: "Codex",
    logoutSupported: true,
    status: "connected" as const,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Codex names the account's own kind, so authorisation is read rather than
 * guessed from a plan label: a ChatGPT plan carries an identity and windows, a
 * key carries neither, and Bedrock/Vertex are the machine's cloud identities.
 */
function codexAuthKind(type: string | undefined): HarnessObservedConnection["authKind"] {
  switch (type) {
    case "chatgpt":
      return "subscription";
    case "apiKey":
      return "api-key";
    case "amazonBedrock":
    case "gcp":
      return "cloud-identity";
    default:
      return undefined;
  }
}

/**
 * Codex reports plan consumption per limit id. Only the account-wide reading
 * is kept: the per-id breakdown names provider-internal limits a reader cannot
 * act on, and credits are already carried by `billingLabel`.
 */
const CodexRateLimitWindowSchema = z.looseObject({
  resetsAt: z.number().nullish(),
  usedPercent: z.number(),
  windowDurationMins: z.number().nullish(),
});

const CodexRateLimitsResponseSchema = z.looseObject({
  rateLimits: z
    .looseObject({
      primary: CodexRateLimitWindowSchema.nullish(),
      rateLimitReachedType: z.string().nullish(),
      secondary: CodexRateLimitWindowSchema.nullish(),
      spendControlReached: z.boolean().nullish(),
    })
    .nullish(),
});

/**
 * Usage is an observation, never a precondition: an installation that predates
 * the method, an API-key account with no plan windows, and a shape this build
 * does not recognise all answer "no usage" rather than failing the inspection.
 */
async function readCodexUsage(client: CodexStdioClient): Promise<HarnessObservedUsage | undefined> {
  let response: unknown;
  try {
    response = await client.request("account/rateLimits/read", {});
  } catch {
    return undefined;
  }
  const parsed = CodexRateLimitsResponseSchema.safeParse(response);
  const limits = parsed.success ? parsed.data.rateLimits : null;
  if (!limits) return undefined;
  const windows: HarnessObservedUsageWindow[] = [limits.primary, limits.secondary].flatMap(
    (window) => (window ? codexUsageWindow(window) : []),
  );
  // A spend control cap has no rate-limit reset timer; represent it as its own
  // non-expiring account window so resetting an exhausted 5h/weekly window
  // never clears an active spending block.
  if (limits.spendControlReached === true) {
    windows.push({ label: "Spend limit", resetsAt: null, usedPercent: 100 });
  }
  const limitReached =
    (limits.rateLimitReachedType ?? null) !== null ||
    limits.spendControlReached === true ||
    windows.some((window) => window.usedPercent >= 100);
  if (windows.length === 0 && !limitReached) return undefined;
  return { limitReached, observedAt: new Date().toISOString(), windows };
}

function codexUsageWindow(
  window: z.infer<typeof CodexRateLimitWindowSchema>,
): readonly HarnessObservedUsageWindow[] {
  const minutes = window.windowDurationMins;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return [];
  if (!Number.isFinite(window.usedPercent)) return [];
  return [
    {
      label: codexUsageWindowLabel(minutes),
      resetsAt: codexResetTimestamp(window.resetsAt),
      usedPercent: Math.min(100, Math.max(0, window.usedPercent)),
    },
  ];
}

function codexUsageWindowLabel(minutes: number): string {
  const whole = Math.round(minutes);
  if (whole === 10_080) return "weekly";
  if (whole % 1_440 === 0) return `${whole / 1_440}d`;
  if (whole % 60 === 0) return `${whole / 60}h`;
  return `${whole}m`;
}

/** Codex reports the reset instant in unix seconds. */
function codexResetTimestamp(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const reset = new Date(value * 1_000);
  return Number.isNaN(reset.getTime()) ? null : reset.toISOString();
}

function identityString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * What every Codex process Opensteer starts is told on top of the person's own
 * configuration: only what keeps the Runner's engine and command environment
 * its own.
 */
function codexProcessArgs(
  providerState: Pick<HarnessProviderState, "kind">,
  worker = false,
): string[] {
  return [
    // An engine that updates itself while a Run uses it can end that Run.
    "-c",
    "check_for_update_on_startup=false",
    // The Runner owns the command environment. A login shell would replay the
    // machine's profile on every command; on macOS that reorders PATH behind
    // the system directories and the machine-access `ssh` shim loses to
    // /usr/bin/ssh, which is exactly the path the shim exists to intercept.
    "-c",
    "allow_login_shell=false",
    // The Runner injects browser and machine-access variables outside Codex's
    // small `core` set, so command shells inherit the full Runner environment.
    // Secrets remain excluded by exact name and by credential-shaped patterns.
    "-c",
    `shell_environment_policy.inherit=${JSON.stringify(codexShellEnvironmentInherit)}`,
    "-c",
    `shell_environment_policy.exclude=${JSON.stringify(codexShellEnvironmentExclude)}`,
    // A worker's process keeps the sign-in it is lent in memory only.
    ...(worker
      ? ["-c", 'cli_auth_credentials_store="ephemeral"']
      : codexCredentialStoreArgs(providerState)),
  ];
}

/**
 * An isolated profile keeps its credentials in its own home's `auth.json`
 * instead of the OS keyring keyed by `CODEX_HOME`; an ambient profile uses the
 * person's own store.
 */
function codexCredentialStoreArgs(providerState: Pick<HarnessProviderState, "kind">): string[] {
  return providerState.kind === "isolated" ? ["-c", 'cli_auth_credentials_store="file"'] : [];
}

/**
 * The rollout trees a Codex home must reach through the shared store. An
 * isolated profile keeps its own `auth.json` and links these two, which is what
 * makes two profiles signed into different accounts resume one conversation.
 */
const codexStoreLinkedEntries = ["sessions", "archived_sessions"] as const;

/**
 * Each profile keeps a private index because its recorded rollout paths reach
 * through its own home. Fresh homes skip bulk backfill; resume by id finds the
 * rollout in the shared tree and indexes it on demand.
 */
function codexSqliteHome(providerHome: string): string {
  return join(providerHome, "sqlite");
}

function isolatedCodexProviderHome(providerState: HarnessProviderState): string {
  const providerHome = providerState.providerHomeDirectory;
  if (!providerHome) throw new Error("Isolated Codex profile has no provider home");
  return resolve(providerHome);
}

const providerHomeMaterializations = new Map<string, Promise<void>>();
const providerHomesAwaitingSeed = new Set<string>();

type CodexHomePreparation = Pick<HarnessInspectionContext, "signal" | "workingDirectory"> & {
  readonly launch: CodexLaunch;
  readonly transport?: Partial<CodexTransport> | undefined;
};

interface CodexHomeSeed {
  readonly environment: Readonly<Record<string, string>>;
  readonly preparation: CodexHomePreparation;
}

/** Prepare the private index once, before Codex can see a potentially large session archive. */
async function prepareLinkedCodexHome(
  providerHome: string,
  providerState: HarnessProviderState,
  seed: CodexHomeSeed | undefined,
): Promise<void> {
  const sessions = await lstat(join(providerHome, "sessions")).catch((error: unknown) => {
    if (nodeErrorCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (sessions) return;
  const databases = await readdir(codexSqliteHome(providerHome));
  if (
    !providerHomesAwaitingSeed.has(providerHome) &&
    databases.some((name) => /^state_.*\.sqlite$/.test(name))
  )
    return;
  if (!seed) throw new Error("Codex home initialization context is required");
  // Retry an interrupted first start even if it already created the SQLite file.
  providerHomesAwaitingSeed.add(providerHome);
  await initializeCodexHome(providerState, seed.environment, seed.preparation);
  providerHomesAwaitingSeed.delete(providerHome);
}

const codexInitializedMarkerSchemaVersion = 1;

interface CodexInitializedMarker {
  readonly schemaVersion: typeof codexInitializedMarkerSchemaVersion;
  readonly effectiveCodexHome: string;
  readonly sqliteHome: string;
  readonly storeDirectory: string;
  readonly launchFingerprint: string;
}

const CodexInitializedMarkerSchema = z.object({
  schemaVersion: z.literal(codexInitializedMarkerSchemaVersion),
  effectiveCodexHome: z.string(),
  sqliteHome: z.string(),
  storeDirectory: z.string(),
  launchFingerprint: z.string(),
});

async function codexLaunchFingerprint(launch: CodexLaunch): Promise<string | undefined> {
  const realExecutable = await realpath(launch.executable).catch(() => launch.executable);
  const identity = await engineFileIdentity(realExecutable).catch(() => undefined);
  return identity && JSON.stringify([identity, launch.arguments]);
}

/**
 * The person's own Codex home, from the environment the engine runs in. Never
 * falls back to `os.homedir()`, so an absent or partial environment finds none
 * rather than the host's `~/.codex`.
 */
function codexAmbientHome(environment: Readonly<Record<string, string>>): string | undefined {
  const configured = environment.CODEX_HOME?.trim();
  if (configured) return configured;
  const home =
    environment.HOME?.trim() ||
    (process.platform === "win32"
      ? environment.USERPROFILE?.trim() ||
        (environment.HOMEDRIVE && environment.HOMEPATH
          ? `${environment.HOMEDRIVE}${environment.HOMEPATH}`.trim()
          : undefined)
      : undefined);
  return home ? join(home, ".codex") : undefined;
}

async function expectedCodexInitializedMarker(
  providerState: HarnessProviderState,
  environment: Readonly<Record<string, string>>,
  launch: CodexLaunch,
): Promise<CodexInitializedMarker | undefined> {
  const launchFingerprint = await codexLaunchFingerprint(launch);
  if (!launchFingerprint) return undefined;
  if (providerState.kind === "isolated") {
    const effectiveCodexHome = isolatedCodexProviderHome(providerState);
    return {
      schemaVersion: codexInitializedMarkerSchemaVersion,
      effectiveCodexHome,
      sqliteHome: codexSqliteHome(effectiveCodexHome),
      storeDirectory: resolve(providerState.store.directory),
      launchFingerprint,
    };
  }
  const ambientHome = codexAmbientHome(environment);
  if (!ambientHome) return undefined;
  const effectiveCodexHome = resolve(ambientHome);
  const configuredSqliteHome = environment.CODEX_SQLITE_HOME?.trim();
  return {
    schemaVersion: codexInitializedMarkerSchemaVersion,
    effectiveCodexHome,
    sqliteHome: configuredSqliteHome ? resolve(configuredSqliteHome) : effectiveCodexHome,
    storeDirectory: resolve(providerState.store.directory),
    launchFingerprint,
  };
}

function codexInitializedMarkerPath(
  providerState: Pick<HarnessProviderState, "privateStateRoot">,
  effectiveCodexHome: string,
): string {
  const digest = createHash("sha256")
    .update(resolve(effectiveCodexHome))
    .digest("hex")
    .slice(0, 16);
  return join(
    resolve(providerState.privateStateRoot),
    "codex-home-initialized",
    `${digest}.v1.json`,
  );
}

async function hasMatchingCodexInitializedMarker(
  providerState: Pick<HarnessProviderState, "privateStateRoot">,
  expected: CodexInitializedMarker,
): Promise<boolean> {
  const markerPath = codexInitializedMarkerPath(providerState, expected.effectiveCodexHome);
  try {
    const info = await stat(markerPath);
    if (!info.isFile() || info.size > 16 * 1_024) return false;
    const raw: unknown = JSON.parse(await readFile(markerPath, "utf8"));
    const parsed = CodexInitializedMarkerSchema.safeParse(raw);
    if (!parsed.success) return false;
    return (
      parsed.data.effectiveCodexHome === expected.effectiveCodexHome &&
      parsed.data.sqliteHome === expected.sqliteHome &&
      parsed.data.storeDirectory === expected.storeDirectory &&
      parsed.data.launchFingerprint === expected.launchFingerprint
    );
  } catch {
    return false;
  }
}

async function recordCodexHomeInitialized(
  providerState: HarnessProviderState,
  environment: Readonly<Record<string, string>>,
  launch: CodexLaunch,
  expectedBefore: CodexInitializedMarker,
): Promise<void> {
  const afterMarker = await expectedCodexInitializedMarker(providerState, environment, launch);
  if (
    !afterMarker ||
    afterMarker.effectiveCodexHome !== expectedBefore.effectiveCodexHome ||
    afterMarker.sqliteHome !== expectedBefore.sqliteHome ||
    afterMarker.storeDirectory !== expectedBefore.storeDirectory ||
    afterMarker.launchFingerprint !== expectedBefore.launchFingerprint
  ) {
    return;
  }
  const markerPath = codexInitializedMarkerPath(providerState, afterMarker.effectiveCodexHome);
  try {
    await mkdir(dirname(markerPath), { mode: 0o700, recursive: true });
    await replacePrivateFileAtomically(markerPath, `${JSON.stringify(afterMarker)}\n`);
  } catch {
    // Missing marker simply causes the next startup to run full Codex initialization.
  }
}

async function initializeCodexHome(
  providerState: HarnessProviderState,
  environment: Readonly<Record<string, string>>,
  preparation: CodexHomePreparation,
): Promise<void> {
  const client = await CodexStdioClient.start({
    appServerArgs: codexProcessArgs(providerState),
    transport: preparation.transport,
    cwd: preparation.workingDirectory,
    environment,
    launch: preparation.launch,
    onFailure: () => undefined,
    onMethodMessage: () => undefined,
    signal: preparation.signal,
  });
  try {
    await initializeCodexClient(
      client,
      {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "Opensteer", title: "Opensteer", version: "0.0.0" },
      },
      { timeoutMs: null },
    );
  } finally {
    await client.close();
  }
}

/**
 * Points an isolated profile's Codex home at the environment's shared session
 * store. Inspection, sign-in, and Runs of one profile reach this concurrently,
 * so materializations of one home are serialized in-process and every step
 * tolerates another process having already done it.
 */
async function materializeCodexProviderHome(
  providerState: HarnessProviderState,
  source: CodexSourceSelection | undefined,
  seed: CodexHomeSeed | undefined,
): Promise<void> {
  const providerHome = isolatedCodexProviderHome(providerState);
  const previous = providerHomeMaterializations.get(providerHome) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(() => materializeOnce(providerState, source, seed));
  providerHomeMaterializations.set(providerHome, current);
  try {
    await current;
  } finally {
    if (providerHomeMaterializations.get(providerHome) === current) {
      providerHomeMaterializations.delete(providerHome);
    }
  }
}

async function materializeOnce(
  providerState: HarnessProviderState,
  source: CodexSourceSelection | undefined,
  seed: CodexHomeSeed | undefined,
): Promise<void> {
  const providerHome = isolatedCodexProviderHome(providerState);
  await mkdir(providerHome, { mode: 0o700, recursive: true });
  await mkdir(codexSqliteHome(providerHome), { mode: 0o700, recursive: true });
  if (source?.sourceId === codexCompatibleSourceId && source.baseUrl !== undefined) {
    await replacePrivateFileAtomically(
      join(providerHome, "config.toml"),
      codexCompatibleConfigToml(source.baseUrl),
    );
  }
  const store = resolve(providerState.store.directory);
  // A profile whose own home is the store has nothing to overlay; linking an
  // entry to itself would destroy it.
  if (store === providerHome) return;
  if (source?.sourceId !== codexCompatibleSourceId)
    await prepareLinkedCodexHome(providerHome, providerState, seed);
  for (const entry of codexStoreLinkedEntries) {
    const target = join(store, entry);
    await mkdir(target, { mode: 0o700, recursive: true });
    await linkCodexStoreEntry(join(providerHome, entry), target);
  }
}

async function linkCodexStoreEntry(linkPath: string, target: string): Promise<void> {
  const existing = await lstat(linkPath).catch((error: unknown) => {
    if (nodeErrorCode(error) === "ENOENT") return undefined;
    throw error;
  });
  if (existing?.isSymbolicLink()) {
    if (await linkNames(linkPath, target)) return;
    const previousTarget = resolve(dirname(linkPath), await readlink(linkPath));
    const previous = await lstat(previousTarget).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return undefined;
      throw error;
    });
    if (previous?.isDirectory()) {
      await mergeDirectoryInto(previousTarget, target);
    } else if (previous) {
      throw codexStoreConflict(linkPath, target);
    }
    await unlink(linkPath);
  } else if (existing?.isDirectory()) {
    // A profile materialized before the store existed owns real rollout files.
    // They are the person's history, so they are merged into the store rather
    // than discarded, and never overwrite a file the store already holds.
    await mergeDirectoryInto(linkPath, target);
    await rm(linkPath, { force: true, recursive: true });
  } else if (existing) {
    throw new OpensteerError({
      code: "harness_error",
      message: `Codex provider home entry ${linkPath} is a file and cannot link to the shared session store`,
    });
  }
  try {
    await linkDirectory(target, linkPath);
  } catch (error) {
    if (nodeErrorCode(error) !== "EEXIST") throw error;
    // Another process may have won the race, but only its exact store link is
    // safe to accept as the completed materialization.
    const winner = await lstat(linkPath);
    if (!winner.isSymbolicLink() || !(await linkNames(linkPath, target))) {
      throw codexStoreConflict(linkPath, target);
    }
  }
}

/**
 * Moves a legacy rollout tree into the store. Files are hard-linked so an
 * existing store file is never replaced. An identical collision is already a
 * counterpart; a divergent collision stops the migration so the caller keeps
 * the complete legacy tree for recovery. Nothing is deleted here: the caller
 * removes the source only after every entry has a counterpart in the store.
 */
async function mergeDirectoryInto(source: string, destination: string): Promise<void> {
  let realSource: string;
  try {
    realSource = await realpath(source);
  } catch (error) {
    // Another process finished this merge and removed the source already.
    if (nodeErrorCode(error) === "ENOENT") return;
    throw error;
  }
  await mergeEntriesInto(source, destination, { destination, realSource, source });
}

interface StoreMergeRoots {
  readonly destination: string;
  readonly realSource: string;
  readonly source: string;
}

async function mergeEntriesInto(
  source: string,
  destination: string,
  roots: StoreMergeRoots,
): Promise<void> {
  await mkdir(destination, { mode: 0o700, recursive: true });
  let entries: Dirent[];
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await mergeEntriesInto(from, to, roots);
      continue;
    }
    if (entry.isSymbolicLink()) {
      await copyStoreLink(from, to, roots);
      continue;
    }
    if (!entry.isFile()) throw codexStoreConflict(from, to);
    try {
      await link(from, to);
    } catch (error) {
      if (nodeErrorCode(error) === "EEXIST") {
        if (!(await filesEqual(from, to))) throw codexStoreConflict(from, to);
        continue;
      }
      // A store on another filesystem can be reached only by copying.
      if (nodeErrorCode(error) !== "EXDEV") throw error;
      try {
        await copyFile(from, to, constants.COPYFILE_EXCL);
      } catch (copyError) {
        if (nodeErrorCode(copyError) !== "EEXIST") throw copyError;
        if (!(await filesEqual(from, to))) throw codexStoreConflict(from, to);
      }
    }
  }
}

/**
 * Recreates the link at `from` as `to`, never replacing an existing entry. A
 * link into the legacy tree, which the caller then deletes, leads to its store
 * counterpart instead. POSIX keeps a relative link relative; Windows makes a
 * directory link a junction, since a standard user cannot create a symlink.
 */
async function copyStoreLink(from: string, to: string, roots: StoreMergeRoots): Promise<void> {
  const value = await readlink(from);
  const target = await migratedLinkTarget(resolve(dirname(from), value), roots);
  const junction =
    process.platform === "win32" && (await stat(from).catch(() => undefined))?.isDirectory();
  try {
    if (junction) await linkDirectory(target, to);
    else await symlink(isAbsolute(value) ? target : relative(dirname(to), target) || ".", to);
  } catch (error) {
    if (nodeErrorCode(error) !== "EEXIST") throw error;
    const existing = await lstat(to);
    if (!existing.isSymbolicLink() || !(await linkNames(to, target))) {
      throw codexStoreConflict(from, to);
    }
  }
}

async function migratedLinkTarget(named: string, roots: StoreMergeRoots): Promise<string> {
  const lexical = pathWithin(roots.source, named);
  if (lexical !== undefined) return join(roots.destination, lexical);
  const real = await realpath(named).catch((error: unknown) => {
    if (nodeErrorCode(error) === "ENOENT") return undefined;
    throw error;
  });
  const reached = real === undefined ? undefined : pathWithin(roots.realSource, real);
  return reached === undefined ? named : join(roots.destination, reached);
}

function pathWithin(root: string, path: string): string | undefined {
  const inner = relative(root, path);
  if (inner === ".." || inner.startsWith(`..${sep}`) || isAbsolute(inner)) return undefined;
  return inner;
}

function codexStoreConflict(source: string, destination: string): OpensteerError {
  return new OpensteerError({
    code: "harness_error",
    message: `Codex session store migration found conflicting entries at ${source} and ${destination}`,
  });
}

async function filesEqual(leftPath: string, rightPath: string): Promise<boolean> {
  const [left, right] = await Promise.all([open(leftPath, "r"), open(rightPath, "r")]);
  try {
    const [leftStat, rightStat] = await Promise.all([left.stat(), right.stat()]);
    if (leftStat.size !== rightStat.size) return false;
    const leftBuffer = Buffer.allocUnsafe(64 * 1024);
    const rightBuffer = Buffer.allocUnsafe(64 * 1024);
    for (let position = 0; position < leftStat.size; position += leftBuffer.length) {
      const length = Math.min(leftBuffer.length, leftStat.size - position);
      const [leftRead, rightRead] = await Promise.all([
        left.read(leftBuffer, 0, length, position),
        right.read(rightBuffer, 0, length, position),
      ]);
      if (
        leftRead.bytesRead !== length ||
        rightRead.bytesRead !== length ||
        !leftBuffer.subarray(0, length).equals(rightBuffer.subarray(0, length))
      ) {
        return false;
      }
    }
    return true;
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
}

/**
 * What one account's source means to a Codex process: which endpoint the
 * profile talks to, and the base URL a compatible endpoint was configured
 * with. `undefined` asks for the home's paths without reconfiguring it — the
 * sandbox replay for a Run's model commands issues no model request of its own
 * and must not rewrite a home a live session is reading.
 */
interface CodexSourceSelection {
  readonly baseUrl: string | undefined;
  readonly sourceId: string;
}

function codexSourceSelection(config: CodexHarnessConfig, sourceId: string): CodexSourceSelection {
  return { baseUrl: config.baseUrl, sourceId };
}

/** The Codex provider entry a compatible endpoint is driven through. */
const codexCompatibleProviderName = "opensteer";
const codexSourceApiKeyEnvironmentVariable = "OPENSTEER_SOURCE_API_KEY";
/**
 * Preserve the Runner's command capabilities while keeping credentials out of
 * model-executed commands. Codex matches the exclusions as glob patterns.
 */
const codexShellEnvironmentInherit = "all";
const codexShellEnvironmentExclude = [
  codexSourceApiKeyEnvironmentVariable,
  "*KEY*",
  "*TOKEN*",
  "*SECRET*",
] as const;
const codexSourceApiKeyFileName = ".opensteer-source-api-key";
const codexSourceApiKeyMaxBytes = 8 * 1_024;

/**
 * The isolated home's own configuration for a foreign endpoint. The key is
 * named, never written: Codex reads it from the process environment, so the
 * file on disk stays free of the secret even though it names the variable.
 */
function codexCompatibleConfigToml(baseUrl: string): string {
  return [
    `model_provider = ${JSON.stringify(codexCompatibleProviderName)}`,
    "",
    `[model_providers.${codexCompatibleProviderName}]`,
    `name = ${JSON.stringify(compatibleEndpointHost(baseUrl))}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    `env_key = ${JSON.stringify(codexSourceApiKeyEnvironmentVariable)}`,
    'wire_api = "responses"',
    "",
  ].join("\n");
}

/** The endpoint's key, in the profile's own home and nowhere else. */
function codexSourceApiKey(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, codexSourceApiKeyFileName, {
    description: "endpoint API key",
    maximumBytes: codexSourceApiKeyMaxBytes,
  });
}

// The pinned app-server ignores CODEX_API_KEY at startup. Give it the
// key over its private protocol only, once it confirms in-memory storage.
function codexWorkerEnvironment(base: Readonly<Record<string, string>>) {
  const environment = { ...base };
  delete environment.CODEX_API_KEY;
  delete environment.CODEX_HOME;
  delete environment.CODEX_SQLITE_HOME;
  return environment;
}

function codexAuthFile(providerState: HarnessProviderState): string {
  return join(providerState.providerHomeDirectory ?? providerState.store.directory, "auth.json");
}

export const codexCliVersion = { args: ["--version"], pattern: /codex-cli\s+(\d+\.\d+\.\d+)/m };

// Standalone adapters have no Runner registry. Keep their environments separate.
const standaloneVersions = new WeakMap<object, EngineInstallationResolver>();
function workerVersion(
  launch: CodexLaunch,
  executable: string,
  environment: Readonly<Record<string, string>>,
) {
  let versions = launch.versions ?? standaloneVersions.get(environment);
  if (!versions) {
    versions = new EngineInstallationResolver({ environment });
    standaloneVersions.set(environment, versions);
  }
  return versions.readVersion(executable, {
    executableName: "Codex",
    minimumVersion: harnessMinimumVersion("codex"),
    version: codexCliVersion,
  });
}

/** The exact file a launch starts. */
function codexExecutable(
  { executable }: CodexLaunch,
  environment: Readonly<Record<string, string>>,
): string {
  if (isAbsolute(executable)) return executable;
  return (
    resolveCommand(executable, {
      cwd: process.cwd(),
      environment,
      platform: hostCommandPlatform(),
    })?.path ?? executable
  );
}

/** How long placing a Run waits for a renewal; the Runner allows three seconds in all. */
const placementRenewalWaitMs = 2_000;

/** An installed Codex, examined as a Run on a worker starts it and signs it in. */
export function codexWorkerEngine(
  launch: CodexLaunch,
  transport: CodexTransport,
  { environment, providerState }: Pick<HarnessWorkerContext, "environment" | "providerState">,
): WorkerEngine {
  const executable = codexExecutable(launch, environment);
  return {
    name: "Codex",
    executable,
    // 2: the computer's own copy must also be seen to renew a sign-in.
    revision: 2,
    version: () => workerVersion(launch, executable, environment),
    examine: (examination) =>
      examineCodexHostTokens({
        ...examination,
        environment: codexWorkerEnvironment(environment),
        async start({ hostSignIn, onStarted, overrides, ...options }) {
          const server = await CodexAppServer.start({
            ...options,
            appServerArgs: [...codexProcessArgs(providerState, true), ...overrides],
            // It holds no conversation to finish saving.
            transport: { ...transport, shutdownGraceMs: 1_000 },
            launch,
            wrapProcessLaunch: examination.wrapProcessLaunch,
            dedicated: true,
          });
          onStarted(server);
          try {
            await signInWithHostTokens(server.client, hostSignIn, options.cwd, transport);
          } catch (error) {
            await server.close();
            throw error;
          }
          return server;
        },
        renewal: (home, surroundings) =>
          codexRenewal({
            environment: surroundings,
            // This account's kind of home, in the check's folder.
            providerState: {
              ...providerState,
              privateStateRoot: examination.directory,
              providerHomeDirectory: providerState.kind === "isolated" ? home : undefined,
              store: { id: "engine-check", directory: home },
            },
            source: { sourceId: "openai", baseUrl: undefined },
            launch,
            transport: { ...transport, shutdownGraceMs: 1_000 },
            workingDirectory: examination.directory,
            wrapProcessLaunch: examination.wrapProcessLaunch,
            signal: examination.signal,
          }),
      }),
  };
}

/**
 * A file login may contain both token and account metadata. Never forward the
 * file. An API key goes to the worker as is. A ChatGPT sign-in is renewed only
 * on the computer: the app-server Opensteer starts on a worker is signed in
 * over its own protocol with the computer's current access token, in memory,
 * and asks this Runner for a newer one (`account/chatgptAuthTokens/refresh`);
 * see `CodexHostSignIn`. The sign-in file stays in the shared home, which the
 * worker mounts; that app-server is pointed away from it.
 */
async function codexWorkerSignIn(
  { engineVerdicts, providerState }: HarnessWorkerContext,
  source: CodexSourceSelection,
  engine: WorkerEngine,
  renewal: () => Promise<CodexRenewal>,
): Promise<Pick<HarnessWorkerLaunch, "credentials" | "signInRefused"> | undefined> {
  if (source.sourceId === codexCompatibleSourceId) {
    const key = await codexSourceApiKey(providerState).read();
    return key ? { credentials: { [codexSourceApiKeyEnvironmentVariable]: key } } : undefined;
  }
  const invalid = () => new Error("Cannot read Codex sign-in");
  const text = await readPrivateFileText(codexAuthFile(providerState), 128 * 1024, {
    exposed: invalid,
    invalid,
  });
  if (!text) return undefined;
  const auth: unknown = JSON.parse(text);
  if (!isRecord(auth)) return undefined;
  if (auth.tokens != null || auth.auth_mode === "chatgpt") {
    if (!(await readCodexHostTokens(codexAuthFile(providerState)))) return undefined;
    // An engine not seen to take the sign-in this way keeps its runs on the computer.
    if (!(await engineVerdicts?.placeable(engine))) return undefined;
    // A sign-in this computer cannot renew just now would fail the Run on a
    // worker. On the computer Codex has its own ways to renew it.
    const usable = async () => {
      const tokens = await readCodexHostTokens(codexAuthFile(providerState));
      return tokens !== undefined && codexTokenUsable(tokens.accessToken);
    };
    if (!(await usable())) {
      await renewCodexHostSignIn(
        codexAuthFile(providerState),
        await renewal(),
        placementRenewalWaitMs,
      );
      if (!(await usable())) return undefined;
    }
    return {
      credentials: {},
      signInRefused: (pauseMs) => engineVerdicts?.distrust(engine, pauseMs),
    };
  }
  if (auth.auth_mode != null && auth.auth_mode !== "apikey") return undefined;
  const key = auth.OPENAI_API_KEY;
  return typeof key === "string" && key.trim()
    ? { credentials: { CODEX_API_KEY: key } }
    : undefined;
}

interface CodexRenewalInput {
  readonly environment: Readonly<Record<string, string>>;
  readonly providerState: HarnessProviderState;
  readonly source: CodexSourceSelection;
  readonly launch: CodexLaunch;
  readonly transport: CodexTransport;
  readonly workingDirectory: string;
  /** The self-check's containment. */
  readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
  /** The end of the self-check's time, or a renewal given up on. */
  readonly signal?: AbortSignal;
}

/**
 * The exact copy of Codex that Runs use, set up to renew one account's
 * sign-in. The self-check builds its renewal here too, so a copy is trusted
 * only for what was seen of it.
 */
async function codexRenewal({
  log,
  ...input
}: CodexRenewalInput & { readonly log?: HarnessLog | undefined }): Promise<CodexRenewal> {
  const found = codexExecutable(input.launch, input.environment);
  // An update moves the link it was found by; the copy itself stays.
  const executable = await realpath(found).catch(() => found);
  const currentVersion = () => workerVersion(input.launch, executable, input.environment);
  const version = await currentVersion();
  // One that was abandoned may still answer while the next is under way.
  let latest: { answered: boolean } = { answered: false };
  return {
    start: async (givenUp) => {
      const attempt = { answered: false };
      latest = attempt;
      if ((await currentVersion()) !== version) throw new CodexReplacedError();
      await renewCodexSignIn({
        ...input,
        launch: { ...input.launch, executable },
        signal: input.signal ? AbortSignal.any([input.signal, givenUp]) : givenUp,
      });
      attempt.answered = true;
    },
    // Only what this Runner knows itself: Codex's own words may quote its provider.
    finished: ({ abandoned, elapsedMs, error, renewed }) =>
      log?.(renewed ? "info" : "warn", "codex.sign-in-renewal", {
        executable,
        version: version ?? null,
        answered: latest.answered,
        ...(abandoned ? { abandoned } : {}),
        elapsedMs,
        expiryMoved: renewed,
        ...(error instanceof CodexReplacedError ? { error: error.message } : {}),
      }),
  };
}

class CodexReplacedError extends Error {
  constructor() {
    super("The Codex chosen for this sign-in is no longer the one installed");
  }
}

/**
 * Has the computer's own Codex renew its ChatGPT sign-in: the same start as
 * inspecting the account, asking `account/read` for its ordinary refresh.
 * Once asked, Codex is left to answer however long it takes: the provider may
 * already have retired the old sign-in before Codex has written the new one.
 * Only `signal` ends it.
 * Runs only through the sign-in's one coordinator (`CodexHostSignIn`).
 */
export async function renewCodexSignIn(input: CodexRenewalInput): Promise<void> {
  input.signal?.throwIfAborted();
  const lifetime = new AbortController();
  const stop = () => lifetime.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", stop, { once: true });
  let client: CodexStdioClient | undefined;
  try {
    const { launch, transport, providerState, workingDirectory } = input;
    const environment = await codexProcessEnvironment(
      input.environment,
      providerState,
      input.source,
      { launch, transport, signal: lifetime.signal, workingDirectory },
    );
    client = await CodexStdioClient.start({
      appServerArgs: codexProcessArgs(providerState),
      transport,
      cwd: workingDirectory,
      environment,
      launch,
      onFailure: () => undefined,
      onMethodMessage: () => undefined,
      ...(input.wrapProcessLaunch ? { wrapProcessLaunch: input.wrapProcessLaunch } : {}),
      signal: lifetime.signal,
    });
    await initializeCodexClient(
      client,
      {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "Opensteer", title: "Opensteer", version: "0.0.0" },
      },
      { verifyVersion: false },
    );
    await client.request("account/read", { refreshToken: true }, null);
  } finally {
    input.signal?.removeEventListener("abort", stop);
    lifetime.abort(new Error("Codex renewal completed"));
    await client?.close().catch(() => undefined);
  }
}

export async function codexWorkerLaunch(
  context: HarnessWorkerContext,
  source: CodexSourceSelection,
  engine: WorkerEngine,
  renewal: () => Promise<CodexRenewal>,
): Promise<HarnessWorkerLaunch | undefined> {
  const signIn = await codexWorkerSignIn(context, source, engine, renewal);
  if (!signIn) return undefined;
  let config = "";
  if (context.providerState.kind === "ambient") {
    const home = codexAmbientHome(context.environment);
    const ambient = home === undefined ? undefined : await codexWorkerConfigToml(home);
    if (ambient === undefined) return undefined;
    config = ambient;
  } else if (source.sourceId === codexCompatibleSourceId && source.baseUrl) {
    config = codexCompatibleConfigToml(source.baseUrl);
  }
  return {
    ...signIn,
    executable: engine.executable,
    store: context.providerState.store.directory,
    homeVariable: "CODEX_HOME",
    directories: { CODEX_SQLITE_HOME: "sqlite" },
    links: codexStoreLinkedEntries,
    files: { "config.toml": config },
  };
}

/** Signs a worker's app-server in, in memory only, with the computer's current access token. */
async function signInWithHostTokens(
  client: CodexStdioClient,
  hostSignIn: CodexHostSignIn,
  cwd: string,
  transport: CodexTransport,
): Promise<void> {
  const configRead = requireObject(
    await client.request("config/read", { cwd, includeLayers: false }, transport.startupTimeoutMs),
    "config/read result",
  );
  const effectiveConfig = requireObject(configRead.config, "config/read result.config");
  if (effectiveConfig.cli_auth_credentials_store !== "ephemeral")
    throw protocolError("Codex could not keep the worker sign-in in memory");
  const tokens = await hostSignIn.current();
  const login = await client
    .request(
      "account/login/start",
      { type: "chatgptAuthTokens", ...tokens },
      transport.startupTimeoutMs,
    )
    .catch((error: unknown) => {
      // Codex's own answer, as opposed to a process that is gone or too slow.
      if (!(error instanceof OpensteerError) || error.details?.rpcCode === undefined) throw error;
      throw protocolError(error.message, {
        cause: error,
        details: { rpcCode: error.details.rpcCode, workerSignIn: "refused" },
      });
    });
  if (requireObject(login, "worker sign-in").type !== "chatgptAuthTokens")
    throw protocolError("Codex did not accept the worker sign-in", {
      details: { workerSignIn: "refused" },
    });
}

/**
 * The environment a Codex process of this profile runs in. An ambient profile
 * is the person's own Codex, so its environment is theirs, `CODEX_HOME`
 * included; an isolated profile runs in the home Opensteer keeps for it.
 */
async function codexProcessEnvironment(
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
  source: CodexSourceSelection | undefined,
  preparation: CodexHomePreparation,
): Promise<Readonly<Record<string, string>>> {
  if (providerState.kind === "ambient") return environment;
  const providerHome = isolatedCodexProviderHome(providerState);
  const processEnvironment = {
    ...environment,
    CODEX_HOME: providerHome,
    CODEX_SQLITE_HOME: codexSqliteHome(providerHome),
  };
  await materializeCodexProviderHome(providerState, source, {
    environment: processEnvironment,
    preparation,
  });
  // Every Codex process this profile launches — inspection and Runs alike —
  // carries the endpoint's key, because the home's config.toml names the
  // variable rather than the secret.
  const apiKey =
    source?.sourceId === codexCompatibleSourceId
      ? await codexSourceApiKey(providerState).read()
      : undefined;
  return {
    ...processEnvironment,
    ...(apiKey === undefined ? {} : { [codexSourceApiKeyEnvironmentVariable]: apiKey }),
  };
}

async function drainProcessOutput(process: SupervisedProcess): Promise<void> {
  await Promise.all([drainAsyncOutput(process.stdout), drainAsyncOutput(process.stderr)]);
}

/**
 * Everything of a Run its conversation carries, so a process shared by an
 * account's Runs holds none of it: the command environment and Opensteer's MCP
 * servers with this Run's token. Everything else is the person's own
 * configuration, which `developerInstructions` reports for a call to keep.
 */
async function codexThreadRuntimeConfig(
  client: CodexStdioClient,
  context: HarnessSessionContext,
  timeoutMs: number,
): Promise<{
  readonly config: JsonObject;
  readonly configDigest: string;
  readonly summary: string;
  readonly developerInstructions: string | undefined;
}> {
  const configRead = requireObject(
    await client.request(
      "config/read",
      { cwd: context.workspacePath, includeLayers: false },
      timeoutMs,
    ),
    "config/read result",
  );
  const effectiveConfig = requireObject(configRead.config, "config/read result.config");
  assertCodexCommandEnvironment(effectiveConfig);
  if (context.worker && context.environment.CODEX_API_KEY) {
    if (effectiveConfig.cli_auth_credentials_store !== "ephemeral")
      throw protocolError("Codex could not keep the worker sign-in in memory");
    client.registerDiagnosticSecret(context.environment.CODEX_API_KEY);
    const login = await client.request(
      "account/login/start",
      { type: "apiKey", apiKey: context.environment.CODEX_API_KEY },
      timeoutMs,
    );
    if (requireObject(login, "worker sign-in").type !== "apiKey")
      throw protocolError("Codex did not accept the worker sign-in");
  }
  const configuredMcpServers = isRecord(effectiveConfig.mcp_servers)
    ? effectiveConfig.mcp_servers
    : {};
  const opensteerServers = codexMcpTools(context.agentTools.tools);

  // Codex merges a conversation's MCP table into a configured server of the
  // same name key by key, so Opensteer's URL wins over a URL server's, while a
  // server that runs a command would end up with both and fail to load.
  for (const name of opensteerServers.keys()) {
    const theirs = configuredMcpServers[name];
    if (isRecord(theirs) && "command" in theirs) {
      throw new OpensteerError({
        code: "conflict",
        message: `Your Codex configuration has an MCP server named ${name} that runs a command. Opensteer's own server uses that name, so rename yours (codex mcp remove ${name}, then add it again under another name).`,
      });
    }
  }

  const runtimeConfig: JsonObject = {
    ...codexThreadRuntimeDefaults,
    allow_login_shell: false,
    // Codex applies these after its exclusions; none is a credential.
    "shell_environment_policy.set": { ...context.commandEnvironment },
  };
  // Codex refuses a conversation that turns off a server it has no definition of.
  for (const name of context.mcpServersOff ?? []) {
    if (name in configuredMcpServers && codexCanLeaveOutMcpServer(name))
      runtimeConfig[codexMcpConfigPath(name, "enabled")] = false;
  }
  setOpensteerMcpServers(runtimeConfig, context);
  for (const name of opensteerServers.keys()) {
    if (name in configuredMcpServers) {
      runtimeConfig[codexMcpConfigPath(name, "disabled_tools")] = [];
    }
  }
  return {
    config: runtimeConfig,
    configDigest: codexConfigDriftDigest(effectiveConfig),
    summary: optionalString(effectiveConfig.model_reasoning_summary) ?? "auto",
    developerInstructions:
      typeof effectiveConfig.developer_instructions === "string"
        ? effectiveConfig.developer_instructions
        : undefined,
  };
}

/** Opensteer's own MCP servers for this conversation, whichever configuration it has. */
function setOpensteerMcpServers(runtimeConfig: JsonObject, context: HarnessSessionContext): void {
  for (const [name, tools] of codexMcpTools(context.agentTools.tools)) {
    runtimeConfig[codexMcpConfigPath(name, "url")] = context.agentTools.url;
    // Codex reads a bearer variable from its own process, which other Runs
    // share; the header belongs to this conversation alone.
    runtimeConfig[codexMcpConfigPath(name, "http_headers")] = {
      Authorization: `Bearer ${context.agentTools.token}`,
    };
    runtimeConfig[codexMcpConfigPath(name, "enabled_tools")] = tools;
    runtimeConfig[codexMcpConfigPath(name, "default_tools_approval_mode")] = "approve";
    runtimeConfig[codexMcpConfigPath(name, "required")] = true;
    runtimeConfig[codexMcpConfigPath(name, "tool_timeout_sec")] = heldToolCallTimeoutMs / 1_000;
    runtimeConfig[codexMcpConfigPath(name, "enabled")] = true;
    if (name === "opensteer-direct") {
      runtimeConfig[codexMcpConfigPath(name, "omit_tools_from")] = ["code_mode", "deferred"];
    }
  }
  runtimeConfig[codexMcpConfigPath("opensteer", "tools.computer_use.output_token_limit")] =
    codexComputerUseOutputTokenLimit;
}

/** What a model's commands start with is the Runner's, whichever configuration the Run has. */
function assertCodexCommandEnvironment(config: JsonObject): void {
  if (config.allow_login_shell !== false) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Local Codex policy prevents Opensteer from running commands outside a login shell",
    });
  }
  if (!codexShellEnvironmentPolicyApplied(config.shell_environment_policy)) {
    throw new OpensteerError({
      code: "forbidden",
      message:
        "Local Codex policy prevents Opensteer from keeping credentials out of the shell environment",
    });
  }
}

const CodexShellEnvironmentPolicySchema = z.looseObject({
  exclude: z.array(z.string()),
  inherit: z.literal(codexShellEnvironmentInherit),
});

/** Extra exclusions are safe; a broader inheritance mode or missing exclusion is not. */
function codexShellEnvironmentPolicyApplied(value: unknown): boolean {
  const policy = CodexShellEnvironmentPolicySchema.safeParse(value);
  return (
    policy.success &&
    codexShellEnvironmentExclude.every((pattern) => policy.data.exclude.includes(pattern))
  );
}

/** Every skill Codex discovers for a folder, each turned off, for a thread that uses none. */
async function codexSkillsDisabled(
  client: CodexStdioClient,
  workspacePath: string,
  timeoutMs: number,
): Promise<readonly JsonObject[]> {
  const response = requireObject(
    await client.request("skills/list", { cwds: [workspacePath], forceReload: true }, timeoutMs),
    "skills/list result",
  );
  if (!Array.isArray(response.data) || response.data.length !== 1) {
    throw protocolError("Codex skills/list must return exactly one workspace entry");
  }
  const entry = requireObject(response.data[0], "skills/list workspace entry");
  if (!Array.isArray(entry.skills)) {
    throw protocolError("Codex skills/list workspace entry.skills must be an array");
  }
  return entry.skills.map((value, index) => ({
    enabled: false,
    path: requireString(
      requireObject(value, `skills/list skill ${index}`).path,
      `skills/list skill ${index}.path`,
    ),
  }));
}

/**
 * Tools whose call can stay open while a person answers are called directly, outside Codex's
 * script wrapper and tool deferral: a held call inside a script would end with the script. The
 * plugin execution tools hold too, and plugin_execute is itself a program, so wrapping it would
 * put one program in a string inside another.
 */
function codexMcpTools(tools: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const requestTools = new Set<string>([
    ...requestToolNames,
    "opensteer_task_wait",
    "opensteer_delegation_wait",
    "plugin_call",
    "plugin_execute",
    "plugin_resume",
  ]);
  const directTools = tools.filter((tool) => requestTools.has(tool));
  return new Map([
    ["opensteer", tools.filter((tool) => !requestTools.has(tool))],
    ...(directTools.length > 0 ? [["opensteer-direct", directTools] as const] : []),
  ]);
}

/** How many pages of MCP server statuses are read looking for Opensteer's own. */
const mcpStatusPageLimit = 64;

/**
 * Opensteer's servers are connected with exactly the tools this Run has.
 *
 * Codex refuses by itself to open a conversation while a server marked `required` is down, but one
 * its policy does not allow it leaves out without a word, and a tool the policy turns off or an
 * older Host does not serve is simply absent. Asking by name reads the connection the conversation
 * already has, so the person's own servers are neither waited for nor started a second time.
 */
async function assertOpensteerMcpServers(
  client: CodexStdioClient,
  threadId: string,
  context: HarnessSessionContext,
  timeoutMs: number,
): Promise<void> {
  const expected = codexMcpTools(context.agentTools.tools);
  const missing = new Set(expected.keys());
  for (const serverName of missing) {
    let cursor: string | undefined;
    // A Codex from before `serverName` ignores it and pages through every server instead, so its
    // first pages can answer for both of Opensteer's.
    for (let page = 0; missing.size > 0 && page < mcpStatusPageLimit; page += 1) {
      const response = requireObject(
        await client.request(
          "mcpServerStatus/list",
          {
            detail: "toolsAndAuthOnly",
            serverName,
            threadId,
            ...(cursor === undefined ? {} : { cursor }),
          },
          timeoutMs,
        ),
        "mcpServerStatus/list result",
      );
      if (!Array.isArray(response.data)) {
        throw protocolError("Codex returned an invalid MCP server inventory");
      }
      response.data.forEach((value, index) => {
        const status = requireObject(value, `MCP server status ${index}`);
        const name = requireString(status.name, `MCP server ${index}.name`);
        const planned = expected.get(name);
        // Null says Codex is not connected; an older Codex does not have the field.
        if (!planned || status.serverInfo === null) return;
        const actual = Object.keys(requireObject(status.tools, `MCP server ${name}.tools`));
        const missingTools = planned.filter((tool) => !actual.includes(tool));
        const extraTools = actual.filter((tool) => !planned.includes(tool));
        const toolsError = optionalString(status.toolsError);
        if (toolsError || missingTools.length > 0 || extraTools.length > 0) {
          throw protocolError(
            "Codex has different Opensteer tools than this task needs. Update Opensteer on every computer and try again. If that does not help, a setting or policy of this Codex may turn some of them off.",
            {
              details: {
                extraTools,
                missingTools,
                server: name,
                ...(toolsError ? { toolsError } : {}),
              },
            },
          );
        }
        missing.delete(name);
      });
      if (response.nextCursor === null || response.nextCursor === undefined) break;
      cursor = requireString(response.nextCursor, "mcpServerStatus/list nextCursor");
    }
    if (missing.has(serverName)) {
      throw protocolError(
        "Codex opened the conversation without Opensteer's tools. Try again. If that does not help, a setting or policy of this Codex may not allow them.",
        { details: { missingServers: [...missing] } },
      );
    }
  }
}

function codexMcpConfigPath(name: string, property: string): string {
  return `mcp_servers.${codexConfigSegment(name)}.${property}`;
}

function codexConfigSegment(name: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(name) ? name : JSON.stringify(name);
}

/**
 * The string this account's endpoint answers to. A compatible endpoint spells
 * its models its own way ("meta-llama/llama-4-maverick:free"); the catalog
 * folds that onto the canonical pair so one model is one row everywhere, and
 * keeps the original here so the turn still names something Codex can resolve.
 */
function harnessModelId(selection: ModelSelection): string {
  return selection.nativeModelId ?? selection.modelId;
}

function threadStartupOptions(context: HarnessSessionContext): JsonObject {
  const access = codexAccessModeConfiguration(context.accessMode, context.writableRoots);
  return {
    approvalPolicy: access.approvalPolicy,
    approvalsReviewer: access.approvalsReviewer,
    cwd: context.workspacePath,
    model: harnessModelId(context.modelSelection),
    // Codex's own sandbox: a thread starts read-only and each turn states its
    // policy; a voice call starts no turns of its own, so it starts with its mode's.
    sandbox: context.voiceCall
      ? context.accessMode === "full-access"
        ? "danger-full-access"
        : context.accessMode === "approval-required"
          ? "read-only"
          : "workspace-write"
      : "read-only",
  };
}

function turnOverrides(
  context: Pick<
    HarnessSessionContext,
    "accessMode" | "modelSelection" | "workspacePath" | "writableRoots"
  >,
  summary: string,
): JsonObject {
  const { options } = context.modelSelection;
  const reasoningEffort = options[codexEffortOptionId];
  const serviceTier = options[codexSpeedOptionId];
  const access = codexAccessModeConfiguration(context.accessMode, context.writableRoots);
  return {
    summary,
    approvalPolicy: access.approvalPolicy,
    approvalsReviewer: access.approvalsReviewer,
    cwd: context.workspacePath,
    model: harnessModelId(context.modelSelection),
    ...(typeof reasoningEffort === "string" ? { effort: reasoningEffort } : {}),
    // A thread keeps the last tier it was given, so every turn states one. The
    // Host states a listed option's default when a selection names none, so
    // null reaches Codex only for a model that offers no tier, and clears it.
    serviceTier: typeof serviceTier === "string" ? serviceTier : null,
    sandboxPolicy: access.sandboxPolicy,
  };
}

export type CodexApprovalPolicy =
  | "untrusted"
  | "on-request"
  | "never"
  | {
      readonly granular: {
        readonly mcp_elicitations: boolean;
        readonly request_permissions: boolean;
        readonly rules: boolean;
        readonly sandbox_approval: boolean;
        readonly skill_approval: boolean;
      };
    };

export function codexAccessModeConfiguration(
  accessMode: ThreadAccessMode,
  writableRoots: readonly string[],
): {
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly approvalsReviewer: "user" | "auto_review";
  readonly sandboxPolicy: JsonObject;
} {
  switch (accessMode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: { networkAccess: false, type: "readOnly" },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: workspaceWriteSandboxPolicy(writableRoots),
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: workspaceWriteSandboxPolicy(writableRoots),
      };
    case "full-access":
      return {
        // Keep `mcp_elicitations: true` (matching T3 Code) rather than flat
        // `"never"`, which silently disables `mcpServer/elicitation/request`.
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
  }
}

function workspaceWriteSandboxPolicy(writableRoots: readonly string[]): JsonObject {
  return {
    excludeSlashTmp: false,
    excludeTmpdirEnvVar: false,
    networkAccess: false,
    type: "workspaceWrite",
    writableRoots: [...writableRoots],
  };
}

/**
 * Codex fits every image to the model itself, from its path, on every turn and
 * steer. Its decoder refuses an image whose pixels need more than 512 MiB (the
 * image crate's default allocation limit) and shows the model a note instead,
 * and it passes EXIF rotation and CMYK through. Such an image goes as a fitted
 * inline copy, which travels in the request itself.
 */
/** Codex echoes the input back inside a user-message item with its ids. */
const codexEchoAllowance = 1_024;

const codexOriginalImageLimits = {
  maxBytes: attachmentMaxBytes,
  maxDecodedBytes: 512 * 1_024 * 1_024,
  mediaTypes: attachmentNativeImageMediaTypes,
} as const;

async function inputsToCodexInput(
  written: readonly HarnessInput[],
  turn: Pick<HarnessRunInput, "context" | "reports"> | null,
  attachments: ReadonlyMap<string, ResolvedAttachment> | undefined,
  request: {
    readonly transport: CodexTransport;
    readonly method: string;
    /** The request's parameters around a given `input`. */
    readonly params: (input: readonly JsonObject[]) => JsonObject;
    readonly skills: () => Promise<readonly JsonObject[]>;
  },
): Promise<JsonObject[]> {
  const inputs = await withCodexSkillMention(written, request.skills);
  if (inputs.length === 0) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Codex turn inputs cannot be empty",
    });
  }
  const reportPrompt = harnessTurnPreamble(turn, (input) =>
    codexInputBody(input, attachments, false),
  );
  const parts: JsonObject[] =
    reportPrompt && !slashInput(inputs[0])
      ? [{ text: reportPrompt, text_elements: [], type: "text" }]
      : [];
  const copies: { readonly index: number; readonly image: ResolvedAttachment }[] = [];
  for (const input of inputs) {
    for (const part of resolvedInputSequence(input, attachments)) {
      if (part.type === "text") {
        parts.push({ text: part.text, text_elements: [], type: "text" });
      } else if (await nativeImageNeedsPreparation(part.attachment, codexOriginalImageLimits)) {
        copies.push({ index: parts.length, image: part.attachment });
        parts.push({ type: "image", url: "" });
      } else {
        parts.push({ path: part.attachment.path, type: "localImage" });
      }
    }
  }
  if (reportPrompt && slashInput(inputs[0]))
    parts.push({ text: reportPrompt, text_elements: [], type: "text" });
  if (copies.length === 0) return parts;
  // The request is one protocol line, and Codex echoes its input back as one:
  // the copies share what the line and write buffer leave after exactly what
  // `CodexProcess.request` writes around them.
  const envelope = Buffer.byteLength(
    `${JSON.stringify({
      id: Number.MAX_SAFE_INTEGER,
      method: request.method,
      params: request.params(
        parts.map((part, index) =>
          copies.some((copy) => copy.index === index)
            ? { type: "image", url: "data:image/jpeg;base64," }
            : part,
        ),
      ),
    })}\n`,
  );
  const maxBytes = nativeImageBase64Budget({
    count: copies.length,
    perImage: Number.MAX_SAFE_INTEGER,
    total:
      Math.min(request.transport.maxProtocolLineBytes, request.transport.maxWriteBufferBytes) -
      envelope -
      codexEchoAllowance,
  });
  for (const copy of copies) {
    const prepared = await prepareNativeImage(copy.image, {
      ...codexOriginalImageLimits,
      maxBytes,
    });
    parts[copy.index] = {
      type: "image",
      url: `data:${prepared.mediaType};base64,${prepared.bytes.toString("base64")}`,
    };
  }
  return parts;
}

function codexInputBody(
  input: HarnessInput,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
  allowImages = true,
): string {
  const projected = resolvedInputParts(input, attachments);
  if (!allowImages && projected.images.length > 0)
    throw new OpensteerError({
      code: "bad_request",
      message: "Codex report context cannot contain native image input",
    });
  return projected.body;
}

function codexApproval(
  kind: PendingApproval["kind"],
  params: JsonObject,
): {
  readonly presentation: Extract<PendingRequest["presentation"], { kind: "choice" }>;
  readonly responses: ReadonlyMap<string, unknown>;
} {
  const descriptor = approvalDescriptor(kind, params);
  if (kind === "permissions") {
    const permissions = requestedPermissions(
      requireObject(params.permissions, "permissions request"),
    );
    return {
      presentation: {
        ...descriptor,
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow-once", label: "Allow once" },
          { hint: "reject-once", id: "reject", label: "Reject" },
        ],
      },
      responses: new Map<string, unknown>([
        ["allow-once", { permissions, scope: "turn" }],
        ["reject", { permissions: {}, scope: "turn" }],
      ]),
    };
  }
  const nativeDecisions = parseCodexApprovalDecisions(params.availableDecisions);
  const options: RequestOption[] = [];
  const responses = new Map<string, unknown>();
  const seenDecisions = new Set<string>();
  for (const decision of nativeDecisions) {
    const decisionKey = JSON.stringify(decision);
    if (seenDecisions.has(decisionKey)) continue;
    seenDecisions.add(decisionKey);
    const option = codexDecisionOption(decision);
    if (!option) continue;
    if (responses.has(option.id)) continue;
    options.push(option);
    responses.set(option.id, { decision });
  }
  if (options.length === 0) {
    throw protocolError("Codex approval offered no Run-scoped decisions");
  }
  return {
    presentation: { ...descriptor, kind: "choice", options },
    responses,
  };
}

function approvalDescriptor(
  kind: PendingApproval["kind"],
  params: JsonObject,
): {
  readonly detail: string;
  readonly risk: "high" | "medium";
  readonly title: string;
} {
  if (kind === "command") {
    const command = optionalString(params.command) ?? "a command";
    const reason = optionalString(params.reason);
    return {
      detail: reason ? `${reason}\n\n${command}` : command,
      risk: params.networkApprovalContext ? "high" : "medium",
      title: params.networkApprovalContext ? "Connect to the internet?" : "Run this command?",
    };
  }
  if (kind === "file") {
    return {
      detail:
        optionalString(params.reason) ??
        (optionalString(params.grantRoot)
          ? `Allow file changes under ${String(params.grantRoot)}`
          : "Allow the proposed file changes"),
      risk: "medium",
      title: "Change these files?",
    };
  }
  return {
    detail: optionalString(params.reason) ?? "Allow the requested additional permissions",
    risk: "high",
    title: "Allow more permissions?",
  };
}

type CodexApprovalDecision =
  | "accept"
  | "acceptForSession"
  | "cancel"
  | "decline"
  | {
      readonly acceptWithExecpolicyAmendment: {
        readonly execpolicy_amendment: readonly string[];
      };
    }
  | {
      readonly applyNetworkPolicyAmendment: {
        readonly network_policy_amendment: {
          readonly action: "allow" | "deny";
          readonly host: string;
        };
      };
    };

function parseCodexApprovalDecisions(value: unknown): readonly CodexApprovalDecision[] {
  if (value === undefined) return ["accept", "decline"];
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    throw protocolError("Codex approval decisions are invalid");
  }
  return value.map((decision) => parseCodexApprovalDecision(decision));
}

function parseCodexApprovalDecision(decision: unknown): CodexApprovalDecision {
  if (typeof decision === "string") {
    if (
      decision !== "accept" &&
      decision !== "acceptForSession" &&
      decision !== "decline" &&
      decision !== "cancel"
    ) {
      throw protocolError(`Unsupported Codex approval decision ${String(decision)}`);
    }
    return decision;
  }

  const object = requireObject(decision, "Codex approval decision");
  if (hasExactKeys(object, ["acceptWithExecpolicyAmendment"])) {
    const payload = requireObject(
      object.acceptWithExecpolicyAmendment,
      "Codex exec-policy approval decision",
    );
    if (!hasExactKeys(payload, ["execpolicy_amendment"])) {
      throw protocolError("Codex exec-policy approval decision is invalid");
    }
    const amendment = payload.execpolicy_amendment;
    if (!Array.isArray(amendment) || !amendment.every((part) => typeof part === "string")) {
      throw protocolError("Codex exec-policy approval amendment is invalid");
    }
    return {
      acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment },
    };
  }

  if (hasExactKeys(object, ["applyNetworkPolicyAmendment"])) {
    const payload = requireObject(
      object.applyNetworkPolicyAmendment,
      "Codex network-policy approval decision",
    );
    if (!hasExactKeys(payload, ["network_policy_amendment"])) {
      throw protocolError("Codex network-policy approval decision is invalid");
    }
    const amendment = requireObject(
      payload.network_policy_amendment,
      "Codex network-policy approval amendment",
    );
    if (!hasExactKeys(amendment, ["action", "host"])) {
      throw protocolError("Codex network-policy approval amendment is invalid");
    }
    const action = amendment.action;
    if (action !== "allow" && action !== "deny") {
      throw protocolError("Codex network-policy approval action is invalid");
    }
    return {
      applyNetworkPolicyAmendment: {
        network_policy_amendment: {
          action,
          host: requireString(amendment.host, "Codex network-policy approval host"),
        },
      },
    };
  }

  const variants = Object.keys(object).join(", ") || "no fields";
  throw protocolError(`Unsupported Codex approval decision object (${variants})`);
}

function codexDecisionOption(decision: CodexApprovalDecision): RequestOption | undefined {
  // Provider policy amendments can outlive the Run. They are intentionally
  // omitted instead of being approximated with weaker platform semantics.
  if (typeof decision !== "string") return undefined;
  switch (decision) {
    case "accept":
      return { hint: "allow-once", id: "allow-once", label: "Allow once" };
    case "acceptForSession":
      return { hint: "allow-for-run", id: "allow-run", label: "Allow for this Run" };
    case "decline":
      return { hint: "reject-once", id: "reject", label: "Reject" };
    case "cancel":
      return { hint: "cancel", id: "cancel", label: "Cancel" };
  }
}

function codexDenialNote(kind: PendingApproval["kind"], note: string): string {
  const subject =
    kind === "command"
      ? "command execution"
      : kind === "file"
        ? "file change"
        : kind === "mcp-elicitation"
          ? "MCP server"
          : "additional permissions";
  return `[Opensteer approval response]\nThe user denied the ${subject} request.\n\nUser note:\n${note}`;
}

function hasExactKeys(object: JsonObject, expected: readonly string[]): boolean {
  const keys = Object.keys(object);
  return keys.length === expected.length && expected.every((key) => key in object);
}

function invalidCodexRequestResponse(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Response does not match the pending Codex Request",
  });
}

function parseInputQuestions(value: unknown): RequestFormField[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) {
    throw protocolError("Codex input request must contain 1 to 3 questions");
  }
  return value.map((raw, index) => {
    const question = requireObject(raw, `Codex input question ${index}`);
    const id = requireString(question.id, `Codex input question ${index}.id`);
    const prompt = requireString(question.question, `Codex input question ${index}.question`);
    const choices =
      Array.isArray(question.options) && question.options.length > 0
        ? question.options.map((rawOption, optionIndex) => {
            const option = requireObject(
              rawOption,
              `Codex input question ${index} option ${optionIndex}`,
            );
            const label = requireString(
              option.label,
              `Codex input question ${index} option ${optionIndex}.label`,
            );
            const description = optionalString(option.description);
            return { ...(description ? { description } : {}), label, value: label };
          })
        : undefined;
    return {
      ...(choices ? { choices } : {}),
      custom: question.isOther === true,
      id,
      multiSelect: false,
      prompt,
      secret: question.isSecret === true,
    };
  });
}

function validateAnswers(questionIds: readonly string[], answers: RequestFormAnswers): void {
  const expected = new Set(questionIds);
  for (const id of questionIds) {
    if (!(id in answers)) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Missing answer for Codex question ${id}`,
      });
    }
  }
  for (const id of Object.keys(answers)) {
    if (!expected.has(id)) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Unexpected answer for Codex question ${id}`,
      });
    }
  }
}

function requestedPermissions(value: JsonObject | undefined): JsonObject {
  if (!value) return {};
  return {
    ...(value.fileSystem && typeof value.fileSystem === "object"
      ? { fileSystem: value.fileSystem }
      : {}),
    ...(value.network && typeof value.network === "object" ? { network: value.network } : {}),
  };
}

function toolDescriptor(
  item: JsonObject,
):
  | { readonly arguments: unknown; readonly callId: string; readonly tool: ToolIdentity }
  | undefined {
  const type = optionalString(item.type);
  const callId = optionalString(item.id);
  if (!type || !callId) return undefined;
  switch (type) {
    case "commandExecution":
      return {
        // Codex's own reading of what the command does (a read, a search, a
        // listing) is what lets a reader see "Read foo.ts" instead of a shell line.
        arguments: {
          command: item.command,
          cwd: item.cwd,
          ...(Array.isArray(item.commandActions)
            ? { commandActions: item.commandActions.map(readCommandAction) }
            : {}),
        },
        callId,
        tool: { name: "shell", namespace: "codex" },
      };
    case "fileChange":
      return {
        arguments: { changes: item.changes },
        callId,
        tool: { name: "apply_patch", namespace: "codex" },
      };
    case "mcpToolCall":
      return {
        arguments: item.arguments,
        callId,
        tool: opensteerToolIdentity(item.server, item.tool),
      };
    case "webSearch":
      return {
        arguments: { action: item.action, query: item.query },
        callId,
        tool: { name: "web_search", namespace: "codex" },
      };
    case "imageGeneration":
      return {
        arguments: {
          prompt: item.revisedPrompt,
          transparentBackground: item.transparentBackground,
        },
        callId,
        tool: { namespace: "codex", name: imageGenerationToolName },
      };
    case "imageView":
      return {
        arguments: { path: item.path },
        callId,
        tool: { name: "view_image", namespace: "codex" },
      };
    case "collabAgentToolCall":
      return {
        arguments: item,
        callId,
        tool: {
          name: String(item.tool ?? "collaboration"),
          namespace: "codex.collaboration",
        },
      };
    default:
      return undefined;
  }
}

/**
 * What Codex read one part of a command to be. A part it could not read says
 * only that: its text is the command's own, which the call already records,
 * and an inline script would otherwise be recorded twice.
 */
function readCommandAction(action: unknown): unknown {
  return isRecord(action) && action.type === "unknown" ? { type: "unknown" } : action;
}

/** A child agent's name from its path, `/root/researcher` → `researcher`. */
function codexAgentTitle(path: unknown): string | null {
  return optionalString(path)?.split("/").filter(Boolean).at(-1) ?? null;
}

function isVoiceCallSeed(input: HarnessInput): boolean {
  return (
    input.author.kind === "human" &&
    input.content.every((part) => part.type === "text" && part.text === voiceCallSeed)
  );
}

/** The text a child agent was asked, from its `userMessage` item. */
function codexUserMessageText(item: JsonObject): string | null {
  const content = Array.isArray(item.content) ? item.content : [];
  const text = content
    .flatMap((part: unknown) =>
      typeof part === "object" &&
      part !== null &&
      (part as JsonObject).type === "text" &&
      typeof (part as JsonObject).text === "string"
        ? [(part as JsonObject).text as string]
        : [],
    )
    .join("\n");
  return text || null;
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** What Codex says beyond failure: the person declined the call, or it was cancelled unfinished. */
function toolItemOutcome(item: JsonObject): { outcome?: "declined" | "cancelled" } {
  const status = optionalString(item.status);
  return status === "declined"
    ? { outcome: "declined" }
    : status === "cancelled" || status === "interrupted"
      ? { outcome: "cancelled" }
      : {};
}

function toolItemFailed(item: JsonObject): boolean {
  const status = optionalString(item.status);
  return (
    (item.type === "imageGeneration" && (item.failure != null || status === "cancelled")) ||
    status === "failed" ||
    status === "declined" ||
    item.success === false
  );
}

function codexImageOutput(item: JsonObject): ReturnType<typeof createToolOutput> {
  const failure = item.failure;
  const reason =
    typeof failure === "string"
      ? failure
      : isRecord(failure)
        ? (optionalString(failure.message) ??
          optionalString(failure.type) ??
          optionalString(failure.code))
        : undefined;
  if (item.status === "cancelled") return createToolOutput("Image generation cancelled");
  return createToolOutput(
    toolItemFailed(item)
      ? `Image generation failed: ${reason ?? "generation failed"}`
      : "Image generation completed",
    item.status === "completed" && !toolItemFailed(item) ? generatedImage(item.savedPath) : [],
  );
}

/** Select only the semantic result from Codex's provider-native item envelope. */
function codexToolOutput(item: JsonObject, imageStore: HarnessSessionContext["imageStore"]) {
  switch (item.type) {
    case "commandExecution": {
      const output = normalizeToolOutput(item.aggregatedOutput ?? "");
      return typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)
        ? { ...output, exitCode: item.exitCode }
        : output;
    }
    case "mcpToolCall":
      return toolOutputWithImages(item.result ?? item.error ?? "", imageStore);
    case "collabAgentToolCall":
      return normalizeToolOutput(item.agentsStates ?? "");
    default:
      return normalizeToolOutput("");
  }
}

function assertSameEnvironment(
  sessionEnvironment: Readonly<Record<string, string>>,
  turnEnvironment: Readonly<Record<string, string>>,
): void {
  const sessionEntries = Object.entries(sessionEnvironment).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const turnEntries = Object.entries(turnEnvironment).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  if (JSON.stringify(sessionEntries) !== JSON.stringify(turnEntries)) {
    throw new OpensteerError({
      code: "conflict",
      message:
        "Codex session environment changed; start a new session process before sending this turn",
    });
  }
}

/**
 * What a conversation's configuration was built from and keeps while loaded.
 * A warm session serves a later Run only when this is the same.
 */
function codexThreadIdentity(context: HarnessSessionContext): string {
  return JSON.stringify([
    Object.entries(context.commandEnvironment).sort(([left], [right]) => left.localeCompare(right)),
    context.agentTools.token,
    context.agentTools.url,
    context.agentTools.tools,
    context.workspacePath,
  ]);
}

/** Settles with `promise`, or rejects as soon as `signal` aborts. */
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted)
    throw new OpensteerError({
      code: "harness_error",
      message: "Codex session was cancelled during startup",
    });
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            new OpensteerError({
              code: "harness_error",
              message: "Codex session was cancelled during startup",
            }),
          );
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function validateProviderReference(reference: string): string {
  const value = reference.trim();
  if (!value || value.length > 2_048 || /[\r\n]/.test(value)) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Invalid Codex provider session reference",
    });
  }
  return value;
}

/**
 * Codex's wire error as its app-server protocol names it: a camelCase unit
 * variant, or a one-key object for the variants that carry an HTTP status.
 */
function codexErrorVariant(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (typeof value === "object" && value !== null) return Object.keys(value)[0];
  return undefined;
}

function parseCodexRetryProgress(
  message: string,
): { readonly attempt: number; readonly maxAttempts: number } | null {
  const match = /\b(\d+)\s*\/\s*(\d+)\b/u.exec(message);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  const attempt = Number.parseInt(match[1], 10);
  const maxAttempts = Number.parseInt(match[2], 10);
  if (attempt < 1 || maxAttempts < 1) return null;
  return { attempt, maxAttempts };
}

/**
 * Failures that sending again can get past: capacity, rate limits, provider
 * faults, and transport failures Codex already retried until its own budget
 * ran out. Every other failure needs a different request, account or model.
 */
const codexRetryableErrors: ReadonlySet<string> = new Set([
  "httpConnectionFailed",
  "internalServerError",
  "rateLimitExceeded",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
  "serverOverloaded",
]);

function codexErrorIsRetryable(value: unknown): boolean {
  const variant = codexErrorVariant(value);
  return variant !== undefined && codexRetryableErrors.has(variant);
}

function codexExhaustionHttpStatus(info: unknown): number | null {
  if (!isRecord(info) || !isRecord(info.responseTooManyFailedAttempts)) return null;
  const status = info.responseTooManyFailedAttempts.httpStatusCode;
  return typeof status === "number" ? status : null;
}

function codexErrorHttpStatus(info: unknown): number | null {
  if (!isRecord(info)) return null;
  const payload = Object.values(info)[0];
  return isRecord(payload) && typeof payload.httpStatusCode === "number"
    ? payload.httpStatusCode
    : null;
}

function isCodexTransport429(info: unknown): boolean {
  if (codexErrorHttpStatus(info) !== 429) return false;
  const variant = codexErrorVariant(info);
  return (
    variant === "httpConnectionFailed" ||
    variant === "responseStreamConnectionFailed" ||
    variant === "responseStreamDisconnected"
  );
}

/**
 * Mirrors T3 Code's `codexUsageLimitError`: classifies `usageLimitExceeded`,
 * `rateLimitExceeded`, `responseTooManyFailedAttempts` with HTTP 429, or a
 * transport 429 explicitly reporting `"you've hit your usage limit"` as a
 * usage-limit failure. Plain transient HTTP 429 retries without quota
 * confirmation stay transport errors unless rate-limit windows confirm 100%.
 */
export function isCodexUsageLimitError(
  variant: string | undefined,
  codexErrorInfo: unknown,
  message = "",
): boolean {
  if (
    variant === "usageLimitExceeded" ||
    variant === "rateLimitExceeded" ||
    codexExhaustionHttpStatus(codexErrorInfo) === 429
  ) {
    return true;
  }
  return (
    isCodexTransport429(codexErrorInfo) && /\byou['’]ve hit your usage limit\b/iu.test(message)
  );
}

/** Codex `item/started` item types that prove the model produced fresh output or a new tool call. */
const codexModelProgressStartItems = new Set([
  "agentMessage",
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "webSearch",
  "imageGeneration",
  "collabAgentToolCall",
  "subAgentActivity",
]);

function isChatGptSharingLimitCode(providerCode: string | undefined, message: string): boolean {
  return (
    providerCode === CHATGPT_USAGE_LIMIT_CODE ||
    providerCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE ||
    message.includes(CHATGPT_USAGE_LIMIT_CODE) ||
    message.includes(CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) ||
    /subscription sharing usage limit/iu.test(message) ||
    /workspace(?:'s|’s)? limit for using (?:your )?chatgpt/iu.test(message)
  );
}

function codexProviderFailureCode(error: OpensteerError, message: string): string | undefined {
  if (
    message.includes(CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) ||
    /workspace(?:'s|’s)? limit for using (?:your )?chatgpt/iu.test(message)
  ) {
    return CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  }
  if (
    message.includes(CHATGPT_USAGE_LIMIT_CODE) ||
    /subscription sharing usage limit/iu.test(message)
  ) {
    return CHATGPT_USAGE_LIMIT_CODE;
  }
  const codexError = error.details?.codexError;
  const info =
    typeof codexError === "object" && codexError !== null
      ? (codexError as JsonObject).codexErrorInfo
      : undefined;
  const variant = codexErrorVariant(info);
  return variant === "usageLimitExceeded" ? CHATGPT_USAGE_LIMIT_CODE : undefined;
}

export function codexErrorCode(error: OpensteerError): string {
  const codexError = error.details?.codexError;
  const info =
    typeof codexError === "object" && codexError !== null
      ? (codexError as JsonObject).codexErrorInfo
      : undefined;
  const variant = codexErrorVariant(info);
  if (isCodexUsageLimitError(variant, info, error.message)) {
    return harnessUsageLimitFailureCode;
  }
  if (variant) return variant;
  if (
    error.message.includes(CHATGPT_USAGE_LIMIT_CODE) ||
    error.message.includes(CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) ||
    /subscription sharing usage limit/iu.test(error.message)
  ) {
    return harnessUsageLimitFailureCode;
  }
  return error.code === "harness_error" ? "codex_harness_error" : error.code;
}

/**
 * Checks whether a live Codex rate-limits snapshot shows an active exhausted
 * window (`usedPercent >= 100` or `individualLimit.remainingPercent <= 0`) and
 * returns the latest future reset instant across exhausted windows, matching
 * T3 Code's `activeCodexUsageLimit`.
 */
export function activeCodexUsageLimit(
  snapshot: CodexRateLimitsSnapshot | undefined,
  nowMs: number = Date.now(),
): { readonly resetAt: string | null } | undefined {
  if (!snapshot) return undefined;
  if (snapshot.limitId && snapshot.limitId !== "codex") return undefined;
  const exhaustedWindows: Array<{ readonly resetsAt: string | null }> = [];
  for (const window of [snapshot.primary, snapshot.secondary]) {
    if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 100) continue;
    exhaustedWindows.push({ resetsAt: codexResetTimestamp(window.resetsAt) });
  }
  if (
    snapshot.individualLimit &&
    Number.isFinite(snapshot.individualLimit.remainingPercent) &&
    snapshot.individualLimit.remainingPercent <= 0
  ) {
    exhaustedWindows.push({ resetsAt: codexResetTimestamp(snapshot.individualLimit.resetsAt) });
  }
  if (snapshot.spendControlReached === true) {
    return { resetAt: null };
  }
  let latestResetAt: string | undefined;
  for (const window of exhaustedWindows) {
    if (!window.resetsAt) return { resetAt: null };
    const resetMs = Date.parse(window.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) continue;
    if (latestResetAt === undefined || resetMs > Date.parse(latestResetAt)) {
      latestResetAt = window.resetsAt;
    }
  }
  return latestResetAt === undefined ? undefined : { resetAt: latestResetAt };
}

const codexTryAgainAtPattern =
  /[Tt]ry again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)(?: on ([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?(?:, (\d{4}))?)?(?:\.|$|\s)/u;
const codexShortMonths = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function resolveTimeZone(tz: string | undefined): string {
  const cleaned = tz?.replace(/^:/u, "").trim();
  if (cleaned) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: cleaned });
      return cleaned;
    } catch {
      // Fall through to system time zone when TZ is invalid.
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function zonedDateParts(
  epochMs: number,
  timeZone: string,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone,
    year: "numeric",
  }).formatToParts(new Date(epochMs));
  const valueOf = (type: string): number =>
    Number.parseInt(parts.find((part) => part.type === type)?.value ?? "0", 10);
  return {
    day: valueOf("day"),
    hour: valueOf("hour") % 24,
    minute: valueOf("minute"),
    month: valueOf("month"),
    second: valueOf("second"),
    year: valueOf("year"),
  };
}

function zonedWallClockToEpochMs(
  parts: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  },
  timeZone: string,
): number | null {
  const targetUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    0,
    0,
  );
  if (!Number.isFinite(targetUtc)) return null;
  let candidate = targetUtc;
  for (let pass = 0; pass < 2; pass += 1) {
    const actual = zonedDateParts(candidate, timeZone);
    const actualUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    candidate -= actualUtc - targetUtc;
  }
  return Number.isFinite(candidate) ? candidate : null;
}

/**
 * Parses Codex's `"Try again at [Mon DDth, YYYY ]HH:MM AM/PM."` usage-limit
 * messages in the session's configured `TZ` (matching T3 Code's
 * `codexMessageResetAt`, rounding minute-precision reset instants forward by
 * +1 minute so auto-resume doesn't fire prematurely), falling back to
 * Opensteer's general `parseUsageLimitResetAt` for ISO / relative durations.
 */
export function codexMessageResetAt(
  message: string,
  nowMs: number = Date.now(),
  tz?: string,
): string | null {
  const match = codexTryAgainAtPattern.exec(message);
  if (
    match &&
    !/\b(?:UTC|GMT)\b/iu.test(message.slice(match.index, match.index + match[0].length + 6))
  ) {
    const [
      ,
      prefixMonth,
      prefixDay,
      prefixYear,
      hourText,
      minuteText,
      meridiem,
      suffixMonth,
      suffixDay,
      suffixYear,
    ] = match;
    const monthName = prefixMonth ?? suffixMonth;
    const dayText = prefixDay ?? suffixDay;
    const yearText = prefixYear ?? suffixYear;
    const monthIndex =
      monthName === undefined
        ? undefined
        : codexShortMonths.indexOf(monthName as (typeof codexShortMonths)[number]);
    if (monthIndex !== -1) {
      const timeZone = resolveTimeZone(tz);
      const nowParts = zonedDateParts(nowMs, timeZone);
      const hour12 = Number.parseInt(hourText!, 10);
      const minute = Number.parseInt(minuteText!, 10);
      if (hour12 >= 1 && hour12 <= 12 && minute >= 0 && minute <= 59) {
        const hour24 = (hour12 % 12) + (meridiem === "PM" ? 12 : 0);
        const targetYear = yearText !== undefined ? Number.parseInt(yearText, 10) : nowParts.year;
        const targetMonth = monthIndex === undefined ? nowParts.month : monthIndex + 1;
        const targetDay = monthIndex === undefined ? nowParts.day : Number.parseInt(dayText!, 10);
        const epochMs = zonedWallClockToEpochMs(
          {
            day: targetDay,
            hour: hour24,
            minute,
            month: targetMonth,
            year: targetYear,
          },
          timeZone,
        );
        if (epochMs !== null) {
          const roundedMs = epochMs + 60_000;
          if (roundedMs > nowMs) return new Date(roundedMs).toISOString();
          if (monthIndex === undefined) {
            const tomorrowMs = zonedWallClockToEpochMs(
              {
                day: nowParts.day + 1,
                hour: hour24,
                minute,
                month: nowParts.month,
                year: nowParts.year,
              },
              timeZone,
            );
            if (tomorrowMs !== null && tomorrowMs + 60_000 > nowMs) {
              return new Date(tomorrowMs + 60_000).toISOString();
            }
          } else if (yearText === undefined) {
            const nextYearMs = zonedWallClockToEpochMs(
              {
                day: targetDay,
                hour: hour24,
                minute,
                month: targetMonth,
                year: targetYear + 1,
              },
              timeZone,
            );
            if (nextYearMs !== null && nextYearMs + 60_000 > nowMs) {
              return new Date(nextYearMs + 60_000).toISOString();
            }
          }
          return null;
        }
      }
    }
  }
  return parseUsageLimitResetAt(message, nowMs);
}

export function codexUsageLimitResetAt(input: {
  readonly message: string;
  readonly nowMs?: number | undefined;
  readonly providerCode?: string | undefined;
  readonly rateLimits?: CodexRateLimitsSnapshot | undefined;
  readonly tz?: string | undefined;
}): string | null {
  if (isChatGptSharingLimitCode(input.providerCode, input.message)) return null;
  const nowMs = input.nowMs ?? Date.now();
  const fromSnapshot = activeCodexUsageLimit(input.rateLimits, nowMs)?.resetAt;
  if (fromSnapshot) return fromSnapshot;
  return codexMessageResetAt(input.message, nowMs, input.tz);
}

function steerConflict(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "Codex session has no steerable active turn",
  });
}

function toSteerError(error: unknown): OpensteerError | HarnessSteerDeliveryUnknownError {
  const failure = toHarnessError(error, "Failed to steer the Codex turn");
  const details = failure.details;
  if (typeof details?.rpcCode !== "number") {
    return new HarnessSteerDeliveryUnknownError(failure.message, { cause: failure });
  }
  if (details.rpcCode !== codexInvalidRequestCode) return failure;
  return new OpensteerError({
    cause: failure,
    code: "conflict",
    details,
    message: failure.message,
  });
}

/**
 * A background-text thread's configuration: none of the person's tools,
 * instructions, skills or MCP servers, and nothing it may write.
 */
async function codexPrivateThreadConfig(
  client: CodexStdioClient,
  directory: string,
  features: CodexFeatureOverrides,
  timeoutMs: number,
): Promise<JsonObject> {
  const effective = requireObject(
    requireObject(
      await client.request("config/read", { cwd: directory, includeLayers: false }),
      "private config",
    ).config,
    "effective private config",
  );
  const servers =
    effective.mcp_servers === undefined
      ? {}
      : requireObject(effective.mcp_servers, "private MCP servers");
  return {
    features,
    project_doc_max_bytes: 0,
    developer_instructions: "",
    suppress_unstable_features_warning: true,
    "skills.bundled.enabled": false,
    "skills.config": await codexSkillsDisabled(client, directory, timeoutMs),
    "cloud.skills.enabled": false,
    "skills.include_instructions": false,
    "tools.experimental_request_user_input.enabled": false,
    "tools.update_plan.enabled": false,
    web_search: "disabled",
    default_permissions: ":read-only",
    mcp_servers: Object.fromEntries(Object.keys(servers).map((name) => [name, { enabled: false }])),
  };
}

function codexCatalogModels(
  listed: readonly unknown[],
  sourceId: string,
): readonly HarnessModelDescriptor[] {
  return listed.flatMap((value) => {
    const model = requireObject(value, "model/list model");
    if (model.hidden === true) return [];
    // The slug stays exactly as Codex spelled it, because it is what a Run
    // sends back; only the lab it belongs to is read out of the registry.
    const modelId = ModelIdSchema.parse(requireString(model.id, "model/list model.id"));
    const providerId = ModelProviderIdSchema.parse(
      canonicalModelReference(modelId, sourceId).providerId,
    );
    const efforts = Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.map((entry) => {
          const effort = requireObject(entry, "model reasoning effort");
          return {
            ...(typeof effort.description === "string"
              ? { description: effort.description.slice(0, 500) }
              : {}),
            label: reasoningEffortLabel(requireString(effort.reasoningEffort, "reasoning effort")),
            value: requireString(effort.reasoningEffort, "reasoning effort"),
          };
        })
      : [];
    if (
      efforts.length > 0 &&
      !efforts.some((effort) => effort.value === model.defaultReasoningEffort)
    ) {
      throw protocolError(`Codex model ${modelId} does not name a listed default reasoning effort`);
    }
    const serviceTiers = codexServiceTierOption(model, modelId);
    const inputModalities = Array.isArray(model.inputModalities)
      ? model.inputModalities
      : undefined;
    return [
      {
        // `model/list` states each model's `inputModalities`, and some
        // models Codex offers read text only. A build that omits the field
        // leaves this absent rather than guessing.
        ...(inputModalities === undefined
          ? {}
          : { acceptsImages: inputModalities.includes("image") }),
        ...(typeof model.description === "string"
          ? { description: model.description.slice(0, 500) }
          : {}),
        displayName: typeof model.displayName === "string" ? model.displayName : String(modelId),
        isDefault: model.isDefault === true,
        modelId,
        options: [
          ...(efforts.length > 0
            ? [
                {
                  ...(typeof model.defaultReasoningEffort === "string"
                    ? { defaultValue: model.defaultReasoningEffort }
                    : {}),
                  id: codexEffortOptionId,
                  label: "Reasoning",
                  type: "select" as const,
                  values: efforts,
                },
              ]
            : []),
          ...(serviceTiers ? [serviceTiers] : []),
        ],
        providerId,
      },
    ];
  });
}

function codexItemIsTerminal(item: JsonObject): boolean {
  const status = optionalString(item.status);
  return status === "completed" || status === "failed" || status === "declined";
}

/** Stable JSON digest of the effective Codex config fields that affect a loaded thread. */
function codexConfigDriftDigest(config: JsonObject): string {
  const sortedEntries = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortedEntries);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortedEntries(value[key])]),
    );
  };
  return JSON.stringify(
    sortedEntries({
      allow_login_shell: config.allow_login_shell ?? null,
      approval_policy: config.approval_policy ?? null,
      developer_instructions: config.developer_instructions ?? null,
      features: config.features ?? null,
      mcp_servers: config.mcp_servers ?? null,
      model_provider: config.model_provider ?? null,
      openai_base_url: config.openai_base_url ?? null,
      sandbox_mode: config.sandbox_mode ?? null,
      shell_environment_policy: config.shell_environment_policy ?? null,
      tools: config.tools ?? null,
    }),
  );
}

const backgroundTerminalsListPageLimit = 32;

interface CodexBackgroundTerminalSummary {
  readonly itemId?: string | undefined;
  readonly processId: string;
}

async function listCodexBackgroundTerminals(
  server: CodexAppServer,
  threadId: string,
  timeoutMs: number,
  log?: HarnessLog,
): Promise<readonly CodexBackgroundTerminalSummary[] | undefined> {
  if (!server.backgroundTerminalsListSupported || server.ended || server.client.failed) {
    return undefined;
  }
  const terminals: CodexBackgroundTerminalSummary[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let page = 0; page < backgroundTerminalsListPageLimit; page += 1) {
      const raw = await server.client.request(
        "thread/backgroundTerminals/list",
        { threadId, ...(cursor === undefined ? {} : { cursor }) },
        timeoutMs,
      );
      const response = requireObject(raw, "thread/backgroundTerminals/list result");
      if (!Array.isArray(response.data)) return undefined;
      for (const entry of response.data) {
        if (!isRecord(entry) || typeof entry.processId !== "string" || !entry.processId) continue;
        terminals.push({
          ...(typeof entry.itemId === "string" && entry.itemId ? { itemId: entry.itemId } : {}),
          processId: entry.processId,
        });
      }
      if (response.nextCursor === null || response.nextCursor === undefined) break;
      if (typeof response.nextCursor !== "string" || cursors.has(response.nextCursor)) break;
      cursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
    return terminals;
  } catch (error) {
    if (isCodexUnsupportedMethodError(error)) {
      server.backgroundTerminalsListSupported = false;
      return undefined;
    }
    log?.("warn", "codex.background-terminals.list-failed", {
      detail: server.client.redactDiagnostic(
        error instanceof Error ? error.message : String(error),
      ),
      threadId,
    });
    return undefined;
  }
}

function isCodexUnsupportedMethodError(error: unknown): boolean {
  if (!(error instanceof OpensteerError) || !isRecord(error.details)) return false;
  const code = error.details.rpcCode;
  return (
    code === -32_601 ||
    (code === -32_600 && /\bunknown variant\b|\bnot supported\b/iu.test(error.message))
  );
}

function isCodexMcpToolApprovalElicitation(params: JsonObject): boolean {
  const meta = isRecord(params._meta) ? params._meta : undefined;
  return meta?.codex_approval_kind === "mcp_tool_call";
}

function codexMcpElicitationSupportsSessionPersist(params: JsonObject): boolean {
  const meta = isRecord(params._meta) ? params._meta : undefined;
  const persist = meta?.persist;
  if (persist === "session") return true;
  if (Array.isArray(persist)) return persist.includes("session");
  return isCodexMcpToolApprovalElicitation(params);
}

function parseMcpElicitationForm(rawSchema: unknown):
  | {
      readonly fields: RequestFormField[];
      readonly metaFields: readonly PendingElicitationFormField[];
    }
  | undefined {
  if (!isRecord(rawSchema) || !isRecord(rawSchema.properties)) return undefined;
  const requiredSet = new Set(
    Array.isArray(rawSchema.required)
      ? rawSchema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const fields: RequestFormField[] = [];
  const metaFields: PendingElicitationFormField[] = [];
  for (const [id, rawProperty] of Object.entries(rawSchema.properties)) {
    if (!id || !isRecord(rawProperty)) continue;
    const prompt =
      optionalString(rawProperty.title)?.trim() ||
      optionalString(rawProperty.description)?.trim() ||
      id;
    const required = requiredSet.has(id);
    const propType = optionalString(rawProperty.type);
    if (propType === "boolean") {
      fields.push({
        choices: [
          { label: "Yes", value: "true" },
          { label: "No", value: "false" },
        ],
        custom: false,
        id,
        multiSelect: false,
        prompt,
        secret: false,
      });
      metaFields.push({ id, kind: "boolean", required });
      continue;
    }
    if (propType === "array") {
      const items = isRecord(rawProperty.items) ? rawProperty.items : undefined;
      const choices = extractMcpEnumChoices(items);
      fields.push({
        ...(choices ? { choices } : {}),
        custom: !choices,
        id,
        multiSelect: true,
        prompt,
        secret: false,
      });
      metaFields.push({ id, kind: "multi-enum", required });
      continue;
    }
    if (propType === "integer" || propType === "number") {
      fields.push({
        custom: true,
        id,
        multiSelect: false,
        prompt,
        secret: false,
      });
      metaFields.push({ id, kind: propType, required });
      continue;
    }
    const choices = extractMcpEnumChoices(rawProperty);
    fields.push({
      ...(choices ? { choices } : {}),
      custom: !choices,
      id,
      multiSelect: false,
      prompt,
      secret: false,
    });
    metaFields.push({ id, kind: "string", required });
  }
  return { fields, metaFields };
}

function extractMcpEnumChoices(
  schema: JsonObject | undefined,
): Array<{ description?: string; label: string; value: string }> | undefined {
  if (!schema) return undefined;
  const oneOf = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : undefined;
  if (oneOf && oneOf.length > 0) {
    const choices = oneOf.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.const !== "string") return [];
      const label = optionalString(entry.title)?.trim() || entry.const;
      return [{ label, value: entry.const }];
    });
    if (choices.length > 0) return choices;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    const choices = schema.enum.flatMap((entry, index) => {
      if (typeof entry !== "string") return [];
      const label = typeof names[index] === "string" && names[index] ? names[index] : entry;
      return [{ label, value: entry }];
    });
    if (choices.length > 0) return choices;
  }
  return undefined;
}

function coerceMcpElicitationFormContent(
  fields: readonly PendingElicitationFormField[],
  answers: RequestFormAnswers,
): JsonObject {
  const byId = new Map(fields.map((field) => [field.id, field]));
  for (const id of Object.keys(answers)) {
    if (!byId.has(id)) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Unexpected answer for Codex elicitation field ${id}`,
      });
    }
  }
  const content: JsonObject = {};
  for (const field of fields) {
    const values = answers[field.id];
    if (!values || values.length === 0) {
      if (field.required) {
        throw new OpensteerError({
          code: "bad_request",
          message: `Missing answer for Codex elicitation field ${field.id}`,
        });
      }
      continue;
    }
    const first = values[0]!;
    switch (field.kind) {
      case "boolean":
        content[field.id] = first === "true" || first.toLowerCase() === "yes";
        break;
      case "integer":
      case "number": {
        const parsed = Number(first);
        if (!Number.isFinite(parsed) || (field.kind === "integer" && !Number.isInteger(parsed))) {
          throw new OpensteerError({
            code: "bad_request",
            message: `Invalid numeric answer for Codex elicitation field ${field.id}`,
          });
        }
        content[field.id] = parsed;
        break;
      }
      case "multi-enum":
        content[field.id] = [...values];
        break;
      case "string":
        content[field.id] = first;
        break;
    }
  }
  return content;
}

const codexResumeArchivedPattern =
  /\b(?:session|thread)\s+\S+\s+is\s+archived\b|\bcodex\s+unarchive\b|\bis\s+archived\b/iu;
const codexResumeClosingPattern = /\b(?:thread|session)\s+\S+\s+is\s+closing\b|\bis\s+closing\b/iu;
const codexResumeActiveWriterPattern = /\balready\s+has\s+an\s+active\s+writer\b/iu;

/**
 * Explicitly matches genuine missing/corrupt rollout or thread-not-found RPC
 * errors rather than defaulting every unknown `thread/resume` RPC failure to
 * `harness_session_broken`.
 */
const codexBrokenResumePattern =
  /\bno\s+rollout\s+found\b|\brollout\b[^.\n]*\b(?:not\s+found|missing|corrupt(?:ed)?|invalid|unreadable|truncated|malformed|damaged)\b|\b(?:corrupt(?:ed)?|missing|invalid|unreadable|malformed|damaged)\s+rollout\b|\bfailed\s+to\s+(?:read|load|parse|open|deserialize)\b[^.\n]*\brollout\b|\b(?:thread|session|conversation)\s+(?:(?:id\s+)?\S+\s+)?(?:not\s+found|does\s+not\s+exist)\b|\bthread\s+not\s+found:|\binvalid_encrypted_content\b/iu;

function isCodexResumeRpcError(
  error: unknown,
  methods: readonly string[] = ["thread/resume"],
): error is OpensteerError {
  if (!(error instanceof OpensteerError) || error.code !== "harness_error") return false;
  if (!isRecord(error.details)) return false;
  return (
    typeof error.details.method === "string" &&
    methods.includes(error.details.method) &&
    typeof error.details.rpcCode === "number"
  );
}

export function isCodexResumeArchivedError(error: unknown): error is OpensteerError {
  return isCodexResumeRpcError(error) && codexResumeArchivedPattern.test(error.message);
}

export function isCodexResumeClosingError(error: unknown): error is OpensteerError {
  return isCodexResumeRpcError(error) && codexResumeClosingPattern.test(error.message);
}

export function isCodexActiveWriterError(error: unknown): error is OpensteerError {
  return isCodexResumeRpcError(error) && codexResumeActiveWriterPattern.test(error.message);
}

export function isBrokenCodexResumeRpcError(error: unknown): error is OpensteerError {
  if (!isCodexResumeRpcError(error, ["thread/resume", "thread/unarchive"])) return false;
  if (
    codexResumeActiveWriterPattern.test(error.message) ||
    codexResumeArchivedPattern.test(error.message) ||
    codexResumeClosingPattern.test(error.message)
  ) {
    return false;
  }
  return codexBrokenResumePattern.test(error.message);
}

export function classifyCodexResumeError(error: unknown): unknown {
  if (isCodexActiveWriterError(error)) {
    return new OpensteerError({
      cause: error,
      code: "conflict",
      details: { ...error.details, codexResumeConflict: "active_writer" },
      message:
        "This conversation is open in another Codex client, such as the Codex app, the Codex CLI, or an IDE extension. Codex lets one client write to a conversation at a time. Quit that client, then send your message again.",
      retryable: true,
    });
  }
  if (isBrokenCodexResumeRpcError(error)) {
    return new OpensteerError({
      cause: error,
      code: harnessSessionBrokenFailureCode,
      ...(error.details ? { details: error.details } : {}),
      message: error.message,
      retryable: true,
    });
  }
  if (isCodexResumeClosingError(error)) {
    return new OpensteerError({
      cause: error,
      code: "harness_error",
      ...(error.details ? { details: error.details } : {}),
      message: error.message,
      retryable: true,
    });
  }
  return error;
}
