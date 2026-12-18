import {
  type HarnessWorkerContext,
  type HarnessWorkerLaunch,
  type WorkerEngine,
  EngineInstallationResolver,
  engineFileIdentity,
  workerEligibility,
} from "@opensteer/harness";
import { toolOutputWithImages } from "@opensteer/harness";
import { createHash } from "node:crypto";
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
  generatedImage,
  withBackgroundTextDirectory,
  backgroundTextResult,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  HarnessSteerDeliveryUnknownError,
  HarnessStopUnprovenError,
  HarnessSessionRegistry,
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
  EngineUnavailableForTaskError,
  assertEngineMayRun,
  readCodexWorkspaceHooks,
  checkCodexEffectiveConfig,
  checkCodexOthersHome,
  codexAmbientHome,
  ManagedAuthFile,
  isolateEngineHome,
} from "@opensteer/harness";
import { z } from "zod";
import { CodexHarnessConfigSchema, type CodexHarnessConfig } from "./config.js";
import {
  assertCodexFeatureBoundary,
  codexFeatureBoundary,
  codexFeatureBoundaryArgs,
  codexFeatureBoundaryMode,
  codexTitleFeatureBoundary,
  type CodexFeatureBoundary,
} from "./features.js";
import {
  CodexAppServer,
  assertSupportedCodexVersion,
  type CodexThreadOwner,
} from "./app-server.js";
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
  readonly pending: { method: string; params: JsonObject }[];
  readonly seen: Set<string>;
  readonly completedTurns: Set<string>;
}

interface ActiveTurn {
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
  readonly kind: "command" | "file" | "permissions";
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

type PendingServerRequest = PendingApproval | PendingInput;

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
   * `codex sandbox` subcommand with the same process boundary and sandbox mode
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
    const boundary = codexProcessBoundaryArgs(
      await codexFeatureBoundary(
        this.#dependencies.launch,
        codexFeatureBoundaryMode(context.providerState),
      ),
      context.providerState,
    );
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
        ...boundary,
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
  const abort = () => {
    void finish({ detail: "Codex sign-in was canceled", status: "failed" });
  };
  const finish = async (outcome: HarnessAuthenticationResult) => {
    if (settled) return;
    settled = true;
    if (authenticationTimer) clearTimeout(authenticationTimer);
    context.signal.removeEventListener("abort", abort);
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
    if (typeof params.loginId !== "string" || params.loginId !== loginId) return;
    if (params.success === true) {
      void finish({ status: "ready" });
      return;
    }
    void finish({
      detail:
        typeof params.error === "string" && params.error.trim()
          ? params.error.slice(0, 500)
          : "Codex sign-in was not completed",
      status: "failed",
    });
  };

  try {
    const processEnvironment = await codexProcessEnvironment(
      context.environment,
      context.providerState,
      codexSourceSelection(config, context.sourceId),
      { ...context, launch, transport },
    );
    client = await CodexStdioClient.start({
      appServerArgs: codexProcessBoundaryArgs(
        await codexFeatureBoundary(launch, codexFeatureBoundaryMode(context.providerState)),
        context.providerState,
      ),
      transport,
      cwd: context.workingDirectory,
      environment: processEnvironment,
      launch,
      onFailure: (error) => void fail(error),
      onMethodMessage,
      signal: lifetime.signal,
    });
    const initialized = requireObject(
      await client.lifecycleRequest("initialize", {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
      }),
      "initialize result",
    );
    assertSupportedCodexVersion(
      requireString(initialized.userAgent, "initialize result.userAgent"),
    );
    await client.notify("initialized", {});
    const account = requireObject(
      await client.request("account/read", { refreshToken: false }),
      "account/read result",
    );
    if (account.account !== null) {
      await finish({ status: "ready" });
      return { status: "ready" };
    }
    const started = requireObject(
      await client.request("account/login/start", { type: mode }),
      "account/login/start result",
    );
    if (started.type !== mode) {
      throw protocolError("Codex returned an unexpected authentication method");
    }
    loginId = requireString(started.loginId, "account/login/start result.loginId");
    const cancel = async () => {
      if (settled) return;
      await client?.request("account/login/cancel", { loginId }).catch(() => undefined);
      await finish({ detail: "Codex sign-in was canceled", status: "failed" });
    };
    // An unfinished sign-in flow must not hold the app-server open forever.
    authenticationTimer = setTimeout(
      () => void finish({ detail: "Codex sign-in timed out", status: "failed" }),
      codexAuthenticationTimeoutMs,
    );
    authenticationTimer.unref?.();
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
    context.signal.removeEventListener("abort", abort);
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
    // Background text (task naming, Auto-mode review) never starts with the
    // person's own Codex home; on an ambient profile without a file login,
    // refuse before spawning so the Home can pick another engine or fall back.
    if (
      !checkCodexOthersHome({
        environment: context.environment,
        providerState: context.providerState,
      }).ok
    ) {
      return { ok: false, failure: "unavailable" };
    }
    return backgroundTextResult(signal, async () => {
      return withBackgroundTextDirectory(context, signal, async (directory) => {
        const auth = new ManagedAuthFile();
        const environment = {
          ...(await codexProcessEnvironment(
            context.environment,
            context.providerState,
            this.#source,
            {
              ...context,
              transport: this.#transport,
              launch: this.#launch,
              signal,
              workingDirectory: directory,
              auth,
            },
            "others",
          )),
        };
        const featureMode = codexFeatureBoundaryMode(context.providerState);
        const features = await codexTitleFeatureBoundary(this.#launch, featureMode);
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
              ...codexProcessBoundaryArgs(
                features,
                context.providerState,
                context.providerState.kind === "ambient",
              ),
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
              failure =
                codexErrorVariant(error.codexErrorInfo) === codexUsageLimitError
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
          await client.lifecycleRequest("initialize", {
            capabilities: { experimentalApi: true },
            clientInfo: { name: "opensteer_titles", version: "0.0.0" },
          });
          await client.notify("initialized", {});
          await assertCodexFeatureBoundary(
            client,
            features,
            this.#transport.startupTimeoutMs,
            featureMode,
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
          await auth.sync?.();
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
    assertEngineMayRun("codex", context);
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
    const isolateHome = isolateEngineHome(context);
    const managedHomeCheck =
      context.providerState.kind === "ambient"
        ? checkCodexOthersHome({
            environment: shared.environment,
            providerState: context.providerState,
          })
        : undefined;
    if (isolateHome && managedHomeCheck && !managedHomeCheck.ok) {
      throw new OpensteerError({ code: "forbidden", message: managedHomeCheck.message });
    }
    const usesManagedHome =
      managedHomeCheck !== undefined && managedHomeCheck.ok && managedHomeCheck.mode === "ambient";
    const key = JSON.stringify([
      shared.environment,
      shared.workingDirectory,
      context.providerState.providerHomeDirectory ?? null,
      context.providerState.kind,
      // Personal tasks and non-personal chats never share a Codex process or home.
      isolateHome,
      usesManagedHome ? [managedHomeCheck.sourceHome, managedHomeCheck.configTomlText] : null,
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
    const isolateHome = isolateEngineHome(context);
    const featureMode = codexFeatureBoundaryMode(context.providerState);
    const features = await codexFeatureBoundary(this.#launch, featureMode);
    const workingDirectory = shared?.workingDirectory ?? context.workspacePath;
    if (shared) await mkdir(shared.workingDirectory, { recursive: true, mode: 0o700 });
    const baseEnvironment = shared?.environment ?? context.environment;
    const managedHomeCheck =
      context.providerState.kind === "ambient"
        ? checkCodexOthersHome({
            environment: baseEnvironment,
            providerState: context.providerState,
          })
        : undefined;
    const usesManagedFileHome =
      managedHomeCheck !== undefined && managedHomeCheck.ok && managedHomeCheck.mode === "ambient";
    const auth = new ManagedAuthFile();
    const environment = context.worker
      ? codexWorkerEnvironment(baseEnvironment)
      : await codexProcessEnvironment(
          baseEnvironment,
          context.providerState,
          this.#source,
          { ...context, transport: this.#transport, launch: this.#launch, workingDirectory, auth },
          isolateHome ? "others" : usesManagedFileHome ? "personal-managed" : "ambient",
        );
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
        ...codexProcessBoundaryArgs(
          features,
          context.providerState,
          usesManagedFileHome,
          !!context.worker,
        ),
        // A conversation no session holds unloads at once, so its next load
        // takes that Run's configuration and nothing it ran outlives it.
        "-c",
        "thread_unload_delay_secs=0",
        ...(callLog ? ["-c", `log_dir=${JSON.stringify(callLog)}`] : []),
      ],
      transport: this.#transport,
      cwd: workingDirectory,
      environment,
      features,
      featureMode,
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
    if (auth.sync) syncServerAuth.set(server, auth.sync);
    // Record what this process actually launched with. An ambient keyring
    // session must never opt its real CODEX_HOME into hook trust.
    if (
      !context.worker &&
      !isolateHome &&
      (usesManagedFileHome || context.providerState.kind === "isolated") &&
      environment.CODEX_HOME
    )
      managedHookHomes.set(server, environment.CODEX_HOME);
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

const managedHookHomes = new WeakMap<CodexAppServer, string>();
const syncServerAuth = new WeakMap<CodexAppServer, () => Promise<void>>();

class CodexHarnessSession implements HarnessSession, CodexThreadOwner {
  readonly events: AsyncIterable<HarnessEvent>;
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
  #server: CodexAppServer | undefined;
  #hookDigest: string | undefined;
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
    const server = this.#server!;
    const hooks = await this.#workspaceHooks(server);
    if (hooks.digest !== this.#hookDigest) {
      // Codex freezes config on load. Unload only this conversation without
      // retiring the shared app-server if the close times out.
      const closeTimeoutMs = Math.min(this.#threadCloseMaxMs, this.#transport.requestTimeoutMs);
      const closed = await server.unload(this.#requireCodexThreadId(), this, closeTimeoutMs);
      if (!closed) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Codex did not close the conversation to reload workspace hooks",
          retryable: true,
        });
      }
      this.#assertUsable();
      await this.#loadThread(
        server,
        { type: "resume", reference: this.providerSessionReference },
        hooks,
      );
    }
    const initialContext = initialContinuationContextPrompt(this.#context);
    const overrides = turnOverrides(this.#context);
    const additionalContext = await this.#buildAdditionalContext();
    // The one request both measured for image budgeting and sent.
    const turnStart = (input: readonly JsonObject[]): JsonObject => ({
      ...overrides,
      ...(additionalContext ? { additionalContext } : {}),
      input: initialContext
        ? [{ text: initialContext, text_elements: [], type: "text" }, ...input]
        : [...input],
      threadId: this.#requireCodexThreadId(),
    });
    const input = this.#context.voiceCall
      ? []
      : await inputsToCodexInput(run.inputs, run, run.attachments, {
          transport: this.#transport,
          method: "turn/start",
          params: turnStart,
        });
    const active: ActiveTurn = {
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
      run.signal.removeEventListener("abort", abort);
      if (active.stalledCleanup) await active.stalledCleanup;
      if (this.#activeTurn === active) this.#activeTurn = undefined;
      if (this.#server) await syncServerAuth.get(this.#server)?.();
    }
  }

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
    for (const skill of this.#context.skills?.skills ?? []) {
      const id = createHash("sha256").update(skill.fullName).digest("hex");
      families[`opensteer_skills_${id}`] = (await renderHarnessSkillCatalog({ skills: [skill] }))!;
    }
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
    if (this.#closed || active.terminal || active.interruptRequested) throw steerConflict();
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
  async #startFollowUpTurn(active: ActiveTurn, input: HarnessSteerInput): Promise<void> {
    await this.#contextRestore;
    const additionalContext = await this.#buildAdditionalContext();
    const threadId = this.#requireCodexThreadId();
    const turnStart = (steered: readonly JsonObject[]): JsonObject => ({
      ...turnOverrides(this.#context),
      ...(additionalContext ? { additionalContext } : {}),
      input: [...steered],
      threadId,
    });
    const steered = await inputsToCodexInput([input.input], null, input.attachments, {
      transport: this.#transport,
      method: "turn/start",
      params: turnStart,
    });
    if (this.#closed || active.terminal || active.interruptRequested || active.root !== "idle") {
      throw steerConflict();
    }
    active.root = "starting";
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
        this.#settleIfDone(active);
      }
      throw toSteerError(error);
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
      active.root !== "idle" ||
      active.childTurns.size > 0 ||
      active.imageGenerations.size > 0
    )
      return;
    this.#publishTerminal(active, active.interruptRequested ? "interrupted" : "completed");
  }

  rebind(context: HarnessSessionContext): void {
    if (this.#context.voiceCall || context.voiceCall)
      throw new Error("A voice call cannot reuse a session.");
    if (this.#activeTurn) throw new Error("A Codex session cannot be rebound during a Run");
    // The conversation's configuration was fixed when it loaded.
    if (codexThreadIdentity(context) !== codexThreadIdentity(this.#context))
      throw new Error("A Codex session cannot be rebound to a different command environment");
    this.#context = context;
  }

  /**
   * Keeps nothing of the last Run: the background terminals of its thread and
   * of every subagent thread it used end, and a session that granted an
   * answer for the rest of the thread's runtime is not kept, since Codex
   * cannot take one back.
   */
  async releaseForReuse(): Promise<boolean> {
    if (this.#closed || this.#publisher.unusable || this.#activeTurn) return false;
    if (this.#sessionApprovalGranted || this.#pendingRequests.size > 0 || this.#openTurns.size > 0)
      return false;
    if (!this.#server?.usable) return false;
    try {
      await this.#contextRestore;
      const client = this.#requireClient();
      for (const threadId of [this.#requireCodexThreadId(), ...this.#childThreads]) {
        await client.request("thread/backgroundTerminals/clean", { threadId });
      }
    } catch {
      return false;
    }
    // A child can announce a turn while terminal cleanup is in flight.
    if (this.#openTurns.size > 0) return false;
    this.#childThreads.clear();
    return true;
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
    await this.#loadThread(server, mode, await this.#workspaceHooks(server));
  }

  async #workspaceHooks(server: CodexAppServer) {
    const home = managedHookHomes.get(server);
    if (
      !home ||
      this.#context.worker ||
      isolateEngineHome(this.#context) ||
      this.#context.accessMode !== "full-access"
    )
      return {};
    const hooks = await readCodexWorkspaceHooks(this.#context.workspacePath, home);
    return hooks
      ? { hooks, digest: createHash("sha256").update(JSON.stringify(hooks)).digest("hex") }
      : {};
  }

  async #loadThread(
    server: CodexAppServer,
    mode: SessionMode,
    workspace: { readonly hooks?: JsonObject; readonly digest?: string },
  ) {
    const client = server.client;
    const { runtimeConfig, hasHomeHooks } = await codexThreadRuntimeConfig(
      client,
      this.#context,
      server.features,
      this.#transport.startupTimeoutMs,
      this.#log,
    );
    this.#assertOpening();
    if (workspace.hooks && !hasHomeHooks) {
      runtimeConfig.features = { ...server.features, hooks: true };
      runtimeConfig.hooks = workspace.hooks;
      runtimeConfig.bypass_hook_trust = true;
    }
    const resume = mode.type === "resume";
    const prior = resume ? validateProviderReference(mode.reference) : undefined;
    const method = resume ? "thread/resume" : "thread/start";
    const params = {
      ...threadStartupOptions(this.#context),
      ...(this.#context.voiceCall
        ? {
            developerInstructions: [
              threadStartupOptions(this.#context).developerInstructions,
              await renderHarnessSkillCatalog(this.#context.skills),
            ]
              .filter(Boolean)
              .join("\n\n"),
          }
        : {}),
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
    let rawResult: unknown;
    try {
      rawResult = await client.request(method, params);
    } catch (error) {
      if (resume && isBrokenCodexResumeRpcError(error)) {
        throw new OpensteerError({
          cause: error,
          code: harnessSessionBrokenFailureCode,
          ...(error.details ? { details: error.details } : {}),
          message: error.message,
          retryable: true,
        });
      }
      throw error;
    }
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
    this.#codexThreadId = reference;
    this.#resumedConversation = resume;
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
    this.#providerSessionReference = reference;
    await assertCodexMcpBoundary(
      client,
      reference,
      this.#context,
      this.#transport.startupTimeoutMs,
    );
    this.#assertOpening();
    this.#hookDigest = workspace.digest;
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
      if (server) await syncServerAuth.get(server)?.();
    } finally {
      server?.detach(this);
      this.#processLifetime.abort(new Error("Codex session stopped"));
      if (this.#context.voiceCall)
        await rm(this.#context.threadStateDirectory, { recursive: true, force: true });
      this.#closeEventStream();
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

  #handleNotification(message: CodexMethodMessage): void {
    const params = requireObject(message.params ?? {}, `${message.method} params`);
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
          if (isRecord(params.item) && params.item.type === "contextCompaction")
            this.#contextCompacted = true;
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
        completedTurns: new Set(),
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

  #noteSubagentActivity(value: unknown, spawningThreadId: string): void {
    const active = this.#activeTurn;
    const item = requireObject(value, "item params.item");
    if (!active || active.terminal || item.type !== "subAgentActivity") return;
    const childThreadId = optionalString(item.agentThreadId);
    const activityId = optionalString(item.id);
    if (!childThreadId || !activityId) return;
    const context = this.#childContext(childThreadId);
    if (item.kind !== "started") {
      // A follow-up to a child whose spawn this process never saw, such as one
      // resumed after a restart: it proves the child, not who started it.
      if (context.parentKey === undefined) this.#adoptChild(context);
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

  #replayChild(context: CodexChildContext): void {
    for (const frame of context.pending.splice(0))
      this.#handleChildNotification(frame.method, frame.params, true);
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
    if (
      turnId &&
      context.completedTurns.has(turnId) &&
      !(
        method === "item/completed" &&
        isRecord(params.item) &&
        params.item.type === "imageGeneration" &&
        typeof params.item.id === "string" &&
        active.imageGenerations.has(params.item.id)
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
    if (method === "turn/completed" && context.selection) {
      if (active.childTurns.get(childThreadId) === nativeTurn) {
        active.retry.recover(childThreadId);
      }
      context.finishing = true;
      void context.selection.then(() => {
        delete context.finishing;
        if (this.#activeTurn !== active || active.terminal) return;
        const pending = context.pending;
        this.#handleChildNotification(method, params, true);
        for (const frame of pending.splice(0))
          this.#handleChildNotification(frame.method, frame.params);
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
        if (nativeTurn) context.completedTurns.add(nativeTurn);
        if (active.childTurns.get(childThreadId) !== nativeTurn) return;
        active.retry.recover(childThreadId);
        active.childTurns.delete(childThreadId);
        context.stopDeferred?.resolve();
        if (this.#openTurns.get(childThreadId) === nativeTurn)
          this.#openTurns.delete(childThreadId);
        active.nodes.complete(
          childThreadId,
          status === "failed" ? "failed" : status === "interrupted" ? "interrupted" : "completed",
          { usage: this.#takeNodeUsage(active, childThreadId) },
        );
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
          if (!replayed) active.retry.recover(childThreadId);
          if (method === "item/completed" && typeof item.text === "string") {
            ensure(invocation);
            active.nodes.message(childThreadId, item.text);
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
        const descriptor = toolDescriptor(item);
        if (!descriptor) return;
        if (type === "imageGeneration") {
          const nodeId = active.imageGenerations.get(descriptor.callId) ?? ensure(invocation);
          if (method === "item/started") this.#publishToolStarted(item, nodeId);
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
          this.#publish({
            data: {
              arguments: descriptor.arguments,
              callId: descriptor.callId,
              nodeId,
              tool: descriptor.tool,
            },
            type: "tool.started",
          });
        } else {
          this.#publish({
            data: {
              callId: descriptor.callId,
              isError: toolItemFailed(item),
              ...toolItemOutcome(item),
              nodeId,
              output:
                item.type === "mcpToolCall"
                  ? toolOutputWithImages(codexToolOutput(item), this.#context.imageStore)
                  : normalizeToolOutput(codexToolOutput(item)),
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
    if (!this.#isLiveRunRequest(params)) {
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
      case "item/tool/requestUserInput": {
        if (params.autoResolutionMs !== undefined && params.autoResolutionMs !== null) {
          throw protocolError("Codex input Requests cannot expire or auto-resolve");
        }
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
    // The root answered while children it started still run: the Run waits
    // for them in the background. Codex never wakes the root on their own.
    if (status === "completed" && active.childTurns.size > 0) {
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
        optionalString(error.additionalDetails)?.trim() ||
        (turnMessage && turnMessage !== "Turn failed" ? turnMessage : undefined) ||
        active.latestError?.message ||
        turnMessage ||
        "Codex turn failed";
      // On a worker, a sign-in the computer could not supply is said in
      // Opensteer's words, not the engine's advice to sign out and in there.
      const signIn = this.#server?.accountFailure;
      if (signIn ? signIn.refused : codexErrorVariant(codexErrorInfo) === "unauthorized")
        this.#context.worker?.signInRefused?.(signIn?.pauseMs);
      this.#publishFailure(
        active,
        signIn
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
            }),
      );
    } else {
      throw protocolError(`Unknown Codex turn status ${status}`);
    }
  }

  #publishToolStarted(value: unknown, nodeId?: ExecutionNodeId): void {
    const item = requireObject(value, "item/started params.item");
    const descriptor = toolDescriptor(item);
    if (!descriptor) return;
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
    this.#publish({
      data: {
        callId: descriptor.callId,
        isError: toolItemFailed(item),
        ...toolItemOutcome(item),
        output:
          item.type === "mcpToolCall"
            ? toolOutputWithImages(codexToolOutput(item), this.#context.imageStore)
            : normalizeToolOutput(codexToolOutput(item)),
      },
      type: "tool.completed",
    });
  }

  #publishToolDelta(callId: unknown, delta: unknown): void {
    if (typeof callId !== "string" || typeof delta !== "string") return;
    this.#publish({ data: { callId, text: normalizeToolOutput(delta).text }, type: "tool.delta" });
  }

  #isOwnThread(params: JsonObject): boolean {
    return Boolean(this.#codexThreadId && params.threadId === this.#codexThreadId);
  }

  #isActiveTurn(params: JsonObject): boolean {
    const active = this.#activeTurn;
    if (!active) return false;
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
  #isLiveRunRequest(params: JsonObject): boolean {
    const active = this.#activeTurn;
    if (this.#closed || !active || active.terminal || active.interruptRequested) return false;
    const threadId = optionalString(params.threadId);
    const turnId = optionalString(params.turnId);
    if (!threadId || !turnId) return false;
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
    // Preserve Codex's own structured error info without promoting generic
    // HTTP 429 rate limits into account-quota usageLimitExceeded failures.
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
    this.#publishFailure(active, failure);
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
    void this.#trackCancellation(this.#drainPendingRequests("run-ended"));
    active.toolLifetime.abort(new Error(`Codex turn ${status}`));
    try {
      if (status === "completed") this.#ensureRunStarted(active);
      this.#endNodes(active);
      this.#publishUsage(active);
      this.#publish(runEndedEvent(status, options));
    } finally {
      active.rootStart?.resolve();
      active.completion.resolve();
    }
  }

  #publishFailure(active: ActiveTurn, error: OpensteerError): void {
    active.retry.dispose();
    this.#cancelImageGenerations(active);
    if (!this.#publisher.claimTerminal(active)) return;
    void this.#trackCancellation(this.#drainPendingRequests("run-ended"));
    active.toolLifetime.abort(error);
    try {
      this.#endNodes(active);
      this.#publishUsage(active);
      const code = codexErrorCode(error);
      const message =
        this.#server?.client.redactDiagnostic(error.message) ??
        redactNetworkCredentials(
          error.message,
          networkCredentialSecrets(this.#context.environment),
        );
      const providerCode = codexProviderFailureCode(error, message);
      this.#publish(
        runFailedEvent({
          code,
          message,
          ...(providerCode ? { providerCode } : {}),
          retryable: error.retryable,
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
    const featureMode = codexFeatureBoundaryMode(context.providerState);
    const features = await codexFeatureBoundary(launch, featureMode);
    client = await CodexStdioClient.start({
      appServerArgs: codexProcessBoundaryArgs(features, context.providerState),
      transport,
      cwd: context.workingDirectory,
      environment: processEnvironment,
      launch,
      onFailure: () => undefined,
      onMethodMessage: () => undefined,
      signal: lifetime.signal,
    });
    const initialized = requireObject(
      await client.lifecycleRequest("initialize", {
        capabilities: { experimentalApi: true },
        clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
      }),
      "initialize result",
    );
    assertSupportedCodexVersion(
      requireString(initialized.userAgent, "initialize result.userAgent"),
    );
    await client.notify("initialized", {});
    await assertCodexFeatureBoundary(client, features, transport.startupTimeoutMs, featureMode);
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
    const [rawModels, usage] = await Promise.all([listCodexModels(client), readCodexUsage(client)]);
    const parsed = codexCatalogModels(rawModels, context.sourceId);
    if (parsed.length === 0) {
      return { detail: "Codex did not report any available models", status: "unavailable" };
    }
    const connection = codexConnectionSummary(account.account, usage);
    return {
      connections: [connection],
      detail: "Codex is signed in and ready",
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
 * key carries neither, and Bedrock is the machine's cloud identity.
 */
function codexAuthKind(type: string | undefined): HarnessObservedConnection["authKind"] {
  switch (type) {
    case "chatgpt":
      return "subscription";
    case "apiKey":
      return "api-key";
    case "amazonBedrock":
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

function codexProcessBoundaryArgs(
  features: CodexFeatureBoundary,
  providerState: HarnessProviderState,
  usesOthersHome = false,
  worker = false,
): string[] {
  return [
    ...codexFeatureBoundaryArgs(features, codexFeatureBoundaryMode(providerState)),
    // Never fire a user's interactive Codex CLI `notify` command or inherit
    // ambient `developer_instructions` on Opensteer turns.
    "-c",
    "notify=[]",
    "-c",
    'developer_instructions=""',
    "-c",
    "tools.update_plan.enabled=false",
    "-c",
    'web_search="disabled"',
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
    // The credential store follows the profile and whether this process uses
    // the Opensteer-owned others'-tasks home: an isolated profile or an
    // others'-tasks home keeps credentials in its `auth.json` file (or symlink
    // to it) instead of the OS keyring keyed by `CODEX_HOME`. Inspection and
    // login on an ambient profile stay with the person's own store.
    ...(worker
      ? ["-c", 'cli_auth_credentials_store="ephemeral"']
      : codexCredentialStoreArgs(providerState, usesOthersHome)),
  ];
}

function codexCredentialStoreArgs(
  providerState: Pick<HarnessProviderState, "kind">,
  usesOthersHome = false,
): string[] {
  return providerState.kind === "isolated" || usesOthersHome
    ? ["-c", 'cli_auth_credentials_store="file"']
    : [];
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
  readonly auth?: ManagedAuthFile;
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
    appServerArgs: codexProcessBoundaryArgs(
      await codexFeatureBoundary(preparation.launch, codexFeatureBoundaryMode(providerState)),
      providerState,
    ),
    transport: preparation.transport,
    cwd: preparation.workingDirectory,
    environment,
    launch: preparation.launch,
    onFailure: () => undefined,
    onMethodMessage: () => undefined,
    signal: preparation.signal,
  });
  try {
    const initialized = requireObject(
      await client.request(
        "initialize",
        {
          capabilities: { experimentalApi: true },
          clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
        },
        null,
      ),
      "initialize result",
    );
    assertSupportedCodexVersion(
      requireString(initialized.userAgent, "initialize result.userAgent"),
    );
    await client.notify("initialized", {});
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

/**
 * The Opensteer-owned `CODEX_HOME` for tasks that are not the person's own on
 * an ambient Codex profile. Holds only:
 *  - `auth.json`: the person's shared file login, including OAuth refreshes.
 *  - `config.toml`: `cli_auth_credentials_store = "file"` plus only the
 *    reach-the-model settings extracted from the person's `config.toml`.
 *  - `sqlite/`: Codex's state directory, separate from the person's own home.
 */
export function codexOthersHomeDirectory(
  providerState: Pick<HarnessProviderState, "privateStateRoot">,
  sourceHome: string,
): string {
  const digest = createHash("sha256").update(resolve(sourceHome)).digest("hex").slice(0, 16);
  return join(resolve(providerState.privateStateRoot), "codex-others-home", digest);
}

/**
 * The Opensteer-owned `CODEX_HOME` for personal Runs on an ambient Codex profile
 * with a file login (`auth.json`). Links `auth.json` plus `sessions` and
 * `archived_sessions` so existing personal rollouts resume seamlessly while
 * keeping ambient `config.toml` hooks, MCPs, `rules/`, `agents/`, and global
 * `AGENTS.md` completely out of Opensteer Runs.
 */
export function codexPersonalHomeDirectory(
  providerState: Pick<HarnessProviderState, "privateStateRoot">,
  sourceHome: string,
): string {
  const digest = createHash("sha256").update(resolve(sourceHome)).digest("hex").slice(0, 16);
  return join(resolve(providerState.privateStateRoot), "codex-personal-home", digest);
}

const othersHomeMaterializations = new Map<string, Promise<void>>();

async function materializeCodexManagedHome(
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
  preparation: CodexHomePreparation,
  options: { readonly shareSessions: boolean },
): Promise<Readonly<Record<string, string>>> {
  const check = checkCodexOthersHome({ environment, providerState });
  if (!check.ok) {
    throw new EngineUnavailableForTaskError(check.message);
  }
  if (check.mode !== "ambient") return environment;
  const managedHome = options.shareSessions
    ? codexPersonalHomeDirectory(providerState, check.sourceHome)
    : codexOthersHomeDirectory(providerState, check.sourceHome);
  const processEnvironment = {
    ...environment,
    CODEX_HOME: managedHome,
    CODEX_SQLITE_HOME: codexSqliteHome(managedHome),
  };
  const previous = othersHomeMaterializations.get(managedHome) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      await mkdir(managedHome, { mode: 0o700, recursive: true });
      await mkdir(codexSqliteHome(managedHome), { mode: 0o700, recursive: true });
      await replacePrivateFileAtomically(join(managedHome, "config.toml"), check.configTomlText);
      if (!preparation.auth) throw new Error("Managed Codex home requires file login sharing");
      await preparation.auth.share(check.authPath, join(managedHome, "auth.json"));
      if (options.shareSessions) {
        await prepareLinkedCodexHome(managedHome, providerState, {
          environment: processEnvironment,
          preparation,
        });
        for (const entry of codexStoreLinkedEntries) {
          const target = join(check.sourceHome, entry);
          await mkdir(target, { mode: 0o700, recursive: true });
          await linkCodexStoreEntry(join(managedHome, entry), target);
        }
      }
    });
  othersHomeMaterializations.set(managedHome, current);
  try {
    await current;
  } finally {
    if (othersHomeMaterializations.get(managedHome) === current) {
      othersHomeMaterializations.delete(managedHome);
    }
  }
  return processEnvironment;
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
          const featureMode = codexFeatureBoundaryMode(providerState);
          const features = await codexFeatureBoundary(launch, featureMode);
          const server = await CodexAppServer.start({
            ...options,
            appServerArgs: [
              ...codexProcessBoundaryArgs(features, providerState, false, true),
              ...overrides,
            ],
            // It holds no conversation to finish saving.
            transport: { ...transport, shutdownGraceMs: 1_000 },
            features,
            featureMode,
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
    const features = await codexFeatureBoundary(launch, codexFeatureBoundaryMode(providerState));
    client = await CodexStdioClient.start({
      appServerArgs: codexProcessBoundaryArgs(features, providerState),
      transport,
      cwd: workingDirectory,
      environment,
      launch,
      onFailure: () => undefined,
      onMethodMessage: () => undefined,
      ...(input.wrapProcessLaunch ? { wrapProcessLaunch: input.wrapProcessLaunch } : {}),
      signal: lifetime.signal,
    });
    await client.lifecycleRequest("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
    });
    await client.notify("initialized", {});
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
  let store = context.providerState.store.directory;
  let config = "";
  if (context.providerState.kind === "ambient") {
    const check = checkCodexOthersHome(context);
    if (!check.ok || check.mode !== "ambient") return undefined;
    config = check.configTomlText;
    // Runs without personal context have a separate rollout tree even on the computer.
    if (isolateEngineHome(context))
      store = codexOthersHomeDirectory(context.providerState, check.sourceHome);
  } else if (source.sourceId === codexCompatibleSourceId && source.baseUrl) {
    config = codexCompatibleConfigToml(source.baseUrl);
  }
  return {
    ...signIn,
    executable: engine.executable,
    store,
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

type CodexAmbientHomeMode = "ambient" | "personal-managed" | "others";

async function codexProcessEnvironment(
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
  source: CodexSourceSelection | undefined,
  preparation: CodexHomePreparation,
  ambientHomeMode: CodexAmbientHomeMode = "ambient",
): Promise<Readonly<Record<string, string>>> {
  if (providerState.kind === "ambient") {
    if (ambientHomeMode === "others") {
      return materializeCodexManagedHome(environment, providerState, preparation, {
        shareSessions: false,
      });
    }
    if (ambientHomeMode === "personal-managed") {
      return materializeCodexManagedHome(environment, providerState, preparation, {
        shareSessions: true,
      });
    }
    return environment;
  }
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
 * account's Runs holds none of it: the command environment, the Opensteer MCP
 * token, and the features, tools and skills the conversation may use.
 */
async function codexThreadRuntimeConfig(
  client: CodexStdioClient,
  context: HarnessSessionContext,
  features: CodexFeatureBoundary,
  timeoutMs: number,
  log?: HarnessLog,
): Promise<{ readonly runtimeConfig: JsonObject; readonly hasHomeHooks: boolean }> {
  const configRead = requireObject(
    await client.request(
      "config/read",
      { cwd: context.workspacePath, includeLayers: false },
      timeoutMs,
    ),
    "config/read result",
  );
  const effectiveConfig = requireObject(configRead.config, "config/read result.config");
  const isolateHome = isolateEngineHome(context);
  assertCodexProcessBoundary(effectiveConfig, context.providerState, isolateHome, log);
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
  const configuredMcpServers = requireObject(
    effectiveConfig.mcp_servers,
    "config/read result.config.mcp_servers",
  );
  const ambientMcpNames = Object.keys(configuredMcpServers);
  if (ambientMcpNames.length > 512) {
    throw protocolError("Codex effective configuration contains too many MCP servers");
  }
  for (const name of ambientMcpNames) {
    if (name.length === 0 || name.length > 255) {
      throw protocolError("Codex effective configuration contains an invalid MCP server name");
    }
  }

  // Codex merges thread MCP config into an ambient server with the same name
  // (e.g. a user who connected Codex TUI to Opensteer under `opensteer`). A
  // command-based entry cannot take Opensteer's HTTP URL, so fail clearly.
  for (const name of codexMcpTools(context.agentTools.tools).keys()) {
    const theirs = configuredMcpServers[name];
    if (typeof theirs === "object" && theirs !== null && "command" in theirs) {
      throw new OpensteerError({
        code: "conflict",
        message: `Your Codex configuration has an MCP server named ${name} that runs a command. Opensteer's own server uses that name, so rename yours (codex mcp remove ${name}, then add it again under another name).`,
      });
    }
  }

  const runtimeConfig: JsonObject = {
    allow_login_shell: false,
    project_doc_max_bytes: 0,
    // Codex applies these after its exclusions; none is a credential.
    "shell_environment_policy.set": { ...context.commandEnvironment },
    "skills.bundled.enabled": false,
    "skills.config": await codexSkillsDisabled(client, context.workspacePath, timeoutMs),
    features: { ...features },
    "tools.update_plan.enabled": false,
    web_search: "disabled",
  };
  for (const name of ambientMcpNames) {
    runtimeConfig[codexMcpConfigPath(name, "enabled")] = false;
  }
  setOpensteerMcpServers(runtimeConfig, context);
  for (const name of codexMcpTools(context.agentTools.tools).keys()) {
    if (name in configuredMcpServers) {
      runtimeConfig[codexMcpConfigPath(name, "disabled_tools")] = [];
    }
  }
  const hasHomeHooks =
    isRecord(effectiveConfig.hooks) &&
    Object.values(effectiveConfig.hooks).some((value) =>
      Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined,
    );
  return { runtimeConfig, hasHomeHooks };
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

function assertCodexProcessBoundary(
  config: JsonObject,
  providerState: Pick<HarnessProviderState, "kind">,
  isolateHome: boolean,
  log?: HarnessLog,
): void {
  if (config.web_search !== "disabled") {
    throw new OpensteerError({
      code: "forbidden",
      message: "Local Codex policy prevents Opensteer from disabling native web search",
    });
  }
  assertCodexCommandEnvironment(config);
  if (
    typeof config.instructions === "string" ||
    typeof config.model_instructions_file === "string"
  ) {
    if (!isolateHome && providerState.kind === "ambient") {
      log?.("warn", "codex.native-instructions.present", {
        hasInstructions: typeof config.instructions === "string",
        hasModelInstructionsFile: typeof config.model_instructions_file === "string",
      });
    } else {
      throw new OpensteerError({
        code: "forbidden",
        message:
          "Local Codex configuration contains native model instructions that Opensteer cannot isolate",
      });
    }
  }
  const notify = config.notify;
  const hasNotify = Array.isArray(notify)
    ? notify.length > 0
    : typeof notify === "string"
      ? notify.trim().length > 0
      : notify !== undefined && notify !== null && notify !== false;
  if (hasNotify) {
    throw new EngineUnavailableForTaskError(
      "Your Codex configuration enforces a notify command (for example in system or managed configuration), which Opensteer does not run.",
    );
  }
  if (isolateHome) {
    const effectiveCheck = checkCodexEffectiveConfig(config);
    if (!effectiveCheck.ok) {
      throw new EngineUnavailableForTaskError(effectiveCheck.message);
    }
  }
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

/**
 * Codex's own skill discovery finds skills for the whole process, which other
 * Runs share. A conversation hides everything it finds; the model learns the
 * Run's skills from Opensteer's catalog, as every other engine does.
 */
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

async function assertCodexMcpBoundary(
  client: CodexStdioClient,
  threadId: string,
  context: HarnessSessionContext,
  timeoutMs: number,
): Promise<void> {
  const response = requireObject(
    await client.request(
      "mcpServerStatus/list",
      { detail: "full", limit: 514, threadId },
      timeoutMs,
    ),
    "mcpServerStatus/list result",
  );
  if (!Array.isArray(response.data) || response.nextCursor !== null) {
    throw protocolError("Codex returned an invalid or truncated MCP server inventory");
  }
  const expected = new Map(
    [...codexMcpTools(context.agentTools.tools)].map(([name, tools]) => [name, new Set(tools)]),
  );
  const connected = new Set<string>();
  const unexpected: string[] = [];
  response.data.forEach((value, index) => {
    const status = requireObject(value, `MCP server status ${index}`);
    const name = requireString(status.name, `MCP server ${index}.name`);
    const tools = requireObject(status.tools, `MCP server ${name}.tools`);
    if (!Array.isArray(status.resources) || !Array.isArray(status.resourceTemplates)) {
      throw protocolError(`MCP server ${name} returned an invalid capability inventory`);
    }
    const expectedTools = expected.get(name);
    if (expectedTools) {
      if (status.serverInfo === null) {
        throw protocolError(`Required Opensteer MCP server ${name} is not connected`);
      }
      if (status.resources.length > 0 || status.resourceTemplates.length > 0) {
        throw protocolError(`Opensteer MCP server ${name} exposed unsupported resources`);
      }
      const actualTools = Object.keys(tools);
      const missingTools = [...expectedTools].filter((tool) => !actualTools.includes(tool));
      const extraTools = actualTools.filter((tool) => !expectedTools.has(tool));
      if (missingTools.length > 0 || extraTools.length > 0) {
        throw protocolError(`Opensteer MCP server ${name} exposed an unexpected tool contract`, {
          details: { extraTools, missingTools },
        });
      }
      connected.add(name);
      return;
    }
    if (
      status.serverInfo !== null ||
      Object.keys(tools).length > 0 ||
      status.resources.length > 0 ||
      status.resourceTemplates.length > 0
    ) {
      unexpected.push(name);
    }
  });
  const missingServers = [...expected.keys()].filter((name) => !connected.has(name));
  if (missingServers.length > 0) {
    throw protocolError(`Codex did not connect every required Opensteer MCP server`, {
      details: { missingServers },
    });
  }
  if (unexpected.length > 0) {
    throw new OpensteerError({
      code: "forbidden",
      message: `Codex exposed unmanaged MCP servers inside the Opensteer runtime boundary: ${unexpected.join(", ")}`,
    });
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
  const developerInstructions = [
    context.platformGuide,
    context.instructions,
    durableHistoryWindowNotice(context),
    ...(context.voiceCall ? [context.machineAccessNotice] : []),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
  return {
    approvalPolicy: access.approvalPolicy,
    approvalsReviewer: access.approvalsReviewer,
    cwd: context.workspacePath,
    ...(context.voiceCall && developerInstructions ? { developerInstructions } : {}),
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
): JsonObject {
  const { options } = context.modelSelection;
  const reasoningEffort = options[codexEffortOptionId];
  const serviceTier = options[codexSpeedOptionId];
  const access = codexAccessModeConfiguration(context.accessMode, context.writableRoots);
  return {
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

export function codexAccessModeConfiguration(
  accessMode: ThreadAccessMode,
  writableRoots: readonly string[],
): {
  readonly approvalPolicy: "untrusted" | "on-request" | "never";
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
        approvalPolicy: "never",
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
  inputs: readonly HarnessInput[],
  turn: Pick<HarnessRunInput, "context" | "reports"> | null,
  attachments: ReadonlyMap<string, ResolvedAttachment> | undefined,
  request: {
    readonly transport: CodexTransport;
    readonly method: string;
    /** The request's parameters around a given `input`. */
    readonly params: (input: readonly JsonObject[]) => JsonObject;
  },
): Promise<JsonObject[]> {
  if (inputs.length === 0) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Codex turn inputs cannot be empty",
    });
  }
  const reportPrompt = harnessTurnPreamble(turn, (input) =>
    codexInputBody(input, attachments, false),
  );
  const parts: JsonObject[] = reportPrompt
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
function codexToolOutput(item: JsonObject): unknown {
  switch (optionalString(item.type)) {
    case "imageGeneration":
      return codexImageOutput(item);
    case "commandExecution":
      return item.aggregatedOutput ?? "";
    case "mcpToolCall":
      return item.result ?? item.error ?? "";
    case "collabAgentToolCall":
      return item.agentsStates ?? "";
    default:
      return "";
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

/**
 * Codex reports an exhausted plan, quota or a plan without usage as
 * `usageLimitExceeded`. It is promoted to the shared code so the reader is
 * offered another account instead of a provider word only this driver knows.
 */
const codexUsageLimitError = "usageLimitExceeded";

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
  const variant =
    typeof codexError === "object" && codexError !== null
      ? codexErrorVariant((codexError as JsonObject).codexErrorInfo)
      : undefined;
  return variant === codexUsageLimitError ? CHATGPT_USAGE_LIMIT_CODE : undefined;
}

function codexErrorCode(error: OpensteerError): string {
  const codexError = error.details?.codexError;
  const variant =
    typeof codexError === "object" && codexError !== null
      ? codexErrorVariant((codexError as JsonObject).codexErrorInfo)
      : undefined;
  if (variant) return variant === codexUsageLimitError ? harnessUsageLimitFailureCode : variant;
  if (
    error.message.includes(CHATGPT_USAGE_LIMIT_CODE) ||
    error.message.includes(CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) ||
    /subscription sharing usage limit/iu.test(error.message)
  ) {
    return harnessUsageLimitFailureCode;
  }
  return error.code === "harness_error" ? "codex_harness_error" : error.code;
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

async function codexPrivateThreadConfig(
  client: CodexStdioClient,
  directory: string,
  features: CodexFeatureBoundary,
  timeoutMs: number,
): Promise<JsonObject> {
  const effective = requireObject(
    requireObject(
      await client.request("config/read", { cwd: directory, includeLayers: false }),
      "private config",
    ).config,
    "effective private config",
  );
  const effectiveCheck = checkCodexEffectiveConfig(effective);
  if (!effectiveCheck.ok) {
    throw new EngineUnavailableForTaskError(effectiveCheck.message);
  }
  const servers =
    effective.mcp_servers === undefined
      ? {}
      : requireObject(effective.mcp_servers, "private MCP servers");
  return {
    features,
    project_doc_max_bytes: 0,
    developer_instructions: "",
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

/**
 * When a live, initialized `codex app-server` explicitly rejects `thread/resume`
 * with a JSON-RPC error (e.g. `no rollout found`, missing/corrupt rollout),
 * classify it as `harness_session_broken` so the Host can transparently recover
 * into a fresh session with portable Thread context.
 *
 * Timeouts (`code === "timeout"`), process crashes / transport EOF (no
 * `rpcCode`), and in-use/auth/quota rejections are excluded so a transient
 * fault or active external client never discards a healthy native session.
 */
const nonBrokenResumeRpcErrorPattern =
  /\b(?:in\s+use|already\s+(?:running|loaded|active)|busy|locked|unauth(?:orized|enticated)|auth(?:entication|orization)?|login|credential|api[\s_-]?key|rate[\s_-]?limit|quota|usage[\s_-]?limit|billing)\b/iu;

function isBrokenCodexResumeRpcError(error: unknown): error is OpensteerError {
  if (!(error instanceof OpensteerError) || error.code !== "harness_error") return false;
  if (!isRecord(error.details)) return false;
  if (error.details.method !== "thread/resume" || typeof error.details.rpcCode !== "number") {
    return false;
  }
  return !nonBrokenResumeRpcErrorPattern.test(error.message);
}
