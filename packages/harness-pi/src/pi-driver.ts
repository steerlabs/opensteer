import { includedAiModel, includedAiName, includedAiProvider } from "@opensteer/core";
import {
  assertIncludedChoice,
  includedEnvironment,
  includedError,
  includedKey,
  storeIncluded,
} from "./included-ai.js";
import {
  createProviderProtocolLogger,
  engineCommands,
  contextMeasurement,
  slashInput,
  SubagentNodes,
  toolOutputWithImages,
  type HarnessLog,
  type ProviderProtocolLogger,
  backgroundWakeId,
} from "@opensteer/harness";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { isRecord } from "@opensteer/shared/isRecord";
import { readBoundedRegularFile } from "@opensteer/shared/privateFiles";
import { engineDiagnosticSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import { mkdir, open as openFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  attachmentMaxBytes,
  attachmentImageMaxPixels,
  attachmentNativeImageMediaTypes,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
  canonicalModelReference,
  createId,
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  harnessUsageLimitFailureCode,
  modelDisplayName,
  type HarnessInstanceId,
  type ModelSelection,
  type PendingRequest,
  type RequestId,
  RequestFormFieldSchema,
  requestFormAnswersProblem,
  type RequestFormField,
  type RequestResponse,
  type ToolIdentity,
  type UserId,
} from "@opensteer/core";
import { maxHarnessModelsPerCatalog } from "@opensteer/protocol";
import {
  Deferred,
  runTitleProcess,
  withBackgroundTextDirectory,
  backgroundTextResult,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  HarnessSteerDeliveryUnknownError,
  HarnessSessionRegistry,
  TurnPublisher,
  assertFreshProviderSessionContext,
  attachLabSubProviders,
  initialContinuationContextPrompt,
  boundedDenialNote,
  clampConnectionLabel,
  CompatibleEndpointHttpError,
  compatibleEndpointFailureDetail,
  discoverCompatibleEndpointModels,
  durableHistoryWindowNotice,
  compatibleEndpointHost,
  harnessInputHeader,
  importModelServerSettingsKey,
  modelServerSettingsKey,
  modelServerSettingsMethod,
  modelServerSettingsMethodId,
  harnessTurnPreamble,
  nativeImageBase64Budget,
  prepareNativeImage,
  resolvedInputParts,
  opensteerToolIdentity,
  ProviderRetryTracker,
  formatRetryBudgetMessage,
  profileHarnessProviderStoreScope,
  providerSecretFile,
  reasoningEffortLabel,
  renderHarnessSkillCatalog,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  secretInputAuthentication,
  spawnSupervised,
  toHarnessError,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type ModelServerProbeOptions,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessEvent,
  type HarnessInput,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLogoutSelection,
  type HarnessModelDescriptor,
  type HarnessObservedConnection,
  type HarnessProviderState,
  type HarnessProviderStoreScope,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSteerInput,
  type ResolvedAttachment,
} from "@opensteer/harness";
import { z } from "zod";
import {
  PI_SUPPORTED_VERSION_RANGE,
  PiHarnessConfigSchema,
  TESTED_PI_VERSION,
  isSupportedPiVersion,
  type PiHarnessConfig,
} from "./config.js";
import {
  encodePiExtensionSyncPayload,
  piAccessModeEnv,
  piExtensionFileName,
  piExtensionPathEnv,
  piExtensionProtocolVersion,
  piExtensionSource,
  piHandshakePrefix,
  piMcpTokenEnv,
  piMcpUrlEnv,
  piSyncCommandName,
  type PiExtensionRequest,
  type PiExtensionSyncPayload,
  type PiExtensionToolDefinition,
  type PiToolAnswer,
} from "./extension.js";
import {
  PiLoginMessageSchema,
  piLoginScriptFileName,
  piLoginScriptSource,
  piPackageEntryUrl,
} from "./login.js";
import {
  connectPiMcpServer,
  piAgentToolsServer,
  type PiMcpConnect,
  type PiMcpConnection,
} from "./mcp.js";
import {
  PiRpcClient,
  piCommand,
  piProtocolLineBytes,
  piWriteBufferBytes,
  runPiCommand,
  toPiProcessError,
  type PiLaunch,
} from "./process.js";
import {
  PiLineFramer,
  optionalNumber,
  optionalString,
  protocolError,
  requireObject,
  requireString,
  type JsonObject,
  type PiMessage,
} from "./protocol.js";
import {
  piAccessModeGate,
  piAccessModes,
  piApiKeySetupMethodId,
  piCommandTools,
  piCompatibleProviderId,
  piCompatibleSourceId,
  piDeviceCodeSetupMethodId,
  piFileChangeTools,
  piReadOnlyTools,
  piSetupMethods,
  piSourceRow,
  piSources,
  type PiEffectiveAccessMode,
  type PiSourceRow,
} from "./sources.js";

export {
  piAccessModeGate,
  piAccessModes,
  piCommandTools,
  piCompatibleProviderId,
  piCompatibleSourceId,
  piFileChangeTools,
  piReadOnlyTools,
  piSetupMethods,
  piSourceRow,
  piSourceTable,
  piSources,
  type PiAccessModeGate,
  type PiCredentialKind,
  type PiEffectiveAccessMode,
  type PiSourceRow,
} from "./sources.js";
export {
  encodePiExtensionSyncPayload,
  piAccessModeEnv,
  piExtensionFileName,
  piExtensionPathEnv,
  piExtensionProtocolVersion,
  piExtensionSource,
  piHandshakePrefix,
  piMcpTokenEnv,
  piMcpUrlEnv,
  piSyncCommandName,
  type PiExtensionRequest,
  type PiExtensionSyncPayload,
  type PiExtensionToolDefinition,
  type PiToolAnswer,
  type PiToolContent,
} from "./extension.js";
export {
  PiLoginMessageSchema,
  piLoginScriptFileName,
  piLoginScriptSource,
  piPackageEntryUrl,
} from "./login.js";
export {
  connectPiMcpServer,
  piAgentToolsServer,
  piToolCallTimeoutMs,
  piToolContent,
  type PiMcpConnect,
  type PiMcpConnectOptions,
  type PiMcpConnection,
  type PiMcpServerPlan,
} from "./mcp.js";
export {
  PI_MIN_SUPPORTED_VERSION,
  PI_SUPPORTED_VERSION_RANGE,
  PiHarnessConfigSchema,
  TESTED_PI_VERSION,
  isSupportedPiVersion,
  parsePiSemver,
  type PiHarnessConfig,
  type PiSemver,
} from "./config.js";
export type { PiLaunch } from "./process.js";

type SessionMode =
  { readonly type: "start" } | { readonly reference: string; readonly type: "resume" };

/**
 * Pi keeps no permission system, no native question tool, and no way to attach
 * bytes to a prompt that Opensteer can supply: a Thread input's non-text part
 * is an artifact id, and nothing on the Runner turns one into bytes, so
 * `prompt.images` has no source to fill it from and attachments are declared
 * false rather than silently dropped (pi-facts §8).
 */
const piHarnessCapabilities: HarnessCapabilities = Object.freeze({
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
  longRequestHold: true,
  // The driver is Pi's MCP client, and it maps an image content block onto the
  // image block a Pi tool result carries, so the model sees the picture.
  mcpImageContent: true,
  // Pi loads `AGENTS.md` (or `CLAUDE.md`) from the Workspace and its ancestors.
  readsWorkingFolderInstructions: true,
  resume: true,
  steering: true,
  toolCalls: true,
  userInput: false,
  warmReuse: true,
  warmSelection: { model: true, options: ["thinking"] },
});

/** Every built-in tool this driver was written against, used to fail closed on a new one. */
const piKnownTools: readonly string[] = [
  ...piCommandTools,
  ...piFileChangeTools,
  ...piReadOnlyTools,
];

const piAuthFileName = "auth.json";
const piModelsFileName = "models.json";
const piInstructionsFileName = "opensteer-instructions.md";
const piAuthFileMaxBytes = 256 * 1_024;
const piStartupTimeoutMs = 20_000;
const piInterruptTimeoutMs = 60_000;
const piVersionTimeoutMs = 20_000;
const piAuthCheckTimeoutMs = 30_000;
const piCatalogTimeoutMs = 60_000;
const piCompatibleModelsTimeoutMs = 5_000;
const piDeviceCodeTimeoutMs = 10 * 60_000;
const piDenialNoteMaxBytes = 20_000;
const piLoginLineMaxBytes = 64 * 1_024;
const primaryConnectionSlot = "primary";

export interface PiHarnessDependencies {
  readonly startupTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  /** Pi's staged `dist/bundle/cli.js`, as the catalog's `script` runtime names it. */
  readonly executable: string;
  /**
   * The Runner's own verified Node. `process.execPath` is Electron when the
   * desktop app hosts the Runner, which cannot run Pi.
   */
  readonly nodeExecutable: string;
  /** How a compatible endpoint's model list is fetched; injected by tests. */
  readonly fetchModels?: typeof fetch;
  /** Where model server apps keep their own settings; the Runner's home by default. */
  readonly modelServerHome?: string;
  /** How Opensteer's MCP servers are reached; injected by tests. */
  readonly connectMcpServer?: PiMcpConnect;
  /** How the device-code sign-in child is started; injected by tests. */
  readonly spawnLoginProcess?: typeof spawnSupervised;
}

export class PiHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("pi");
  readonly sources = piSources;
  /** `piAccessModeGate` translates each of them into the tool names the extension stops on. */
  readonly accessModes = piAccessModes;
  readonly capabilities = piHarnessCapabilities;
  readonly configSchema = PiHarnessConfigSchema;
  readonly environmentVariables = ["PI_CODING_AGENT_DIR"] as const;
  /**
   * Pi records a session's own directory inside the session file and resumes
   * strictly from that file, so one profile's conversations are its own. The
   * conservative default is the correct one here (X4).
   */
  readonly providerStoreScope: HarnessProviderStoreScope = profileHarnessProviderStoreScope;
  readonly #dependencies: PiHarnessDependencies;

  constructor(dependencies: PiHarnessDependencies) {
    this.#dependencies = dependencies;
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection = { methodId: piApiKeySetupMethodId },
  ): Promise<HarnessAuthenticationStart> {
    const config = PiHarnessConfigSchema.parse(context.config);
    if (selection.connectionSlot && selection.connectionSlot !== primaryConnectionSlot) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Pi connection" });
    }
    const row = piSourceRow(context.sourceId);
    if (context.providerState.kind !== "isolated") {
      // An ambient profile is the person's own `~/.pi/agent`. Writing a
      // Deployment's credential into it would hand that credential to
      // everything else on the computer that runs Pi.
      throw new OpensteerError({ code: "bad_request", message: ambientSignInDetail(row) });
    }
    if (
      row.sourceId === piCompatibleSourceId &&
      selection.methodId === modelServerSettingsMethodId
    ) {
      // The same literal store a pasted key takes: `auth.json` is never
      // interpolated, where `models.json` would run a leading `!`.
      await importModelServerSettingsKey(
        config,
        async (key) => {
          await materializePiProviderHome(context.providerState);
          await writePiCredential(context.providerState, row.authKey, { key, type: "api_key" });
        },
        piModelServerProbeOptions(this.#dependencies, context.signal),
      );
      return { status: "ready" };
    }
    if (selection.methodId === piApiKeySetupMethodId) {
      if (!row.credentials.includes("api-key")) {
        throw new OpensteerError({ code: "bad_request", message: "Unknown Pi setup method" });
      }
      const storeKey = (key: string) => {
        if (row.sourceId !== "anthropic") throw new Error("Wrong account for included AI.");
        return storeIncluded(isolatedPiProviderHome(context.providerState), key);
      };
      const start = secretInputAuthentication({
        cancelledDetail: "The API key was not entered",
        engineLabel: "Pi",
        inputLabel: `${row.label} API key`,
        requiredMessage: `${row.label} API key is required`,
        signal: context.signal,
        store: async (key) => {
          if (config.includedAi) return storeKey(key);
          await materializePiProviderHome(context.providerState);
          await writePiCredential(context.providerState, row.authKey, { key, type: "api_key" });
        },
        storeFailedDetail: `The ${row.label} API key could not be stored`,
      });
      // Pi reads the key file again for every request, so what runs goes on with the new key.
      return config.includedAi && start.status === "pending"
        ? { ...start, renew: async (key) => storeKey(key) }
        : start;
    }
    if (selection.methodId === piDeviceCodeSetupMethodId) {
      if (!row.credentials.includes("device-code")) {
        throw new OpensteerError({ code: "bad_request", message: "Unknown Pi setup method" });
      }
      return startPiDeviceCodeLogin(row, context, this.#dependencies);
    }
    throw new OpensteerError({ code: "bad_request", message: "Unknown Pi setup method" });
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection = {},
  ): Promise<void> {
    PiHarnessConfigSchema.parse(context.config);
    if (selection.connectionSlot && selection.connectionSlot !== primaryConnectionSlot) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Pi connection" });
    }
    const row = piSourceRow(context.sourceId);
    if (context.providerState.kind !== "isolated") {
      // There is no Opensteer-held credential to remove, and Pi's own sign-out
      // would take the person's.
      throw new OpensteerError({ code: "bad_request", message: ambientSignOutDetail(row) });
    }
    await removePiCredential(context.providerState, row.authKey);
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    // Removing the Opensteer record never removes ambient provider files: an
    // ambient profile shares the computer's own Pi home.
    if (context.providerState.kind !== "isolated") return;
    await this.logout(context);
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    const config = PiHarnessConfigSchema.parse(context.config);
    const row = piSourceRow(context.sourceId);
    const environment = await piProcessEnvironment(
      context.environment,
      context.providerState,
      config.includedAi && context.signal,
    );
    const version = await readPiVersion(
      this.#dependencies,
      environment,
      context.workingDirectory,
      context.signal,
    );
    if (version) return version;
    if (row.sourceId === piCompatibleSourceId) {
      return inspectPiCompatibleEndpoint(config, context, row, this.#dependencies);
    }
    const auth = await readPiAuthStatus(
      this.#dependencies,
      environment,
      context.workingDirectory,
      row.provider,
      context.signal,
    );
    const isolated = context.providerState.kind === "isolated";
    if (auth.status !== "ready") {
      return {
        connections: [
          {
            ...piConnectionAuthKind(row, undefined),
            connectionSlot: primaryConnectionSlot,
            label: row.label,
            status: "authentication-required",
          },
        ],
        detail: isolated
          ? `Add a ${row.label} credential before using this account`
          : `Sign in to ${row.label} with Pi on this computer before using this account`,
        ...(isolated && !config.includedAi ? { setupMethods: piSetupMethods(row) } : {}),
        status: "authentication-required",
      };
    }
    let catalog: Awaited<ReturnType<typeof readPiCatalog>>;
    try {
      catalog = await readPiCatalog(
        this.#dependencies,
        environment,
        context.workingDirectory,
        row,
        context.signal,
      );
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "harness_error") {
        return {
          detail: config.includedAi ? includedError(error.message) : error.message,
          status: "unavailable",
        };
      }
      throw error;
    }
    const { commands } = catalog;
    const models = config.includedAi
      ? catalog.models
          .filter((model) => model.nativeModelId === includedAiModel)
          .map((model) => ({
            ...model,
            providerId: ModelProviderIdSchema.parse(includedAiProvider),
            displayName: includedAiName,
            isDefault: true,
            acceptsImages: false,
            options: [],
          }))
      : catalog.models;
    if (models.length === 0) {
      return {
        detail: `Pi reported no ${row.label} models for this account`,
        status: "unavailable",
      };
    }
    const credential =
      isolated && !config.includedAi
        ? await readPiCredential(context.providerState, row.authKey)
        : undefined;
    const { authKind } = piConnectionAuthKind(row, credential);
    const grouped = attachLabSubProviders(models);
    return {
      connections: [
        {
          authKind,
          ...(row.billingLabel ? { billingLabel: row.billingLabel } : {}),
          connectionSlot: primaryConnectionSlot,
          label: clampConnectionLabel(row.label) ?? row.label,
          logoutSupported: isolated && !config.includedAi,
          status: "connected" as const,
        },
      ],
      detail: `Pi is signed in to ${row.label} and ready`,
      models: grouped.models,
      commands,
      ...(grouped.subProviders.length > 0 ? { subProviders: grouped.subProviders } : {}),
      ...(isolated && !config.includedAi ? { setupMethods: piSetupMethods(row) } : {}),
      status: "ready",
    };
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    const config = PiHarnessConfigSchema.parse(context.config);
    const row = piSourceRow(context.sourceId);
    if (row.sourceId === piCompatibleSourceId && config.baseUrl === undefined) {
      throw new OpensteerError({
        code: "bad_request",
        message: "This account has no base URL for its OpenAI-compatible endpoint",
      });
    }
    return new PiHarnessAdapter(context.instanceId, config, row, this.#dependencies, context.log);
  }
}

function ambientSignInDetail(row: PiSourceRow): string {
  return `Sign in to ${row.label} with Pi yourself on this computer; Opensteer never writes a credential into your own Pi home.`;
}

function ambientSignOutDetail(row: PiSourceRow): string {
  return `This account uses your own Pi sign-in for ${row.label}; sign out with Pi yourself.`;
}

function piConnectionAuthKind(
  row: PiSourceRow,
  credential: PiCredential | undefined,
): { readonly authKind: NonNullable<HarnessObservedConnection["authKind"]> } {
  if (credential?.type === "oauth") return { authKind: "subscription" };
  if (credential?.type === "api_key") return { authKind: "api-key" };
  // With nothing stored — an ambient profile, or one inspected before its first
  // sign-in — the row says which kinds it can hold; a row that offers only the
  // device flow can only be a subscription.
  return {
    authKind:
      row.credentials.length === 1 && row.credentials[0] === "device-code"
        ? "subscription"
        : "api-key",
  };
}

class PiHarnessAdapter implements HarnessAdapter {
  readonly capabilities = piHarnessCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #config: PiHarnessConfig;
  readonly #dependencies: PiHarnessDependencies;
  readonly #log: HarnessLog | undefined;
  readonly #row: PiSourceRow;
  readonly #sessions = new HarnessSessionRegistry<PiHarnessSession>("Pi");

  constructor(
    instanceId: HarnessInstanceId,
    config: PiHarnessConfig,
    row: PiSourceRow,
    dependencies: PiHarnessDependencies,
    log?: HarnessLog,
  ) {
    this.instanceId = instanceId;
    this.#config = config;
    this.#row = row;
    this.#dependencies = dependencies;
    this.#log = log;
  }

  async generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    return backgroundTextResult(signal, async () => {
      assertIncludedChoice(this.#config.includedAi, modelSelection);
      const environment = await piProcessEnvironment(
        context.environment,
        context.providerState,
        this.#config.includedAi && signal,
      );
      // Background text signs in through the profile's own Pi agent folder and
      // loads nothing else from it: no tools, extensions, skills, prompt
      // templates, context files or project-local files.
      const text = await withBackgroundTextDirectory(context, signal, (directory) =>
        runTitleProcess(
          context,
          {
            executable: this.#dependencies.nodeExecutable,
            args: [
              ...piCommand(this.#dependencies.executable),
              "--print",
              "--no-session",
              "--no-tools",
              "--no-extensions",
              "--no-skills",
              "--no-context-files",
              "--no-prompt-templates",
              // no-context-files excludes AGENTS.md and CLAUDE.md, but Pi
              // 1.11.0 discovers SYSTEM.md and APPEND_SYSTEM.md separately
              // unless overridden.
              "--system-prompt",
              "Follow the prompt. Never use tools.",
              "--append-system-prompt",
              " ",
              "--provider",
              this.#row.provider,
              "--model",
              piModelSelectionId(modelSelection),
              "--thinking",
              piThinkingOption(modelSelection) ?? "off",
              "--no-approve",
            ],
            cwd: directory,
            environment,
          },
          signal,
          prompt,
        ),
      ).catch((error: unknown) => {
        if (this.#config.includedAi) throw new Error(includedError(""));
        throw error;
      });
      if (this.#config.includedAi && text.includes("ia1.cc_")) throw new Error(includedError(""));
      return text;
    });
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    // Pi names the session file, so the reference only exists once the process
    // has answered `get_state`.
    return this.#sessions.openUnreferenced(() => this.#open(context, { type: "start" }));
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    const reference = validateProviderReference(providerSessionReference);
    return this.#sessions.open(reference, () => this.#open(context, { reference, type: "resume" }));
  }

  async close(): Promise<void> {
    await this.#sessions.close();
  }

  #open(context: HarnessSessionContext, mode: SessionMode): Promise<PiHarnessSession> {
    return PiHarnessSession.open(
      this.#config,
      this.#row,
      this.#dependencies,
      context,
      mode,
      (closed) => this.#sessions.release(closed),
      this.#log,
    );
  }
}

interface BufferedSteer {
  readonly images: readonly {
    readonly data: string;
    readonly mimeType: string;
    readonly type: "image";
  }[];
  readonly message: string;
  readonly steerId: string;
}

interface ActiveTurn {
  readonly commandBytes: Map<string, number>;
  readonly asyncAgents: Set<string>;
  readonly nodes: SubagentNodes;
  waitingForAgents?: boolean;
  wakeTimer?: ReturnType<typeof setTimeout>;
  /** Number of `agent_start` events observed in this turn. */
  agentStartCount: number;
  /**
   * Assistant messages Pi has ended in this Run. A thought's block id names
   * the message it belongs to, because Pi counts content from zero in each.
   */
  assistantMessages: number;
  /**
   * Pi's latest message in this run was a final answer. When Pi then starts
   * on a steered message, that answer was the reply of a turn of its own.
   */
  answered: boolean;
  /** Pi settled while a steered message was still to open a turn of its own. */
  awaitingSteeredTurn: boolean;
  /** Steers buffered while compaction was active, replayed FIFO on compaction_end. */
  readonly bufferedSteers: BufferedSteer[];
  /** Whether a compaction episode is currently active during this turn. */
  compacting: boolean;
  compactionCancelled: boolean;
  compactionReason: "automatic" | "manual";
  readonly completion: Deferred<void>;
  /** Number of steer `prompt` RPC commands currently awaiting Pi's response. */
  inFlightSteers: number;
  interruptPromise?: Promise<void>;
  interruptRequested: boolean;
  manualCompactInFlight: boolean;
  /**
   * Pi emits a failed assistant `message_end` before `auto_retry_start` or
   * overflow compaction recovery, so hold the error until Pi either recovers
   * or settles.
   */
  pendingError?: OpensteerError;
  promptInFlight: boolean;
  promptMayBeCommandOnly: boolean;
  replayingBufferedSteers: boolean;
  readonly requestedBy: UserId;
  readonly retry: ProviderRetryTracker;
  stalledCleanup?: Promise<void>;
  readonly runId: HarnessRunInput["runId"];
  sawAgentActivity: boolean;
  sawInitialUserMessage: boolean;
  settleProbeGeneration: number;
  settleWhenIdle: boolean;
  started: boolean;
  terminal: boolean;
  /** Thinking Pi has streamed in its current assistant message, by content index. */
  readonly thinking: Map<number, string>;
  readonly toolLifetime: AbortController;
  /**
   * FIFO queue of steer ids accepted with `disposition === "queued"` (or legacy
   * responders omitting `disposition`). Popped in order on subsequent user
   * `message_start` events rather than matching raw text strings.
   */
  readonly unreadSteers: string[];
  readonly usage: MutableUsage;
  usageReported: boolean;
}

interface MutableUsage {
  cacheWriteTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  stated: boolean;
}

interface PendingApproval {
  readonly extensionRequestId: string;
  readonly kind: "command" | "file-change";
}

const piSettleProbeTimeoutMs = 2_000;
const piSettleProbeRetryDelayMs = 100;
const piSettleProbeMaxAttempts = 3;
const piFastInterruptStateTimeoutMs = 500;

class PiHarnessSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  readonly #config: PiHarnessConfig;
  #context: HarnessSessionContext;
  readonly #dependencies: PiHarnessDependencies;
  readonly #log: HarnessLog | undefined;
  readonly #onClose: (session: PiHarnessSession) => void;
  readonly #pendingRequests = new Map<
    RequestId,
    | PendingApproval
    | { kind: "dialog"; method: string; extensionRequestId: string; field: RequestFormField }
  >();
  #wake: undefined | { id: string; events: PiMessage[] };
  #allowWake = false;
  #asyncRuns: Record<string, unknown>[] = [];
  readonly #processLifetime = new AbortController();
  readonly #protocolLogger: ProviderProtocolLogger;
  readonly #publisher: TurnPublisher;
  readonly #row: PiSourceRow;
  readonly #abortListener: () => void;
  readonly #handshake = new Deferred<void>();
  readonly #connections = new Map<string, PiMcpConnection>();
  readonly #toolServers = new Map<string, string>();
  #activeTurn: ActiveTurn | undefined;
  #appliedAccessMode: PiEffectiveAccessMode | undefined;
  #appliedMcpToken: string | undefined;
  #appliedMcpToolsKey: string | undefined;
  #appliedMcpUrl: string | undefined;
  #appliedModelId: string | undefined;
  #appliedThinkingLevel: string | undefined;
  #client: PiRpcClient | undefined;
  #closed = false;
  #extensionPath = "";
  #handshakeFailure: OpensteerError | undefined;
  #handshakeSeen = false;
  #handshakeNonce = "";
  #isCompacting = false;
  #providerSessionReference: string | undefined;
  #reusable = true;
  #settled: Deferred<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  #terminatingForInterrupt = false;
  #toolDefinitions: readonly PiExtensionToolDefinition[] = [];

  private constructor(
    config: PiHarnessConfig,
    row: PiSourceRow,
    dependencies: PiHarnessDependencies,
    context: HarnessSessionContext,
    onClose: (session: PiHarnessSession) => void,
    log?: HarnessLog,
  ) {
    this.#config = config;
    this.#row = row;
    this.#dependencies = dependencies;
    this.#log = config.includedAi ? undefined : log;
    this.#context = context;
    this.#onClose = onClose;
    this.#protocolLogger = createProviderProtocolLogger({
      // Grants rotate during a session. Never put its raw protocol in a file.
      directory: config.includedAi ? undefined : context.protocolLogDirectory,
      driver: "pi",
      secrets: [...engineDiagnosticSecrets(context.environment), context.agentTools.token].filter(
        Boolean,
      ),
      sessionKey: context.threadId,
    });
    this.#publisher = new TurnPublisher();
    this.events = this.#publisher.events;
    this.#abortListener = () => void this.stop();
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  static async open(
    config: PiHarnessConfig,
    row: PiSourceRow,
    dependencies: PiHarnessDependencies,
    context: HarnessSessionContext,
    mode: SessionMode,
    onClose: (session: PiHarnessSession) => void,
    log?: HarnessLog,
  ): Promise<PiHarnessSession> {
    if (context.signal.aborted) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Pi session was cancelled before startup",
      });
    }
    const session = new PiHarnessSession(config, row, dependencies, context, onClose, log);
    try {
      await session.#initialize(mode);
      return session;
    } catch (error) {
      await session.#stop(false);
      if (config.includedAi) throw new Error(includedError(""));
      throw error;
    }
  }

  get providerSessionReference(): string {
    if (!this.#providerSessionReference) {
      throw new OpensteerError({
        code: "internal",
        message: "Pi session has not finished opening",
      });
    }
    return this.#providerSessionReference;
  }

  async execute(run: HarnessRunInput): Promise<void> {
    this.#assertUsable();
    if (this.#activeTurn) {
      throw new OpensteerError({
        code: "conflict",
        message: "Pi session already has an active turn",
      });
    }
    // The engine may be older than the computer's last sleep.
    const includedHome =
      this.#config.includedAi && isolatedPiProviderHome(this.#context.providerState);
    if (includedHome)
      await includedKey(includedHome, AbortSignal.any([this.#context.signal, run.signal]));
    const first = run.inputs[0];
    const slash = slashInput(first);
    const prompt = inputsToPiPrompt(run.inputs, run, run.attachments);
    const notices = [
      this.#context.machineAccessNotice,
      initialContinuationContextPrompt(this.#context),
    ];
    const message = (slash ? [prompt, ...notices] : [...notices, prompt])
      .filter(Boolean)
      .join("\n\n");
    const images = await piImages("prompt", run.inputs, message, run.attachments);
    const active: ActiveTurn = {
      commandBytes: new Map(),
      asyncAgents: new Set(),
      nodes: new SubagentNodes((e) => this.#publish(e)),
      agentStartCount: 0,
      answered: false,
      assistantMessages: 0,
      awaitingSteeredTurn: false,
      bufferedSteers: [],
      compacting: this.#isCompacting,
      compactionCancelled: false,
      compactionReason: "automatic",
      completion: new Deferred<void>(),
      inFlightSteers: 0,
      interruptRequested: run.signal.aborted,
      manualCompactInFlight: false,
      promptInFlight: false,
      promptMayBeCommandOnly: message.trimStart().startsWith("/"),
      replayingBufferedSteers: false,
      requestedBy: run.requestedBy,
      retry: new ProviderRetryTracker({
        publish: (event) => this.#publish(event),
        secrets: engineDiagnosticSecrets(this.#context.environment),
        onBudgetExceeded: (record) => {
          if (active.terminal || active.interruptRequested) return;
          active.interruptRequested = true;
          const failure = new OpensteerError({
            code: "harness_error",
            message: formatRetryBudgetMessage(record, active.retry.budgetMs),
            retryable: true,
          });
          if (this.#client) {
            const client = this.#client;
            active.stalledCleanup = client
              .command("clear_queue")
              .catch(() => undefined)
              .then(() => client.command("abort", {}, piInterruptTimeoutMs))
              .then(() => undefined)
              .catch(() => {
                this.#closeEventStream(failure);
              });
          }
          this.#publisher.latchUnusable(failure);
          this.#publishFailure(active, failure);
        },
        log: this.#log,
        logContext: { harness: "pi", runId: run.runId },
      }),
      runId: run.runId,
      sawAgentActivity: false,
      sawInitialUserMessage: false,
      settleProbeGeneration: 0,
      settleWhenIdle: false,
      started: false,
      terminal: false,
      thinking: new Map(),
      toolLifetime: new AbortController(),
      unreadSteers: [],
      usage: emptyUsage(),
      usageReported: false,
    };
    this.#allowWake = false;
    this.#activeTurn = active;
    this.#settled = new Deferred<void>();
    const abort = () => {
      active.interruptRequested = true;
      active.retry.dispose();
      void this.#interruptActive(active);
    };
    if (!run.signal.aborted) run.signal.addEventListener("abort", abort, { once: true });
    try {
      if (run.signal.aborted) {
        this.#publishTerminal(active, "interrupted");
        return;
      }
      await this.#syncReboundState();
      if (run.signal.aborted || active.interruptRequested) {
        this.#publishTerminal(active, "interrupted");
        return;
      }
      const wake = this.#wake;
      if (wake && run.inputs.some((input) => backgroundWakeId(input) === wake.id)) {
        this.#wake = undefined;
        this.#ensureRunStarted(active);
        for (const event of wake.events) this.#handleEvent(event);
        await active.completion.promise;
        return;
      }
      // No key came: this ends here, and nothing goes out with the old one.
      if (includedHome) includedEnvironment(includedHome);
      const compact =
        slash && first && run.inputs.length === 1 && !images.length
          ? /^\/compact(?:\s+([\s\S]*))?$/u.exec(
              resolvedInputParts(first, run.attachments).body.trim(),
            )
          : null;
      if (compact) {
        this.#ensureRunStarted(active);
        const customInstructions = compact[1]?.trim();
        active.manualCompactInFlight = true;
        await this.#requireClient().requireOk(
          "compact",
          customInstructions ? { customInstructions } : {},
          null,
        );
        this.#publishTerminal(active, active.interruptRequested ? "interrupted" : "completed");
        return;
      }
      active.promptInFlight = true;
      let response: PiMessage;
      try {
        response = await this.#requireClient().command(
          "prompt",
          { message, images },
          slash ? null : undefined,
        );
      } finally {
        active.promptInFlight = false;
      }
      if (response.success !== true) {
        // Pi refuses a prompt before the model is ever reached when no
        // credential resolves; that is the Run's failure, not a protocol fault.
        throw new OpensteerError({
          code: "harness_error",
          message: optionalString(response.error) ?? "Pi refused the prompt",
        });
      }
      this.#ensureRunStarted(active);
      const disposition = isRecord(response.data)
        ? optionalString(response.data.disposition)
        : undefined;
      if (disposition === "handled" || (slash && !disposition && !active.sawAgentActivity)) {
        active.promptMayBeCommandOnly = true;
        if (
          !active.sawAgentActivity &&
          !active.compacting &&
          active.bufferedSteers.length === 0 &&
          active.inFlightSteers === 0
        ) {
          this.#scheduleSettleProbe(active, false);
        }
      } else if (
        active.settleWhenIdle &&
        !active.compacting &&
        active.bufferedSteers.length === 0 &&
        active.inFlightSteers === 0
      ) {
        this.#scheduleSettleProbe(active, true);
      }
      if (active.interruptRequested) void this.#interruptActive(active);
      await active.completion.promise;
    } catch (error) {
      if (!active.terminal) {
        if (run.signal.aborted || this.#closed || this.#terminatingForInterrupt) {
          this.#publishTerminal(active, "interrupted");
        } else {
          this.#publishFailure(active, toHarnessError(error, "Pi turn failed"));
        }
      }
    } finally {
      clearTimeout(active.wakeTimer);
      active.retry.dispose();
      run.signal.removeEventListener("abort", abort);
      if (active.stalledCleanup) await active.stalledCleanup;
      if (this.#activeTurn === active) this.#activeTurn = undefined;
    }
  }

  async interrupt(): Promise<void> {
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    active.interruptRequested = true;
    active.retry.dispose();
    await this.#interruptActive(active);
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const active = this.#activeTurn;
    if (!active || active.terminal || active.interruptRequested) throw steerConflict();
    const message = inputsToPiPrompt([input.input], null, input.attachments);
    // Preparing images sends nothing, so a failure here is a definite refusal.
    const images = await piImages("steer", [input.input], message, input.attachments);
    if (active.terminal || active.interruptRequested) throw steerConflict();
    const entry: BufferedSteer = { images, message, steerId: input.input.messageId };
    active.settleProbeGeneration += 1;
    if (this.#isCompacting || active.compacting) {
      active.bufferedSteers.push(entry);
      this.#protocolLogger.logMeta("steer_buffered_during_compaction", {
        bufferedCount: active.bufferedSteers.length,
        steerId: entry.steerId,
      });
      return;
    }
    await this.#submitSteer(active, entry, true);
  }

  async #submitSteer(
    active: ActiveTurn,
    entry: BufferedSteer,
    throwOnFailure: boolean,
  ): Promise<void> {
    const client = this.#requireClient();
    const settledBeforeSend = active.settleWhenIdle || active.awaitingSteeredTurn;
    const agentStartsBeforeSend = active.agentStartCount;
    active.inFlightSteers += 1;
    let response: PiMessage;
    try {
      response = await client.command("prompt", {
        images: entry.images,
        message: entry.message,
        streamingBehavior: "steer",
      });
    } catch (error) {
      active.inFlightSteers -= 1;
      if (
        active.settleWhenIdle &&
        active.inFlightSteers === 0 &&
        active.bufferedSteers.length === 0 &&
        !active.compacting
      ) {
        this.#scheduleSettleProbe(active, true);
      }
      if (!throwOnFailure) return;
      const failure = toHarnessError(error, "Failed to steer the Pi turn");
      throw new HarnessSteerDeliveryUnknownError(failure.message, { cause: failure });
    }
    active.inFlightSteers -= 1;
    if (response.success !== true) {
      const errorText = optionalString(response.error) ?? "";
      // Race condition: compaction started right as the steer crossed the wire.
      if (
        (this.#isCompacting || active.compacting) &&
        errorText.startsWith("Cannot submit a prompt while compaction is in progress")
      ) {
        active.bufferedSteers.unshift(entry);
        this.#protocolLogger.logMeta("steer_rebuffered_during_compaction", {
          steerId: entry.steerId,
        });
        return;
      }
      if (
        active.settleWhenIdle &&
        active.inFlightSteers === 0 &&
        active.bufferedSteers.length === 0 &&
        !active.compacting
      ) {
        this.#scheduleSettleProbe(active, true);
      }
      if (!throwOnFailure) {
        this.#protocolLogger.logMeta("replayed_steer_rejected", {
          error: errorText,
          steerId: entry.steerId,
        });
        return;
      }
      throw new OpensteerError({
        code: "conflict",
        message: errorText || "Pi has no steerable active turn",
      });
    }
    const disposition = isRecord(response.data)
      ? optionalString(response.data.disposition)
      : undefined;
    if (disposition === "queued") {
      active.unreadSteers.push(entry.steerId);
    } else if (disposition === "handled") {
      // Slash command or extension handled the steer immediately; no user message_start will follow.
      if (
        active.settleWhenIdle &&
        active.inFlightSteers === 0 &&
        active.bufferedSteers.length === 0 &&
        !active.compacting
      ) {
        this.#scheduleSettleProbe(active, true);
      }
      return;
    } else if (
      disposition === undefined &&
      !settledBeforeSend &&
      !active.settleWhenIdle &&
      active.agentStartCount === agentStartsBeforeSend
    ) {
      // Compatibility with older/fake Pi responders that omit `disposition`:
      // only treat as queued if the steer didn't already open a fresh turn.
      active.unreadSteers.push(entry.steerId);
    }
    if (
      active.settleWhenIdle &&
      active.inFlightSteers === 0 &&
      active.bufferedSteers.length === 0 &&
      !active.compacting &&
      disposition !== "started"
    ) {
      this.#scheduleSettleProbe(active, true);
    }
  }

  async #replayBufferedSteers(active: ActiveTurn): Promise<void> {
    if (
      active.terminal ||
      active.interruptRequested ||
      this.#closed ||
      this.#isCompacting ||
      active.compacting ||
      active.bufferedSteers.length === 0
    ) {
      return;
    }
    active.replayingBufferedSteers = true;
    try {
      while (active.bufferedSteers.length > 0) {
        if (
          active.terminal ||
          active.interruptRequested ||
          this.#closed ||
          this.#isCompacting ||
          active.compacting
        ) {
          break;
        }
        const next = active.bufferedSteers.shift();
        if (!next) break;
        await this.#submitSteer(active, next, false);
      }
    } finally {
      active.replayingBufferedSteers = false;
      if (
        !active.terminal &&
        !active.compacting &&
        active.bufferedSteers.length === 0 &&
        active.inFlightSteers === 0 &&
        (active.settleWhenIdle || (active.promptMayBeCommandOnly && !active.sawAgentActivity))
      ) {
        this.#scheduleSettleProbe(active, active.settleWhenIdle);
      }
    }
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    this.#assertUsable();
    const pending = this.#pendingRequests.get(requestId);
    if (!pending) throw new OpensteerError({ code: "not_found", message: "Pi Request not found" });
    if (pending.kind === "dialog") {
      if (
        response.kind !== "form" ||
        requestFormAnswersProblem([pending.field], response.answers, response.attachments)
      )
        throw invalidPiRequestResponse();
      const value = response.answers.answer?.[0];
      this.#pendingRequests.delete(requestId);
      await this.#requireClient().send({
        type: "extension_ui_response",
        id: pending.extensionRequestId,
        ...(pending.method === "confirm" ? { confirmed: value === "yes" } : { value }),
      });
      return;
    }
    if (response.kind !== "choice" || !piApprovalOptionIds.has(response.optionId)) {
      throw invalidPiRequestResponse();
    }
    const note = boundedDenialNote(response.text, {
      maximumBytes: piDenialNoteMaxBytes,
      tooLong: invalidPiRequestResponse,
    });
    this.#pendingRequests.delete(requestId);
    await this.#answerExtension(
      pending.extensionRequestId,
      response.optionId === "allow-once"
        ? { decision: "allow" }
        : { decision: "deny", ...(note ? { note: piDenialNote(pending.kind, note) } : {}) },
    );
  }

  rebind(context: HarnessSessionContext): void {
    if (this.#activeTurn) throw new Error("A Pi session cannot be rebound during a Run");
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    this.#context = context;
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  async releaseForReuse(): Promise<boolean> {
    return (
      !this.#closed &&
      this.#reusable &&
      !this.#terminatingForInterrupt &&
      !this.#publisher.unusable &&
      !this.#activeTurn &&
      !this.#isCompacting &&
      !!this.#client &&
      !this.#client.failed &&
      this.#pendingRequests.size === 0
    );
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop(true);
    return this.#stopPromise;
  }

  async #initialize(mode: SessionMode): Promise<void> {
    const context = this.#context;
    const environment = await piProcessEnvironment(
      context.environment,
      context.providerState,
      this.#config.includedAi && context.signal,
    );
    assertIncludedChoice(this.#config.includedAi, context.modelSelection);
    if (context.providerState.kind === "isolated" && this.#row.sourceId === piCompatibleSourceId) {
      const apiKey = optionalString(
        (await readPiCredential(context.providerState, this.#row.authKey))?.key,
      );
      const models = await discoverCompatibleEndpointModels(
        this.#config,
        apiKey ? { kind: "api-key", apiKey } : { kind: "none" },
        {
          ...(this.#dependencies.fetchModels
            ? { fetchModels: this.#dependencies.fetchModels }
            : {}),
          signal: context.signal,
          timeoutMs: this.#config.answerTimeoutMs ?? piCompatibleModelsTimeoutMs,
        },
      );
      const model = models.find(
        (candidate) => candidate.nativeModelId === piModelSelectionId(context.modelSelection),
      );
      if (!model) {
        throw new OpensteerError({
          code: "harness_error",
          message: `The endpoint no longer lists ${piModelSelectionId(context.modelSelection)}`,
        });
      }
      if (model.unavailableReason || !model.contextWindow) {
        throw new OpensteerError({
          code: "harness_error",
          message:
            model.unavailableReason ??
            `Set the context window for ${piModelSelectionId(context.modelSelection)}`,
        });
      }
      await writePiModelsFile(
        context.providerState,
        models.filter((candidate) => !candidate.unavailableReason),
        this.#config,
      );
    }
    const resumed =
      mode.type === "resume" ? await this.#verifyResumeTarget(mode.reference) : undefined;
    const useRpcFallback = this.#dependencies.connectMcpServer !== undefined;
    const mcpTransport: "http" | "rpc" | "none" = useRpcFallback
      ? "rpc"
      : context.agentTools.tools.length > 0
        ? "http"
        : "none";
    if (mcpTransport === "rpc") {
      await this.#connectToolServers();
    } else {
      this.#toolServers.clear();
      for (const toolName of context.agentTools.tools) {
        this.#toolServers.set(toolName, piAgentToolsServer);
      }
      this.#toolDefinitions = context.agentTools.tools.map((name) => ({
        description: name,
        inputSchema: { properties: {}, type: "object" },
        name,
        server: piAgentToolsServer,
      }));
    }
    await mkdir(resolve(context.threadStateDirectory), { mode: 0o700, recursive: true });
    const instructionsPath = piInstructionsPath(context);
    await mkdir(dirname(instructionsPath), { mode: 0o700, recursive: true });
    const skillCatalog = await renderHarnessSkillCatalog(context.skills);
    await replacePrivateFileAtomically(
      instructionsPath,
      piInstructions(context, this.#toolDefinitions, skillCatalog),
    );
    const gate = piAccessModeGate(context.accessMode);
    this.#handshakeNonce = createId("request");
    this.#extensionPath = join(resolve(context.threadStateDirectory), piExtensionFileName);
    await replacePrivateFileAtomically(
      this.#extensionPath,
      piExtensionSource({
        allowedTools: context.agentTools.tools,
        extensionPath: this.#extensionPath,
        gate,
        handshakeNonce: this.#handshakeNonce,
        instructionsPath,
        knownTools: piKnownTools,
        mcpStartupTimeoutMs: this.#dependencies.startupTimeoutMs ?? piStartupTimeoutMs,
        mcpTransport,
        tools: mcpTransport === "rpc" ? this.#toolDefinitions : [],
        workspaceRoot: context.workspacePath,
      }),
    );

    const launchEnvironment: Record<string, string> = {
      ...environment,
      [piAccessModeEnv]: gate.mode,
      [piExtensionPathEnv]: this.#extensionPath,
      ...(mcpTransport === "http"
        ? {
            [piMcpTokenEnv]: context.agentTools.token,
            [piMcpUrlEnv]: context.agentTools.url,
          }
        : {}),
    };

    this.#client = PiRpcClient.start({
      args: piProcessArguments({
        context,
        extensionPath: this.#extensionPath,
        ...(mode.type === "resume" ? { sessionPath: mode.reference } : {}),
      }),
      cwd: context.workspacePath,
      environment: launchEnvironment,
      extraSecrets: [context.agentTools.token],
      launch: piLaunch(this.#dependencies),
      onEvent: (event) => this.#handleEvent(event),
      onFailure: (error) => this.#handleConnectionFailure(error),
      onNonProtocolLine: (preview) => {
        this.#log?.("warn", "Pi emitted non-protocol stdout line", {
          harness: "pi",
          preview: preview.slice(0, 200),
        });
      },
      protocolLogger: this.#protocolLogger,
      shutdownGraceMs: this.#dependencies.shutdownGraceMs,
      signal: this.#processLifetime.signal,
      wrapProcessLaunch: context.wrapProcessLaunch,
    });

    await this.#awaitHandshake();
    await this.#selectModel({ force: true });
    const state = requireObject(
      (await this.#requireClient().requireOk("get_state")).data,
      "Pi get_state result",
    );
    const sessionFile = resolve(
      context.workspacePath,
      requireString(state.sessionFile, "Pi get_state sessionFile"),
    );
    const sessionId = requireString(state.sessionId, "Pi get_state sessionId");
    if (mode.type === "resume" && resumed) {
      // A resume attaches to exactly the recorded conversation or fails: Pi
      // silently mints a fresh session when the file it is pointed at is gone
      // (measured), and a fork would lose the Thread's continuation identity.
      if (sessionFile !== resolve(mode.reference)) {
        throw protocolError(
          `Pi attached to ${sessionFile} while Opensteer asked for ${mode.reference}`,
        );
      }
      if (sessionId !== resumed.sessionId) {
        throw protocolError(
          `Pi resumed session ${sessionId} while Opensteer asked for ${resumed.sessionId}`,
        );
      }
    }
    this.#providerSessionReference = sessionFile;
    this.#appliedAccessMode = gate.mode;
    this.#appliedMcpUrl = context.agentTools.url;
    this.#appliedMcpToken = context.agentTools.token;
    this.#appliedMcpToolsKey = JSON.stringify(context.agentTools.tools);
  }

  /**
   * Synchronizes any live state that changed across a warm `rebind()`:
   * model selection, thinking level, access mode, and MCP endpoint/token.
   */
  async #syncReboundState(): Promise<void> {
    await this.#selectModel({ force: false });

    const nextMode = piAccessModeGate(this.#context.accessMode).mode;
    const nextUrl = this.#context.agentTools.url;
    const nextToken = this.#context.agentTools.token;
    const nextTools = this.#context.agentTools.tools;
    const nextToolsKey = JSON.stringify(nextTools);
    const accessModeChanged = nextMode !== this.#appliedAccessMode;
    const mcpChanged =
      nextUrl !== this.#appliedMcpUrl ||
      nextToken !== this.#appliedMcpToken ||
      nextToolsKey !== this.#appliedMcpToolsKey;
    if (!accessModeChanged && !mcpChanged) return;

    const useRpcFallback = this.#dependencies.connectMcpServer !== undefined;
    if (useRpcFallback) {
      if (mcpChanged) {
        await Promise.allSettled(
          [...this.#connections.values()].map((connection) => connection.close()),
        );
        this.#connections.clear();
        this.#toolServers.clear();
        await this.#connectToolServers();
      }
      if (accessModeChanged) {
        await this.#sendExtensionSync({ accessMode: nextMode });
      }
    } else {
      this.#toolServers.clear();
      for (const toolName of nextTools) {
        this.#toolServers.set(toolName, piAgentToolsServer);
      }
      await this.#sendExtensionSync({
        ...(accessModeChanged ? { accessMode: nextMode } : {}),
        ...(mcpChanged && nextTools.length > 0
          ? { allowedTools: nextTools, mcpToken: nextToken, mcpUrl: nextUrl }
          : {}),
      });
    }

    this.#appliedAccessMode = nextMode;
    this.#appliedMcpUrl = nextUrl;
    this.#appliedMcpToken = nextToken;
    this.#appliedMcpToolsKey = nextToolsKey;
  }

  async #sendExtensionSync(payload: PiExtensionSyncPayload): Promise<void> {
    const encoded = encodePiExtensionSyncPayload(payload);
    const response = await this.#requireClient().command("prompt", {
      message: `/${piSyncCommandName} ${encoded}`,
    });
    if (response.success !== true) {
      throw protocolError(
        `Pi extension refused runtime sync: ${optionalString(response.error) ?? "no reason"}`,
      );
    }
    const disposition = isRecord(response.data)
      ? optionalString(response.data.disposition)
      : undefined;
    if (disposition !== undefined && disposition !== "handled") {
      throw protocolError("Opensteer Pi extension did not handle runtime sync");
    }
  }

  /**
   * Reads the recorded session header before the process starts. Pi writes the
   * file lazily, on the first message (pi-facts §3), so a reference naming a
   * file that never materialized — a Run that failed before its first prompt —
   * is a conversation that does not exist, and this is where that is said
   * rather than letting Pi open a brand new session at the same path
   * (measured: it does, with a new id and `messageCount: 0`).
   */
  async #verifyResumeTarget(reference: string): Promise<{ readonly sessionId: string }> {
    const header = await readPiSessionHeader(reference);
    if (!header) {
      throw new OpensteerError({
        code: "not_found",
        message: `The Pi session ${reference} no longer exists on this computer`,
      });
    }
    // Pi keys sessions by the directory they were started in and will not
    // continue one from elsewhere without forking it (pi-facts §3). Both sides
    // are resolved through their links first: Pi records its own resolved
    // `process.cwd()`, and a Workspace can be reached through a symlink.
    const [recorded, workspace] = await Promise.all([
      realpath(header.cwd).catch(() => resolve(header.cwd)),
      realpath(this.#context.workspacePath),
    ]);
    if (recorded !== workspace) {
      throw new OpensteerError({
        code: "conflict",
        message: `The Pi session ${reference} belongs to ${header.cwd}, not this Workspace`,
      });
    }
    return { sessionId: header.id };
  }

  /**
   * Opens the Opensteer MCP server from inside the Runner (used when a test
   * injects `connectMcpServer`; production sessions connect directly from the
   * extension over local HTTP `fetch()`).
   */
  async #connectToolServers(): Promise<void> {
    const context = this.#context;
    const connect = this.#dependencies.connectMcpServer ?? connectPiMcpServer;
    const connectOptions = {
      signal: this.#processLifetime.signal,
      timeoutMs: this.#dependencies.startupTimeoutMs ?? piStartupTimeoutMs,
    };
    const plans = [
      {
        name: piAgentToolsServer,
        token: context.agentTools.token,
        toolNames: context.agentTools.tools,
        url: context.agentTools.url,
      },
    ];
    const definitions: PiExtensionToolDefinition[] = [];
    for (const plan of plans) {
      const connection = await connect(plan, connectOptions);
      this.#connections.set(plan.name, connection);
      for (const definition of await connection.listTools(connectOptions)) {
        if (this.#toolServers.has(definition.name)) {
          throw new OpensteerError({
            code: "conflict",
            message: `Two Opensteer servers offer a tool named ${definition.name}`,
          });
        }
        this.#toolServers.set(definition.name, plan.name);
        definitions.push(definition);
      }
    }
    this.#toolDefinitions = definitions;
  }

  /**
   * Pi cannot be asked which extensions loaded — `get_commands` lists commands,
   * not registered tools — and an extension that fails to load leaves Pi with no
   * gate at all and none of Opensteer's tools (measured; pi-facts risk 1). So
   * the extension announces itself with a per-session nonce and the session
   * refuses to run without it.
   */
  async #awaitHandshake(): Promise<void> {
    await withTimeout(
      this.#handshake.promise,
      this.#dependencies.startupTimeoutMs ?? piStartupTimeoutMs,
      {
        timeoutError: () =>
          new OpensteerError({
            code: "harness_error",
            message: "The Opensteer extension did not load in Pi",
          }),
      },
    );
    if (this.#handshakeFailure) throw this.#handshakeFailure;
    this.#requireClient();
  }

  async #selectModel(options: { readonly force?: boolean } = {}): Promise<void> {
    const client = this.#requireClient();
    const selection = this.#context.modelSelection;
    const provider = this.#row.provider;
    const modelId = piModelSelectionId(selection);
    const requestedThinking = piThinkingOption(selection);
    const modelChanged = options.force === true || modelId !== this.#appliedModelId;
    const thinkingChanged =
      options.force === true
        ? requestedThinking !== undefined
        : requestedThinking !== this.#appliedThinkingLevel;
    if (!modelChanged && !thinkingChanged) return;

    if (modelChanged) {
      const setModel = await client.command("set_model", { modelId, provider });
      if (setModel.success !== true) {
        throw new OpensteerError({
          code: "harness_error",
          message: `Pi could not select ${provider}/${modelId}: ${optionalString(setModel.error) ?? "no reason"}`,
        });
      }
    }
    if (thinkingChanged || (modelChanged && requestedThinking !== undefined)) {
      await client.requireOk("set_thinking_level", { level: requestedThinking ?? "off" });
    }
    const state = requireObject((await client.requireOk("get_state")).data, "Pi get_state result");
    const model = requireObject(state.model, "Pi get_state model");
    if (model.provider !== provider || model.id !== modelId) {
      throw protocolError(
        `Pi selected ${String(model.provider)}/${String(model.id)} instead of ${provider}/${modelId}`,
      );
    }
    const actualThinking = optionalString(state.thinkingLevel);
    if (requestedThinking && actualThinking && actualThinking !== requestedThinking) {
      // Pi clamps thinking levels to what the model supports; adopt Pi's actual
      // level rather than killing the session.
      this.#protocolLogger.logMeta("thinking_level_clamped", {
        actual: actualThinking,
        requested: requestedThinking,
      });
      this.#log?.("warn", "Pi clamped thinking level to model limit", {
        actual: actualThinking,
        harness: "pi",
        requested: requestedThinking,
      });
    }
    this.#appliedModelId = modelId;
    this.#appliedThinkingLevel =
      requestedThinking === undefined && actualThinking === "off"
        ? undefined
        : (actualThinking ?? requestedThinking);
    this.#adoptLiveSessionFile(state);
  }

  #adoptLiveSessionFile(state: unknown): void {
    if (!isRecord(state)) return;
    const raw = optionalString(state.sessionFile);
    if (!raw) return;
    const resolved = resolve(this.#context.workspacePath, raw);
    if (
      this.#providerSessionReference !== undefined &&
      resolved !== this.#providerSessionReference
    ) {
      this.#protocolLogger.logMeta("session_file_adopted", {
        next: resolved,
        previous: this.#providerSessionReference,
      });
      this.#providerSessionReference = resolved;
    }
  }

  #updateAsyncAgents(active: ActiveTurn) {
    for (const run of this.#asyncRuns) {
      if (
        typeof run.id !== "string" ||
        !active.asyncAgents.has(run.id) ||
        typeof run.state !== "string" ||
        !["complete", "partial", "failed", "rejected", "stopped"].includes(run.state)
      )
        continue;
      if (
        Array.isArray(run.children) &&
        run.children.some(
          (child) =>
            isRecord(child) &&
            child.kind === "step" &&
            (child.state === "running" || child.state === "queued"),
        )
      )
        continue;
      active.asyncAgents.delete(run.id);
      active.nodes.complete(
        run.id,
        run.state === "stopped"
          ? "interrupted"
          : run.state === "failed" || run.state === "rejected"
            ? "failed"
            : "completed",
      );
    }
    if (!active.asyncAgents.size && active.waitingForAgents && !active.wakeTimer) {
      // pi-subagents batches its own follow-up. Give it time to start before prompting.
      active.wakeTimer = setTimeout(() => {
        if (
          active.terminal ||
          active.interruptRequested ||
          !active.waitingForAgents ||
          active.asyncAgents.size
        )
          return;
        void this.#requireClient()
          .requireOk("prompt", { message: "The background agents finished. Report their results." })
          .catch((error) =>
            this.#publishFailure(
              active,
              toHarnessError(error, "Pi could not resume after the background agents finished"),
            ),
          );
      }, 5000);
      active.wakeTimer.unref();
    }
  }

  #handleEvent(event: PiMessage): void {
    if (this.#closed) {
      if (event.type === "agent_settled") this.#settled?.resolve();
      return;
    }
    const current = this.#activeTurn;
    if (
      event.type === "extension_ui_request" &&
      event.method === "setWidget" &&
      event.widgetKey === "subagent-async" &&
      Array.isArray(event.widgetLines)
    ) {
      const prefix = "PI_SUBAGENT_ASYNC_JSON:";
      for (const line of event.widgetLines) {
        if (typeof line !== "string" || !line.startsWith(prefix)) continue;
        const snapshot = safeJson(line.slice(prefix.length));
        if (!isRecord(snapshot) || !Array.isArray(snapshot.runs)) continue;
        this.#asyncRuns = snapshot.runs.filter(isRecord);
        if (current && !current.terminal) this.#updateAsyncAgents(current);
      }
      return;
    }
    if (!current || current.terminal) {
      if (
        event.type === "agent_start" &&
        this.#allowWake &&
        !this.#wake &&
        this.#context.onBackgroundWork
      ) {
        const id = randomUUID();
        this.#wake = { id, events: [] };
        this.#context.onBackgroundWork({
          type: "running",
          id,
          kind: "scheduled",
          label: "Pi started a follow-up",
        });
        this.#context.onBackgroundWork({
          type: "ended",
          id,
          outcome: "completed",
          wakeId: id,
          wake: "Pi started a follow-up turn.",
        });
      }
      if (this.#wake) {
        this.#wake.events.push(event);
        return;
      }
    }
    switch (event.type) {
      case "extension_ui_request":
        this.#handleExtensionUiRequest(event);
        return;
      case "extension_error":
        this.#handleExtensionError(event);
        return;
      case "compaction_start":
      case "auto_compaction_start":
        this.#handleCompactionStart(event);
        return;
      case "compaction_end":
      case "auto_compaction_end":
        this.#handleCompactionEnd(event);
        return;
      default:
        break;
    }
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    // Turn events can beat the prompt command response under load. Extension
    // handshake notifications and startup errors are session events, so they
    // are deliberately excluded from this delivery receipt.
    if (
      [
        "agent_start",
        "message_update",
        "message_end",
        "tool_execution_start",
        "tool_execution_end",
        "auto_retry_start",
        "auto_retry_end",
        "agent_settled",
      ].includes(event.type)
    ) {
      this.#ensureRunStarted(active);
    }
    switch (event.type) {
      case "agent_start":
        if (active.waitingForAgents) {
          active.waitingForAgents = false;
          clearTimeout(active.wakeTimer);
          delete active.wakeTimer;
          this.#publish({ type: "run.phase", data: { phase: "turn" } });
        }
        active.agentStartCount += 1;
        active.sawAgentActivity = true;
        active.settleWhenIdle = false;
        active.settleProbeGeneration += 1;
        if (active.awaitingSteeredTurn) {
          active.awaitingSteeredTurn = false;
          active.answered = false;
          this.#settled = new Deferred<void>();
          this.#publish({ data: { phase: "turn" }, type: "run.phase" });
        }
        break;
      case "agent_end":
        if (event.willRetry === true) {
          delete active.pendingError;
        }
        break;
      case "auto_retry_start":
        delete active.pendingError;
        active.retry.noteRetry({
          attempt: typeof event.attempt === "number" ? event.attempt : null,
          maxAttempts: typeof event.maxAttempts === "number" ? event.maxAttempts : null,
          retryDelayMs: typeof event.delayMs === "number" ? event.delayMs : null,
          message: this.#config.includedAi
            ? "Pi is retrying the request"
            : (optionalString(event.errorMessage) ?? "Pi is retrying the request"),
        });
        break;
      case "auto_retry_end":
        if (event.success === true) {
          delete active.pendingError;
          active.retry.recover();
        } else {
          const errorMessage =
            optionalString(event.finalError) ??
            active.retry.current?.message ??
            active.pendingError?.message;
          delete active.pendingError;
          this.#publishFailure(active, piTurnError(errorMessage, this.#config.includedAi));
        }
        break;
      case "message_start":
        this.#startSteeredMessage(active, event);
        break;
      case "message_update":
        active.sawAgentActivity = true;
        this.#publishMessageUpdate(active, event);
        break;
      case "message_end":
        this.#publishMessageEnd(active, event);
        break;
      case "tool_execution_start":
        active.sawAgentActivity = true;
        delete active.pendingError;
        active.retry.recover();
        this.#publishToolStarted(event);
        break;
      case "tool_execution_update": {
        const id = optionalString(event.toolCallId);
        const partial = event.partialResult;
        if (
          !id ||
          (event.toolName !== "bash" && event.toolName !== "powershell") ||
          !isRecord(partial) ||
          !Array.isArray(partial.content)
        )
          break;
        const tail = Buffer.from(
          partial.content
            .filter(isRecord)
            .map((part) => (typeof part.text === "string" ? part.text : ""))
            .join(""),
        );
        const truncation = isRecord(partial.details) ? partial.details.truncation : undefined;
        const total = isRecord(truncation)
          ? (optionalNumber(truncation.totalBytes) ?? tail.length)
          : tail.length;
        const previous = active.commandBytes.get(id) ?? 0;
        if (total <= previous) break;
        active.commandBytes.set(id, total);
        let start = Math.max(0, tail.length - (total - previous));
        while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
        const text = tail.subarray(start).toString();
        if (text) this.#publish({ type: "tool.delta", data: { callId: id, text } });
        break;
      }
      case "tool_execution_end":
        this.#publishToolCompleted(event);
        break;
      case "agent_settled":
        // `agent_end` repeats for every queued continuation and every retry;
        // only `agent_settled` means this prompt's work is over (pi-facts §2).
        this.#settled?.resolve();
        if (active.interruptRequested) {
          if (!active.interruptPromise) {
            this.#publishTerminal(active, "interrupted");
          }
          break;
        }
        active.settleWhenIdle = true;
        active.settleProbeGeneration += 1;
        if (
          active.compacting ||
          active.replayingBufferedSteers ||
          active.bufferedSteers.length > 0 ||
          active.inFlightSteers > 0
        ) {
          if (
            !active.compacting &&
            (active.bufferedSteers.length > 0 || active.inFlightSteers > 0) &&
            !active.awaitingSteeredTurn
          ) {
            active.awaitingSteeredTurn = true;
            this.#publish({ data: { phase: "background" }, type: "run.phase" });
          }
          break;
        }
        if (active.unreadSteers.length > 0 && !active.awaitingSteeredTurn) {
          active.awaitingSteeredTurn = true;
          this.#publish({ data: { phase: "background" }, type: "run.phase" });
        }
        this.#scheduleSettleProbe(active, true);
        break;
      case "response":
        if (optionalString(event.command) === "parse" && event.success === false) {
          this.#publishFailure(
            active,
            piTurnError(
              optionalString(event.error) ?? "Pi failed to parse command",
              this.#config.includedAi,
            ),
          );
        }
        break;
      default:
        break;
    }
  }

  #handleCompactionStart(event: PiMessage): void {
    this.#isCompacting = true;
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    this.#ensureRunStarted(active);
    active.compacting = true;
    active.compactionCancelled = false;
    active.settleProbeGeneration += 1;
    const reason = piCompactionReason(optionalString(event.reason));
    active.compactionReason = reason;
    this.#publish({
      data: { reason, status: "running" },
      type: "run.compaction",
    });
  }

  #handleCompactionEnd(event: PiMessage): void {
    this.#isCompacting = false;
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    const reason = optionalString(event.reason)
      ? piCompactionReason(optionalString(event.reason))
      : active.compactionReason;
    active.compacting = false;
    active.compactionCancelled = event.aborted === true;
    const hasResult = event.result !== undefined && event.result !== null;
    if (event.aborted === true) {
      this.#publish({ data: { reason, status: "stopped" }, type: "run.compaction" });
    } else if (!hasResult) {
      this.#publish({ data: { reason, status: "failed" }, type: "run.compaction" });
    } else {
      // Clear any pending overflow/turn error when Pi indicates retry or
      // completed overflow compaction recovery.
      if (event.willRetry === true || optionalString(event.reason) === "overflow") {
        delete active.pendingError;
        active.retry.recover();
      }
      this.#publish({ data: { reason, status: "created" }, type: "run.compaction" });
    }
    if (active.bufferedSteers.length > 0 && !active.interruptRequested && !this.#closed) {
      void this.#replayBufferedSteers(active);
      return;
    }
    if (
      (active.settleWhenIdle || (active.promptMayBeCommandOnly && !active.sawAgentActivity)) &&
      !active.interruptRequested &&
      active.inFlightSteers === 0
    ) {
      this.#scheduleSettleProbe(active, active.settleWhenIdle);
    }
  }

  #scheduleSettleProbe(active: ActiveTurn, settleAfterAgentActivity: boolean, attempt = 1): void {
    const client = this.#client;
    if (!client || client.failed || this.#closed || active.terminal) return;
    const generation = active.settleProbeGeneration;
    void client
      .command("get_state", {}, piSettleProbeTimeoutMs, { failOnTimeout: false })
      .then(
        (response) => ({
          data: response.success === true ? response.data : undefined,
          ok: response.success === true,
        }),
        () => ({ data: undefined, ok: false }),
      )
      .then(({ data, ok }) => {
        if (
          this.#activeTurn !== active ||
          active.terminal ||
          active.settleProbeGeneration !== generation ||
          active.compacting ||
          active.replayingBufferedSteers ||
          active.bufferedSteers.length > 0 ||
          active.inFlightSteers > 0 ||
          active.promptInFlight ||
          (!settleAfterAgentActivity && active.sawAgentActivity)
        ) {
          return;
        }
        if (!ok || !isRecord(data)) {
          if (!settleAfterAgentActivity) {
            this.#finishSettledTurn(active);
            return;
          }
          if (attempt < piSettleProbeMaxAttempts && !this.#closed && !client.failed) {
            const timer = setTimeout(() => {
              if (
                this.#activeTurn === active &&
                !active.terminal &&
                active.settleProbeGeneration === generation
              ) {
                this.#scheduleSettleProbe(active, settleAfterAgentActivity, attempt + 1);
              }
            }, piSettleProbeRetryDelayMs);
            timer.unref?.();
            return;
          }
          if (!this.#closed) {
            this.#handleConnectionFailure(
              protocolError("Pi did not respond to get_state while settling the turn"),
            );
          }
          return;
        }
        const isStreaming = data.isStreaming === true;
        const isCompacting = data.isCompacting === true;
        const pendingMessageCount = optionalNumber(data.pendingMessageCount) ?? 0;
        if (!isStreaming && !isCompacting && pendingMessageCount === 0) {
          active.settleWhenIdle = false;
          active.unreadSteers.length = 0;
          this.#adoptLiveSessionFile(data);
          this.#finishSettledTurn(active);
        }
      });
  }

  #finishSettledTurn(active: ActiveTurn): void {
    if (active.terminal) return;
    if (active.pendingError && !active.interruptRequested) {
      const failure = active.pendingError;
      delete active.pendingError;
      this.#publishFailure(active, failure);
      return;
    }
    if (!active.interruptRequested && active.asyncAgents.size) {
      active.waitingForAgents = true;
      this.#publish({ type: "run.phase", data: { phase: "background", holdsCompletion: true } });
      return;
    }
    this.#publishTerminal(active, active.interruptRequested ? "interrupted" : "completed");
  }

  /** Pi starts on a steered message: between tool rounds, or as the turn it opens. */
  #startSteeredMessage(active: ActiveTurn, event: PiMessage): void {
    const message = isRecord(event.message) ? event.message : undefined;
    if (message?.role !== "user") return;
    if (!active.sawInitialUserMessage) {
      active.sawInitialUserMessage = true;
      return;
    }
    // Pop FIFO rather than matching raw text strings (extension input hooks may
    // transform the text before Pi emits `message_start`).
    const hadQueuedSteer = active.unreadSteers.length > 0;
    if (hadQueuedSteer) active.unreadSteers.shift();
    if (active.awaitingSteeredTurn) {
      active.awaitingSteeredTurn = false;
      active.answered = false;
      this.#settled = new Deferred<void>();
      this.#publish({ data: { phase: "turn" }, type: "run.phase" });
      return;
    }
    if (active.answered) {
      active.answered = false;
      this.#publish({ data: { phase: "background" }, type: "run.phase" });
      this.#publish({ data: { phase: "turn" }, type: "run.phase" });
    }
  }

  #handleExtensionUiRequest(event: PiMessage): void {
    const id = requireString(event.id, "Pi extension_ui_request id");
    const method = optionalString(event.method);
    if (method === "notify") {
      const message = optionalString(event.message) ?? "";
      if (message.startsWith(piHandshakePrefix)) {
        this.#handleHandshake(message);
        return;
      }
      const trimmed = message.trim();
      if (trimmed.length > 0) {
        const notifyType = optionalString(event.notifyType) ?? "info";
        const redacted = redactNetworkCredentials(
          trimmed,
          engineDiagnosticSecrets(this.#context.environment),
        ).slice(0, 2_000);
        this.#protocolLogger.logMeta("extension_notify", {
          message: redacted,
          notifyType,
        });
        this.#log?.(
          notifyType === "error" || notifyType === "warning" ? "warn" : "info",
          redacted,
          { harness: "pi", notifyType },
        );
      }
      return;
    }
    if (method !== "input" && method !== "select" && method !== "confirm" && method !== "editor") {
      return;
    }
    let request: PiExtensionRequest | undefined;
    try {
      if (method === "input") {
        request = parseExtensionRequest(requireString(event.title, "Pi extension request"));
      }
    } catch {
      request = undefined;
    }
    const active = this.#activeTurn;
    if (!active || active.terminal || active.interruptRequested) {
      void this.#cancelExtensionRequest(id);
      return;
    }
    this.#ensureRunStarted(active);
    if (!request) {
      const title = optionalString(event.title) || "Pi extension";
      const choices =
        method === "confirm"
          ? [
              { value: "yes", label: "Yes" },
              { value: "no", label: "No" },
            ]
          : method === "select" && Array.isArray(event.options)
            ? event.options.map((value) => ({ label: value, value }))
            : undefined;
      const parsed = RequestFormFieldSchema.safeParse({
        id: "answer",
        prompt: [title, optionalString(event.message)].filter(Boolean).join("\n").slice(0, 20000),
        choices,
        custom: choices === undefined,
      });
      if (!parsed.success || method === "editor" || (method === "select" && !choices?.length)) {
        void this.#cancelExtensionRequest(id);
        return;
      }
      const field = parsed.data;
      const requestId = createId("request");
      this.#pendingRequests.set(requestId, {
        extensionRequestId: id,
        kind: "dialog",
        method,
        field,
      });
      this.#publish({
        type: "request.opened",
        data: {
          request: this.#pendingRequest(
            requestId,
            { kind: "dialog", field, toolCallId: id },
            active,
          ),
        },
      });
      return;
    }
    if (request.kind === "tool") {
      void this.#runOpensteerTool(id, request, active);
      return;
    }
    const requestId = createId("request");
    this.#pendingRequests.set(requestId, { extensionRequestId: id, kind: request.kind });
    try {
      this.#publish({
        data: { request: this.#pendingRequest(requestId, request, active) },
        type: "request.opened",
      });
    } catch (error) {
      this.#pendingRequests.delete(requestId);
      void this.#cancelExtensionRequest(id);
      throw error;
    }
  }

  /**
   * Fallback RPC Opensteer tool call (used only when a test injects `connectMcpServer`;
   * production runs execute tools directly over local HTTP from the extension).
   */
  async #runOpensteerTool(
    id: string,
    request: Extract<PiExtensionRequest, { kind: "tool" }>,
    active: ActiveTurn,
  ): Promise<void> {
    let answer: PiToolAnswer;
    try {
      const server = this.#toolServers.get(request.name);
      const connection = server ? this.#connections.get(server) : undefined;
      if (!server || server !== request.server || !connection) {
        throw new OpensteerError({
          code: "not_found",
          message: `Opensteer does not serve a tool named ${request.name}`,
        });
      }
      answer = await connection.callTool(
        request.name,
        request.arguments,
        active.toolLifetime.signal,
      );
    } catch (error) {
      const failure = toHarnessError(error, `The ${request.name} tool failed`);
      answer = { content: [{ text: failure.message, type: "text" }], isError: true };
    }
    await this.#answerExtension(id, answer);
  }

  async #answerExtension(id: string, answer: unknown): Promise<void> {
    await this.#client
      ?.send({ id, type: "extension_ui_response", value: JSON.stringify(answer) })
      .catch((error: unknown) => {
        this.#handleConnectionFailure(toHarnessError(error, "Failed to answer the Pi extension"));
      });
  }

  #handleHandshake(message: string): void {
    if (!message.startsWith(piHandshakePrefix)) return;
    let payload: {
      readonly hasUi?: unknown;
      readonly mcpError?: unknown;
      readonly nonce?: unknown;
    };
    try {
      payload = JSON.parse(message.slice(piHandshakePrefix.length)) as typeof payload;
    } catch (error) {
      this.#failHandshake(
        toHarnessError(error, "The Opensteer extension sent an unreadable handshake"),
      );
      return;
    }
    if (payload.nonce !== this.#handshakeNonce) {
      this.#failHandshake(protocolError("Pi loaded an Opensteer extension from another session"));
      return;
    }
    if (payload.hasUi !== true) {
      this.#failHandshake(protocolError("Pi cannot forward Opensteer approvals in this mode"));
      return;
    }
    if (typeof payload.mcpError === "string" && payload.mcpError.length > 0) {
      this.#failHandshake(
        new OpensteerError({
          code: "harness_error",
          message: `Opensteer MCP failed to initialize in Pi: ${payload.mcpError}`,
        }),
      );
      return;
    }
    this.#handshakeSeen = true;
    this.#handshake.resolve();
  }

  #handleExtensionError(event: PiMessage): void {
    const path = optionalString(event.extensionPath);
    const errorMessage = optionalString(event.error) ?? "unknown error";
    const extEvent = optionalString(event.event);
    if (path !== undefined && resolve(path) !== this.#extensionPath) {
      // Surface user extension errors to logs & protocol trace rather than silently swallowing them.
      const displayName = piExtensionDisplayName(path);
      const redactedError = redactNetworkCredentials(
        errorMessage,
        engineDiagnosticSecrets(this.#context.environment),
      ).slice(0, 2_000);
      const summary = `${displayName} failed${extEvent ? ` during ${extEvent}` : ""}: ${redactedError}`;
      this.#protocolLogger.logMeta("user_extension_error", {
        error: redactedError,
        event: extEvent ?? null,
        extension: displayName,
      });
      this.#log?.("warn", summary, {
        event: extEvent ?? null,
        extension: displayName,
        harness: "pi",
      });
      return;
    }
    // Pi reports an extension that threw and then carries on with no gate and
    // none of Opensteer's tools, so our own extension failing is never survivable.
    const failure = protocolError(`The Opensteer extension failed in Pi: ${errorMessage}`);
    if (!this.#handshakeSeen) {
      this.#failHandshake(failure);
      return;
    }
    this.#handleConnectionFailure(failure);
  }

  #failHandshake(error: OpensteerError): void {
    this.#handshakeFailure ??= error;
    this.#handshake.resolve();
    if (this.#handshakeSeen) this.#handleConnectionFailure(error);
  }

  #pendingRequest(
    requestId: RequestId,
    request:
      | Extract<PiExtensionRequest, { kind: "command" | "file-change" }>
      | { kind: "dialog"; field: RequestFormField; toolCallId: string },
    active: ActiveTurn,
  ): PendingRequest {
    return {
      callId: request.toolCallId,
      cancellationReason: null,
      createdAt: new Date().toISOString(),
      id: requestId,
      kind: request.kind === "dialog" ? "harness.input" : "harness.approval",
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: active.runId,
      originatingThreadId: this.#context.threadId,
      payload: { kind: request.kind === "dialog" ? "harness.input" : "harness.approval" },
      presentation:
        request.kind === "dialog"
          ? { kind: "form", fields: [request.field], title: "Pi extension" }
          : piApprovalPresentation(request),
      requestedBy: active.requestedBy,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    };
  }

  #publishMessageUpdate(active: ActiveTurn, event: PiMessage): void {
    const delta = requireObject(event.assistantMessageEvent, "Pi message_update event");
    const type = optionalString(delta.type);
    const contentIndex = optionalNumber(delta.contentIndex) ?? 0;
    if (type === "text_delta") {
      const text = optionalString(delta.delta) ?? "";
      if (text.length > 0) {
        delete active.pendingError;
        active.retry.recover();
      }
      this.#publish({ data: { text }, type: "assistant.delta" });
      return;
    }
    const blockId = piThinkingBlockId(active, contentIndex);
    if (type === "thinking_start") {
      if (!active.thinking.has(contentIndex)) active.thinking.set(contentIndex, "");
      return;
    }
    if (type === "thinking_delta") {
      const text = optionalString(delta.delta) ?? "";
      if (text.length > 0) {
        delete active.pendingError;
        active.retry.recover();
      }
      active.thinking.set(contentIndex, (active.thinking.get(contentIndex) ?? "") + text);
      this.#publish({ data: { blockId, text }, type: "reasoning.delta" });
      return;
    }
    if (type === "thinking_end") {
      // Pi may supply the final thinking text in `delta.content`, `delta.thinking`,
      // or omit it after streaming `thinking_delta` chunks.
      const content =
        optionalString(delta.content) ||
        optionalString(delta.thinking) ||
        (active.thinking.get(contentIndex) ?? "");
      active.thinking.delete(contentIndex);
      if (!content) return;
      delete active.pendingError;
      active.retry.recover();
      this.#publish({
        data: { blockId, text: content.slice(0, 250_000) },
        type: "reasoning.completed",
      });
    }
  }

  #publishMessageEnd(active: ActiveTurn, event: PiMessage): void {
    const message = requireObject(event.message, "Pi message_end message");
    if (message.role !== "assistant") return;
    // A thought the message ended without ending, as a failed attempt does
    // before Pi retries, completes here on what it streamed, ahead of the
    // retry's own thoughts and reply.
    for (const [contentIndex, text] of active.thinking) {
      if (!text) continue;
      this.#publish({
        data: { blockId: piThinkingBlockId(active, contentIndex), text: text.slice(0, 250_000) },
        type: "reasoning.completed",
      });
    }
    active.assistantMessages += 1;
    active.thinking.clear();
    accumulateUsage(active.usage, message.usage);
    const used = isRecord(message.usage) ? message.usage.totalTokens : undefined;
    if (typeof used === "number" && Number.isSafeInteger(used) && used > 0)
      this.#publish(contextMeasurement(used));
    if (message.stopReason === "error") {
      // Pi emits the failed assistant `message_end` before `auto_retry_start`
      // or overflow compaction, so hold this error until Pi either recovers or
      // settles with `agent_settled` (pi-facts §10).
      active.pendingError = piTurnError(
        optionalString(message.errorMessage),
        this.#config.includedAi,
      );
      return;
    }
    delete active.pendingError;
    active.retry.recover();
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .flatMap((part) => {
        const entry = requireObject(part, "Pi assistant content part");
        return entry.type === "text" ? [optionalString(entry.text) ?? ""] : [];
      })
      .join("");
    if (!text) return;
    this.#publish({
      data: { content: [{ text, type: "text" }], messageId: createId("message") },
      type: "assistant.message",
    });
    active.answered = message.stopReason === "stop";
  }

  #publishToolStarted(event: PiMessage): void {
    const callId = optionalString(event.toolCallId);
    const toolName = optionalString(event.toolName);
    if (!callId || !toolName) return;
    this.#publish({
      data: { arguments: event.args, callId, tool: this.#toolIdentity(toolName) },
      type: "tool.started",
    });
  }

  #publishToolCompleted(event: PiMessage): void {
    const callId = optionalString(event.toolCallId);
    if (!callId) return;
    const result =
      typeof event.result === "object" && event.result !== null
        ? (event.result as JsonObject)
        : undefined;
    const content = Array.isArray(result?.content) ? result.content : [];
    const details = isRecord(result?.details) ? result.details : undefined;
    const structured = isRecord(result?.structuredContent) ? result.structuredContent : undefined;
    const code =
      event.toolName === "bash" || event.toolName === "powershell"
        ? (optionalNumber(structured?.exit_code) ?? optionalNumber(details?.exitCode))
        : undefined;
    const active = this.#activeTurn;
    if (
      active &&
      event.toolName === "subagent" &&
      typeof details?.asyncId === "string" &&
      !event.isError
    ) {
      active.asyncAgents.add(details.asyncId);
      active.nodes.ensure(details.asyncId, {
        nativeRef: details.asyncId,
        originCallId: callId,
        awaited: true,
      });
      this.#updateAsyncAgents(active);
    }
    this.#publish({
      data: {
        callId,
        isError: event.isError === true || Boolean(code),
        output: {
          ...toolOutputWithImages(content, this.#context.imageStore),
          ...(typeof code === "number" && Number.isSafeInteger(code) ? { exitCode: code } : {}),
        },
      },
      type: "tool.completed",
    });
  }

  /**
   * Opensteer's tools are registered under their own names, so the flat tool
   * name is all Pi reports; which server a name belongs to is recorded from the
   * Host's tool plan at startup/rebind.
   */
  #toolIdentity(toolName: string): ToolIdentity {
    const server = this.#toolServers.get(toolName);
    return server ? opensteerToolIdentity(server, toolName) : { name: toolName, namespace: "pi" };
  }

  async #interruptActive(active: ActiveTurn): Promise<void> {
    if (active.terminal) return;
    active.interruptPromise ??= this.#performInterrupt(active);
    await active.interruptPromise;
  }

  /**
   * Pi's `abort` cancels the in-flight call and then drains the queue, so an
   * abort on its own lets a queued follow-up start a whole new agent run
   * (measured; pi-facts §2). `clear_queue` first is what makes an interrupt an
   * interrupt, and `agent_settled` is the only event that means the work is
   * over. During compaction or idle settle, Pi's `abort` can hang until
   * compaction completes, so we fast-terminate cleanly instead of hanging 60s.
   */
  async #performInterrupt(active: ActiveTurn): Promise<void> {
    active.toolLifetime.abort(new Error("Pi turn interrupted"));
    active.bufferedSteers.length = 0;
    active.settleProbeGeneration += 1;
    const client = this.#client;
    if (!client || client.failed) {
      await this.#cancelPendingRequests("run-ended");
      this.#publishTerminal(active, "interrupted");
      return;
    }
    if (
      this.#isCompacting ||
      active.compacting ||
      active.manualCompactInFlight ||
      active.settleWhenIdle
    ) {
      await this.#cancelPendingRequests("run-ended");
      if (active.compacting) {
        active.compacting = false;
        this.#isCompacting = false;
        this.#publish({
          data: { reason: active.compactionReason, status: "stopped" },
          type: "run.compaction",
        });
      }
      const state = await client
        .command("get_state", {}, piFastInterruptStateTimeoutMs, { failOnTimeout: false })
        .then((response) => (response.success === true ? response.data : undefined))
        .catch(() => undefined);
      this.#adoptLiveSessionFile(state);
      this.#reusable = false;
      this.#terminatingForInterrupt = true;
      this.#publishTerminal(active, "interrupted");
      await client.close(0).catch(() => undefined);
      return;
    }
    try {
      await client.command("clear_queue");
      // A pending approval is holding the turn open: the extension is awaiting
      // this answer, so nothing settles until it is released. Cancelling first
      // makes the extension block the tool, which is the only safe answer and
      // the only way `agent_settled` can arrive.
      await this.#cancelPendingRequests("run-ended");

      await client.command("abort", {}, piInterruptTimeoutMs);
      const settled = this.#settled?.promise;
      if (settled) {
        await withTimeout(settled, piInterruptTimeoutMs, {
          timeoutError: () =>
            new OpensteerError({
              code: "timeout",
              message: "Pi did not settle after the turn was interrupted",
              retryable: true,
            }),
        });
      }
      const state = await client
        .command("get_state", {}, piSettleProbeTimeoutMs, { failOnTimeout: false })
        .then((response) => (response.success === true ? response.data : undefined))
        .catch(() => undefined);
      this.#adoptLiveSessionFile(state);
      this.#publishTerminal(active, "interrupted");
    } catch (error) {
      const failure = toHarnessError(error, "Failed to interrupt the Pi turn");
      await this.#cancelPendingRequests("run-ended");
      this.#publishFailure(active, failure);
      this.#publisher.latchUnusable(failure);
      await this.#client?.close(0);
      this.#closeEventStream(failure);
    }
  }

  async #stop(notifyOwner: boolean): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    const active = this.#activeTurn;
    if (active && !active.terminal) {
      active.interruptRequested = true;
      active.retry.dispose();
      await this.#interruptActive(active).catch(() => undefined);
    }
    await this.#cancelPendingRequests("run-ended").catch(() => undefined);
    this.#processLifetime.abort(new Error("Pi session stopped"));
    try {
      await this.#client?.close();
    } finally {
      // `close()` is bounded inside the connection: a transport that has
      // stopped answering must not hold the session's shutdown open.
      await Promise.allSettled(
        [...this.#connections.values()].map((connection) => connection.close()),
      );
      this.#connections.clear();
      // The person's instructions do not outlive the session on this computer's disk.
      await rm(piInstructionsPath(this.#context), { force: true }).catch(() => undefined);
      await this.#protocolLogger.close().catch(() => undefined);
      this.#closeEventStream();
      if (notifyOwner && this.#providerSessionReference) this.#onClose(this);
    }
  }

  /**
   * Cancels every pending Request.
   *
   * The cancellations are published synchronously and before anything else
   * reaches the stream, because a Request the Host still shows as pending after
   * its Run ended can never be answered by anyone. Releasing the provider is a
   * separate errand: awaiting one answer between two cancellations would let a
   * terminal event interleave, which is exactly the ordering this protects.
   */
  #cancelPendingRequests(reason: "run-ended" | "source-closed"): Promise<void> {
    const pending = [...this.#pendingRequests.entries()];
    this.#pendingRequests.clear();
    for (const [requestId] of pending) {
      try {
        this.#publish({ data: { reason, requestId }, type: "request.cancelled" });
      } catch {
        // The stream latched its failure and closed; the remaining
        // cancellations cannot reach anyone either, but the provider still has
        // to be released below or Pi waits on an answer that will never come.
      }
    }
    return Promise.allSettled(
      pending.map(([, request]) => this.#cancelExtensionRequest(request.extensionRequestId)),
    ).then(() => undefined);
  }

  /** A cancelled dialog makes the extension block the tool, which is the only safe answer. */
  async #cancelExtensionRequest(id: string): Promise<void> {
    await this.#client
      ?.send({ cancelled: true, id, type: "extension_ui_response" })
      .catch(() => undefined);
  }

  #ensureRunStarted(active: ActiveTurn): void {
    if (active.started) return;
    active.started = true;
    this.#publish(runStartedEvent());
  }

  #publishTerminal(active: ActiveTurn, status: "completed" | "interrupted"): void {
    active.retry.dispose();
    if (!this.#publisher.claimTerminal(active)) return;
    this.#allowWake = status === "completed" && !this.#closed;
    active.nodes.endAll(status);
    active.toolLifetime.abort(new Error(`Pi turn ${status}`));
    // Every terminal path goes through here, so this is the one place that can
    // promise no Request outlives its Run.
    void this.#cancelPendingRequests("run-ended");
    try {
      if (status === "completed") this.#ensureRunStarted(active);
      this.#publishUsage(active);
      this.#publish(runEndedEvent(status));
    } finally {
      active.completion.resolve();
    }
  }

  #publishFailure(active: ActiveTurn, error: OpensteerError): void {
    active.retry.dispose();
    if (!this.#publisher.claimTerminal(active)) return;
    active.nodes.endAll("failed");
    active.toolLifetime.abort(error);
    // Including a failure the Run never asked for: a process that died while a
    // person was looking at an approval leaves that Request unanswerable.
    void this.#cancelPendingRequests("run-ended");
    try {
      this.#publishUsage(active);
      const secrets = [
        ...engineDiagnosticSecrets(this.#context.environment),
        this.#context.agentTools.token,
      ].filter(Boolean);
      const message = this.#config.includedAi
        ? includedError(error.message)
        : redactNetworkCredentials(error.message, secrets);
      const providerCode = message.includes(CHATGPT_WORKSPACE_USAGE_LIMIT_CODE)
        ? CHATGPT_WORKSPACE_USAGE_LIMIT_CODE
        : message.includes(CHATGPT_USAGE_LIMIT_CODE)
          ? CHATGPT_USAGE_LIMIT_CODE
          : undefined;
      this.#publish(
        runFailedEvent({
          code: piFailureCode(error),
          message,
          ...(providerCode ? { providerCode } : {}),
          retryable: error.retryable,
        }),
      );
    } finally {
      active.completion.resolve();
    }
  }

  /**
   * This Run's own consumption, summed from the `usage` Pi states on each
   * assistant `message_end` between the prompt and `agent_settled`. `input` is
   * exclusive of cache reads there, so it maps straight onto `inputTokens`
   * without adding `cacheRead` (pi-facts §9). `cost.total` is Pi's own
   * arithmetic over its catalog prices; a source whose catalog carries no
   * prices reports zero, which is not a price, so a zero cost is left out.
   */
  #publishUsage(active: ActiveTurn): void {
    if (active.usageReported || !active.usage.stated) return;
    active.usageReported = true;
    const usage = active.usage;
    this.#publish({
      data: {
        ...(usage.cachedInputTokens > 0 ? { cachedInputTokens: usage.cachedInputTokens } : {}),
        ...(usage.cacheWriteTokens > 0 ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(usage.costUsd > 0 ? { costUsd: usage.costUsd } : {}),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        ...(usage.reasoningTokens > 0 ? { reasoningTokens: usage.reasoningTokens } : {}),
      },
      type: "run.usage",
    });
  }

  #handleConnectionFailure(error: OpensteerError): void {
    if (this.#publisher.unusable || this.#closed || this.#terminatingForInterrupt) return;
    this.#publisher.latchUnusable(error);
    this.#handshakeFailure ??= error;
    this.#handshake.resolve();
    const active = this.#activeTurn;
    if (active) {
      try {
        this.#publishFailure(active, error);
      } catch {
        // The active turn is terminal even when its terminal event could not fit.
      }
    }
    this.#closeEventStream(error);
  }

  #publish(event: HarnessEvent): void {
    if (this.#publisher.streamClosed) return;
    try {
      this.#publisher.publish(event);
    } catch (error) {
      const failure = toHarnessError(error, "Pi event buffer failed");
      this.#publisher.latchUnusable(failure);
      const active = this.#activeTurn;
      if (active && this.#publisher.claimTerminal(active)) {
        active.toolLifetime.abort(failure);
        active.completion.resolve();
      }
      void this.#client?.close(0);
      throw failure;
    }
  }

  #closeEventStream(error?: unknown): void {
    this.#publisher.closeStream(error);
  }

  #requireClient(): PiRpcClient {
    const client = this.#client;
    if (!client) {
      throw new OpensteerError({ code: "harness_error", message: "Pi is not connected" });
    }
    if (client.exitedWithoutProtocolOutput) {
      // Pi prints a y/N fork prompt on stderr and exits 0 when it is pointed at
      // a session recorded elsewhere by id. A clean exit with no protocol output
      // is that, and it must never look like success (pi-facts risk 5).
      throw new OpensteerError({
        code: "harness_error",
        message: "Pi exited without speaking the RPC protocol; it could not open this session",
      });
    }
    return client;
  }

  #assertUsable(): void {
    if (this.#closed || !this.#reusable) {
      throw new OpensteerError({ code: "harness_error", message: "Pi session is closed" });
    }
    if (this.#publisher.unusable) throw this.#publisher.unusable;
  }
}

function piCompactionReason(reason: string | undefined): "automatic" | "manual" {
  return reason === "manual" ? "manual" : "automatic";
}

function piExtensionDisplayName(extensionPath: string | undefined): string {
  if (!extensionPath) return "Pi extension";
  const segments = extensionPath.replaceAll("\\", "/").split("/").filter(Boolean);
  const file = segments.at(-1)?.replace(/\.[^.]+$/u, "") ?? "";
  const label = file === "index" ? (segments.at(-2) ?? file) : file;
  return label.length > 0 ? label : "Pi extension";
}

const piApprovalOptionIds: ReadonlySet<string> = new Set(["allow-once", "reject"]);

function invalidPiRequestResponse(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Response does not match the pending Pi Request",
  });
}

function piApprovalPresentation(
  request: Extract<PiExtensionRequest, { kind: "command" | "file-change" }>,
): Extract<PendingRequest["presentation"], { kind: "choice" }> {
  return {
    detail: piApprovalDetail(request),
    kind: "choice",
    options: [
      { hint: "allow-once", id: "allow-once", label: "Allow once" },
      { hint: "reject-once", id: "reject", label: "Reject" },
    ],
    risk: "medium",
    title: request.kind === "command" ? "Run this command?" : "Change these files?",
  };
}

/** Exactly the arguments the model produced, rendered for a person to read. */
function piApprovalDetail(
  request: Extract<PiExtensionRequest, { kind: "command" | "file-change" }>,
): string {
  const input =
    typeof request.input === "object" && request.input !== null
      ? (request.input as JsonObject)
      : {};
  if (request.kind === "command") {
    if (piCommandTools.includes(request.toolName)) {
      return optionalString(input.command) ?? `${request.toolName} (no command)`;
    }
    return `${request.toolName}\n\n${boundedText(JSON.stringify(request.input) ?? "")}`;
  }
  const path = optionalString(input.path) ?? "an unnamed file";
  if (request.toolName === "write") {
    return `Write ${path}\n\n${boundedText(optionalString(input.content) ?? "")}`;
  }
  const edits = Array.isArray(input.edits) ? input.edits : [];
  const rendered = edits
    .map((value, index) => {
      const edit = requireObject(value, `Pi edit ${index}`);
      return `- ${boundedText(optionalString(edit.oldText) ?? "")}\n+ ${boundedText(optionalString(edit.newText) ?? "")}`;
    })
    .join("\n\n");
  return `Edit ${path}\n\n${rendered}`;
}

function boundedText(value: string): string {
  return value.length > 4_000 ? `${value.slice(0, 4_000)}…` : value;
}

export function parseExtensionRequest(title: string): PiExtensionRequest {
  const parsed: unknown = JSON.parse(title);
  const payload = requireObject(parsed, "Pi extension request");
  if (payload.v !== piExtensionProtocolVersion) {
    throw protocolError("Pi extension spoke another protocol version");
  }
  const kind = requireString(payload.kind, "Pi extension request kind");
  const toolCallId = requireString(payload.toolCallId, "Pi extension request toolCallId");
  if (kind === "tool") {
    return {
      arguments: payload.arguments,
      kind,
      name: requireString(payload.name, "Pi tool request name"),
      server: requireString(payload.server, "Pi tool request server"),
      toolCallId,
      v: piExtensionProtocolVersion,
    };
  }
  if (kind !== "command" && kind !== "file-change") {
    throw protocolError(`Pi extension sent an unknown request kind ${kind}`);
  }
  return {
    input: payload.input,
    kind,
    toolCallId,
    toolName: requireString(payload.toolName, "Pi approval toolName"),
    v: piExtensionProtocolVersion,
  };
}

function piDenialNote(kind: "command" | "file-change", note: string): string {
  const subject = kind === "command" ? "command" : "file change";
  return `The user denied this ${subject}.\n\nUser note:\n${note}`;
}

/**
 * Pi's own non-retryable provider-limit classifier, copied verbatim from
 * `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` in `pi-mono/packages/ai/src/utils/retry.ts`
 * (v1.11.0). It is internal to `@earendil-works/pi-ai` and not re-exported, and Pi
 * surfaces a failure only as free text on an assistant message with
 * `stopReason: "error"` (pi-facts §10), so the classifier has to live here. It is
 * pinned to the tested Pi version and must be re-read on every upgrade.
 */
export const piNonRetryableLimitPattern = new RegExp(
  [
    "GoUsageLimitError",
    "FreeUsageLimitError",
    "Monthly usage limit reached",
    "available balance",
    "insufficient_quota",
    "out of budget",
    "quota exceeded",
    "billing",
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
    '"code"\\s*:\\s*"?1308(?![0-9])',
    "reached (?:your monthly|today's) .*?(?:allowance|limit)",
    "Monthly Google AI Ultra allowance reached",
    "is not available on the Google AI Ultra plan",
  ].join("|"),
  "i",
);

/**
 * The same file's retryable set (`RETRYABLE_PROVIDER_ERROR_PATTERN`), reduced to
 * provider load, throttling, HTTP status and the transport failures a Run's
 * failure needs: whether Opensteer should offer to run this again. Pi has already
 * exhausted its own retries by the time an error reaches `stopReason: "error"`.
 * Each kept entry is Pi's own wording; since v1.10.0 a status code must not be
 * part of a longer word or number, such as a request id or a token count.
 */
export const piRetryablePattern = new RegExp(
  [
    "overloaded",
    "server_busy",
    "servers are currently busy",
    "model is at capacity",
    "rate.?limit",
    "too many requests",
    "(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
    "service.?(?:is.?)?(?:temporarily.?)?unavailable",
    "server.?error",
    "internal.?error",
    "fetch failed",
    "socket hang up",
    "timed? out",
    "timeout",
    "ResourceExhausted",
    "schema_enforcement_failed",
  ].join("|"),
  "i",
);

const piUsageLimitDetailKey = "piUsageLimit";

/** A thought's block id: the assistant message it belongs to, then its place in that message. */
function piThinkingBlockId(active: ActiveTurn, contentIndex: number): string {
  return `thinking-${active.assistantMessages}-${contentIndex}`;
}

function piTurnError(
  errorMessage: string | undefined,
  included: boolean | undefined,
): OpensteerError {
  const message = errorMessage?.trim() || "Pi reported a provider error";
  if (included && (message.includes("INCLUDED_AI_LIMIT") || message.includes("INCLUDED_AI_ENDED")))
    return new OpensteerError({
      code: "harness_error",
      details: { [piUsageLimitDetailKey]: true },
      retryable: false,
      message: message.includes("INCLUDED_AI_LIMIT") ? "INCLUDED_AI_LIMIT" : "INCLUDED_AI_ENDED",
    });
  const limitReached = piNonRetryableLimitPattern.test(message);
  return new OpensteerError({
    code: "harness_error",
    details: { [piUsageLimitDetailKey]: limitReached },
    message,
    retryable: !limitReached && piRetryablePattern.test(message),
  });
}

function piFailureCode(error: OpensteerError): string {
  if (error.details?.[piUsageLimitDetailKey] === true) return harnessUsageLimitFailureCode;
  return error.code === "harness_error" ? "pi_harness_error" : error.code;
}

function steerConflict(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "Pi session has no steerable active turn",
  });
}

function emptyUsage(): MutableUsage {
  return {
    cacheWriteTokens: 0,
    cachedInputTokens: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    stated: false,
  };
}

function accumulateUsage(usage: MutableUsage, value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const stated = value as JsonObject;
  const input = optionalNumber(stated.input);
  const output = optionalNumber(stated.output);
  if (input === undefined && output === undefined) return;
  usage.stated = true;
  usage.inputTokens += Math.max(0, Math.trunc(input ?? 0));
  usage.outputTokens += Math.max(0, Math.trunc(output ?? 0));
  usage.cachedInputTokens += Math.max(0, Math.trunc(optionalNumber(stated.cacheRead) ?? 0));
  usage.cacheWriteTokens += Math.max(0, Math.trunc(optionalNumber(stated.cacheWrite) ?? 0));
  usage.reasoningTokens += Math.max(0, Math.trunc(optionalNumber(stated.reasoning) ?? 0));
  const cost = stated.cost;
  if (typeof cost === "object" && cost !== null) {
    usage.costUsd += Math.max(0, optionalNumber((cost as JsonObject).total) ?? 0);
  }
}

/**
 * The flags every Pi process for a Run carries.
 *
 * Pi discovers everything it natively loads from the profile's agent folder
 * and the Workspace: settings, extensions (with its built-in MCP client),
 * skills, prompt templates, `SYSTEM.md`, `APPEND_SYSTEM.md`, context files
 * and, as the person's own trust decision says, project-local files. Opensteer
 * only adds its extension, named explicitly so Pi loads it first, which also
 * carries Opensteer's instructions. `--model` and `--thinking` are the
 * spawn-time selection, which `set_model` then verifies exactly.
 */
export function piProcessArguments(options: {
  readonly context: Pick<HarnessSessionContext, "modelSelection">;
  readonly extensionPath: string;
  readonly sessionPath?: string;
}): readonly string[] {
  const thinking = piThinkingOption(options.context.modelSelection);
  return [
    "--extension",
    options.extensionPath,
    "--model",
    piModelSelectionId(options.context.modelSelection),
    ...(thinking ? ["--thinking", thinking] : []),
    ...(options.sessionPath ? ["--session", options.sessionPath] : []),
  ];
}

/** Pi's `thinkingLevel`, from the "Thinking" option the catalog offered. */
function piThinkingOption(selection: ModelSelection): string | undefined {
  if (selection.providerId === includedAiProvider) return "off";
  const thinking = selection.options.thinking;
  return piThinkingLevelOrder.find((level) => level === thinking);
}

/** The exact id this account's provider answers to, never the canonical one. */
function piModelSelectionId(selection: ModelSelection): string {
  return selection.nativeModelId ?? selection.modelId;
}

/** The session's instructions file: written at its start, removed when it stops or closes. */
export function piInstructionsPath(context: HarnessSessionContext): string {
  if (context.runInstructionsDirectory) {
    return join(
      resolve(context.runInstructionsDirectory),
      `pi-${basename(resolve(context.threadStateDirectory))}.md`,
    );
  }
  return join(resolve(context.threadStateDirectory), piInstructionsFileName);
}

export function piInstructions(
  context: HarnessSessionContext,
  tools: readonly PiExtensionToolDefinition[],
  skillCatalog?: string,
): string {
  return [
    context.platformGuide,
    context.instructions,
    durableHistoryWindowNotice(context),
    skillCatalog,
    piToolsNotice(tools),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n\n");
}

function piToolsNotice(tools: readonly PiExtensionToolDefinition[]): string {
  if (tools.length === 0) return "Opensteer has no additional tools for this Run.";
  return [
    "Call Opensteer tools by these names:",
    tools.map((tool) => `- ${tool.name}`).join("\n"),
    "They need no approval.",
  ].join("\n");
}

function inputsToPiPrompt(
  inputs: readonly HarnessInput[],
  turn: Pick<HarnessRunInput, "context" | "reports"> | null,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
): string {
  if (inputs.length === 0) {
    throw new OpensteerError({ code: "bad_request", message: "Pi turn inputs cannot be empty" });
  }
  const reportPrompt = harnessTurnPreamble(turn, (input) => piInputBody(input, attachments, false));
  return [
    ...(reportPrompt && !slashInput(inputs[0]) ? [reportPrompt] : []),
    ...inputs.map((input) => projectPiInput(input, attachments)),
    ...(reportPrompt && slashInput(inputs[0]) ? [reportPrompt] : []),
  ].join("\n\n");
}

function projectPiInput(
  input: HarnessInput,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
): string {
  return harnessInputHeader(input, piInputBody(input, attachments, true));
}

function piInputBody(
  input: HarnessInput,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
  allowImages = false,
): string {
  const projected = resolvedInputParts(input, attachments);
  if (!allowImages && projected.images.length > 0)
    throw new OpensteerError({
      code: "bad_request",
      message: "Pi report context cannot contain image input",
    });
  return projected.body;
}

/**
 * Pi fits a prompt's images to the selected model's limits (2000×2000 and
 * 4.5 MiB of base64 for every bundled model) but queues a steering message's
 * images as they are, so every image is fitted here to the same limits.
 */
const piNativeImageLimits = {
  maxEdge: 2_000,
  mediaTypes: attachmentNativeImageMediaTypes,
} as const;
const piImageMaxBase64 = 4.5 * 1_024 * 1_024;
/** Pi echoes a message back with its role, timestamp and content wrappers. */
const piEchoAllowance = 1_024;

/**
 * The images of one `prompt` or `steer` command, in order. The command is one
 * protocol line, and Pi echoes the message back as one, so the images share
 * what the line and write-buffer bounds leave after everything else it holds.
 */
async function piImages(
  command: "prompt" | "steer",
  inputs: readonly HarnessInput[],
  message: string,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
): Promise<
  readonly { readonly type: "image"; readonly data: string; readonly mimeType: string }[]
> {
  const images = inputs.flatMap((input) => resolvedInputParts(input, attachments).images);
  if (images.length === 0) return [];
  // Exactly what `PiProcess.command` writes, with every image still empty.
  const envelope = Buffer.byteLength(
    `${JSON.stringify({
      message,
      images: images.map(() => ({ type: "image", data: "", mimeType: "image/jpeg" })),
      id: `os-${Number.MAX_SAFE_INTEGER}`,
      type: command,
    })}\n`,
  );
  const maxBytes = nativeImageBase64Budget({
    count: images.length,
    perImage: piImageMaxBase64,
    total: Math.min(piProtocolLineBytes, piWriteBufferBytes) - envelope - piEchoAllowance,
  });
  const prepared = [];
  for (const image of images) {
    const fitted = await prepareNativeImage(image, { ...piNativeImageLimits, maxBytes });
    prepared.push({
      type: "image" as const,
      data: fitted.bytes.toString("base64"),
      mimeType: fitted.mediaType,
    });
  }
  return prepared;
}

function piLaunch(dependencies: PiHarnessDependencies): PiLaunch {
  return { executable: dependencies.executable, nodeExecutable: dependencies.nodeExecutable };
}

/** Pi reads its bundled and locally saved models without starting a background
 * catalog download. Opensteer manages the shipped Pi version. */
async function piProcessEnvironment(
  environment: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
  /** For included AI: what ends the wait for its key. */
  included?: AbortSignal,
): Promise<Readonly<Record<string, string>>> {
  const base = {
    ...environment,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  };
  if (included) {
    if (providerState.kind !== "isolated") throw new Error("Included AI must be isolated.");
    const safe = Object.fromEntries(
      Object.entries(base).filter(
        ([key]) =>
          !/^(?:ANTHROPIC_|CLAUDE_|PI_CODING_AGENT_DIR$|NODE_EXTRA_CA_CERTS$|NODE_TLS_REJECT_UNAUTHORIZED$)/u.test(
            key,
          ),
      ),
    );
    const home = isolatedPiProviderHome(providerState);
    await includedKey(home, included);
    included.throwIfAborted();
    return { ...safe, ...includedEnvironment(home) };
  }
  if (providerState.kind !== "isolated") return base;
  return { ...base, PI_CODING_AGENT_DIR: await materializePiProviderHome(providerState) };
}

function isolatedPiProviderHome(providerState: HarnessProviderState): string {
  const home = providerState.providerHomeDirectory;
  if (!home) throw new Error("Isolated Pi profile has no provider home");
  return resolve(home);
}

async function materializePiProviderHome(providerState: HarnessProviderState): Promise<string> {
  const home = isolatedPiProviderHome(providerState);
  await mkdir(home, { mode: 0o700, recursive: true });
  return home;
}

interface PiCredential extends JsonObject {
  readonly type: string;
}

/**
 * Pi's credential store, which the driver owns for an isolated profile: a flat
 * `Record<providerId, Credential>` at `$PI_CODING_AGENT_DIR/auth.json`, mode
 * 0600 (pi-facts §4). A stored credential owns its provider and suppresses
 * every environment fallback, which is exactly why nothing here ever travels in
 * a process environment: Pi hands its whole environment to the commands the
 * model runs (pi-facts §11).
 */
function piAuthStore(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, piAuthFileName, {
    description: "Pi credential store",
    maximumBytes: piAuthFileMaxBytes,
  });
}

const PiAuthFileSchema = z.record(z.string(), z.looseObject({ type: z.string() }));

async function readPiAuthFile(
  providerState: HarnessProviderState,
): Promise<Record<string, PiCredential>> {
  const stored = await piAuthStore(providerState).read();
  if (stored === undefined) return {};
  const result = PiAuthFileSchema.safeParse(safeJson(stored));
  if (!result.success) {
    throw new OpensteerError({
      code: "harness_error",
      message: "The stored Pi credential store could not be read",
    });
  }
  return result.data as Record<string, PiCredential>;
}

async function readPiCredential(
  providerState: HarnessProviderState,
  authKey: string,
): Promise<PiCredential | undefined> {
  return (await readPiAuthFile(providerState))[authKey];
}

const piFileLocks = new Map<string, Promise<void>>();

/**
 * Serializes read-modify-write updates on Pi JSON state files (`auth.json`,
 * `settings.json`) within this process so concurrent credential writes or
 * compatible-endpoint startups never clobber each other's updates.
 */
async function withPiFileLock<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(filePath);
  const previous = piFileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const tail = previous.then(() => current);
  piFileLocks.set(key, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (piFileLocks.get(key) === tail) piFileLocks.delete(key);
  }
}

async function writePiCredential(
  providerState: HarnessProviderState,
  authKey: string,
  credential: PiCredential,
): Promise<void> {
  const authPath = join(isolatedPiProviderHome(providerState), piAuthFileName);
  await withPiFileLock(authPath, async () => {
    const file = await readPiAuthFile(providerState);
    await piAuthStore(providerState).write(JSON.stringify({ ...file, [authKey]: credential }));
  });
}

async function removePiCredential(
  providerState: HarnessProviderState,
  authKey: string,
): Promise<void> {
  const authPath = join(isolatedPiProviderHome(providerState), piAuthFileName);
  await withPiFileLock(authPath, async () => {
    const file = await readPiAuthFile(providerState);
    if (!(authKey in file)) return;
    const remaining = Object.fromEntries(
      Object.entries(file).filter(([candidate]) => candidate !== authKey),
    );
    if (Object.keys(remaining).length === 0) {
      await piAuthStore(providerState).remove();
      return;
    }
    await piAuthStore(providerState).write(JSON.stringify(remaining));
  });
}

/**
 * Pi loads a custom provider's models but leaves them unavailable unless
 * `models.json` names an `apiKey`. A key stored in `auth.json` under the same
 * provider id supersedes this value (measured), and a keyless server ignores
 * the bearer, so the real key never reaches this file. Pi 1.11.0 runs a value
 * starting with `!` as a shell command and interpolates `$NAME`; this one has
 * neither, so it is sent as the literal it is.
 */
const piKeylessEndpointApiKey = "opensteer-keyless-endpoint";

/** Every runnable endpoint model is written together, so concurrent Pi startups see the same catalog. */
async function writePiModelsFile(
  providerState: HarnessProviderState,
  models: readonly HarnessModelDescriptor[],
  config: PiHarnessConfig,
): Promise<void> {
  const home = await materializePiProviderHome(providerState);
  const path = join(home, piModelsFileName);
  if (!config.baseUrl)
    throw new OpensteerError({ code: "bad_request", message: "Configure the endpoint base URL" });
  const nativeModels = models.map((model) => {
    const contextWindow = model.contextWindow;
    if (!contextWindow)
      throw new OpensteerError({
        code: "harness_error",
        message: `Set the context window for ${model.displayName}`,
      });
    const maxTokens =
      model.maxOutputTokens ?? Math.min(8_192, Math.max(1, Math.floor(contextWindow / 4)));
    if (maxTokens + 256 >= contextWindow) {
      throw new OpensteerError({
        code: "harness_error",
        message: `${model.displayName} needs a context window larger than its output budget plus 256 tokens`,
      });
    }
    return {
      id: model.nativeModelId ?? model.modelId,
      name: model.displayName,
      contextWindow,
      maxTokens,
      input: model.acceptsImages ? ["text", "image"] : ["text"],
      ...(config.runtime === "generic"
        ? {}
        : {
            compat: {
              supportsStore: false,
              supportsDeveloperRole: false,
              supportsReasoningEffort: false,
              supportsUsageInStreaming: false,
              maxTokensField: "max_tokens",
            },
          }),
    };
  });
  const document = {
    providers: {
      [piCompatibleProviderId]: {
        api: "openai-completions",
        apiKey: piKeylessEndpointApiKey,
        baseUrl: config.baseUrl,
        models: nativeModels,
        name: compatibleEndpointHost(config.baseUrl),
      },
    },
  };
  await withPiFileLock(path, async () => {
    await replacePrivateFileAtomically(path, `${JSON.stringify(document, undefined, 2)}\n`);
  });
  if (nativeModels.length) {
    const settingsPath = join(home, "settings.json");
    await withPiFileLock(settingsPath, async () => {
      const invalidSettings = () =>
        new OpensteerError({
          code: "harness_error",
          message: "The stored Pi settings file could not be read",
        });
      const storedSettings = await readBoundedRegularFile(settingsPath, 256 * 1_024, {
        changedError: invalidSettings,
        invalidFileError: invalidSettings,
        missing: "null",
        sizeError: invalidSettings,
      });
      const parsedSettings = storedSettings ? safeJson(storedSettings.toString("utf8")) : {};
      if (!isRecord(parsedSettings)) throw invalidSettings();
      const compaction = isRecord(parsedSettings.compaction) ? parsedSettings.compaction : {};
      const modelOverrides = isRecord(compaction.modelOverrides) ? compaction.modelOverrides : {};
      const nextOverrides: Record<string, unknown> = { ...modelOverrides };
      for (const model of nativeModels) {
        const overhead = Math.min(2_048, Math.max(256, Math.floor(model.contextWindow / 20)));
        const reserveTokens = Math.min(model.contextWindow - 256, model.maxTokens + overhead);
        const keepRecentTokens = Math.min(
          20_000,
          Math.max(1, Math.floor((model.contextWindow - reserveTokens) / 2)),
        );
        const modelKey = `${piCompatibleProviderId}/${model.id}`;
        nextOverrides[modelKey] = {
          ...(isRecord(modelOverrides[modelKey]) ? modelOverrides[modelKey] : {}),
          reserveTokens,
          keepRecentTokens,
        };
      }
      await replacePrivateFileAtomically(
        settingsPath,
        `${JSON.stringify(
          {
            ...parsedSettings,
            compaction: {
              ...compaction,
              modelOverrides: nextOverrides,
            },
          },
          undefined,
          2,
        )}\n`,
      );
    });
  }
}

interface PiSessionHeader {
  readonly cwd: string;
  readonly id: string;
}

const PiSessionHeaderSchema = z.looseObject({
  cwd: z.string().min(1),
  id: z.string().min(1),
  type: z.literal("session"),
  version: z.number(),
});

/**
 * The first line of a Pi session file: `{"type":"session","version":3,"id":…,
 * "cwd":…}` (pi-facts §3). Reading it is how a resume is checked before a
 * process is started.
 */
async function readPiSessionHeader(path: string): Promise<PiSessionHeader | undefined> {
  let handle: Awaited<ReturnType<typeof openFile>>;
  try {
    handle = await openFile(path, "r");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return undefined;
    throw toPiProcessError(error, "The Pi session file could not be read");
  }
  try {
    const buffer = Buffer.alloc(64 * 1_024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    const parsed = PiSessionHeaderSchema.safeParse(
      safeJson(newline < 0 ? text : text.slice(0, newline)),
    );
    return parsed.success ? { cwd: parsed.data.cwd, id: parsed.data.id } : undefined;
  } finally {
    await handle.close();
  }
}

function validateProviderReference(reference: string): string {
  const value = reference.trim();
  if (!value || value.length > 2_048 || /[\r\n]/.test(value) || !value.endsWith(".jsonl")) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Invalid Pi provider session reference",
    });
  }
  return value;
}

async function readPiVersion(
  dependencies: PiHarnessDependencies,
  environment: Readonly<Record<string, string>>,
  workingDirectory: string,
  signal: AbortSignal,
): Promise<Extract<HarnessInspectionResult, { status: "unavailable" }> | undefined> {
  let result: Awaited<ReturnType<typeof runPiCommand>>;
  try {
    result = await runPiCommand({
      args: ["--version"],
      cwd: workingDirectory,
      environment,
      launch: piLaunch(dependencies),
      maxOutputBytes: 4 * 1_024,
      signal,
      timeoutMs: piVersionTimeoutMs,
    });
  } catch (error) {
    const failure = toPiProcessError(error, "Pi could not be started");
    if (failure.code === "not_found" || failure.code === "timeout") {
      return {
        detail: `Pi is not usable on this Runner: ${failure.message}`,
        status: "unavailable",
      };
    }
    throw failure;
  }
  const version = result.stdout.trim();
  if (result.code !== 0 || !isSupportedPiVersion(version)) {
    return {
      detail: `Unsupported Pi version ${version || "unknown"}; supported range is ${PI_SUPPORTED_VERSION_RANGE} (tested with ${TESTED_PI_VERSION})`,
      status: "unavailable",
    };
  }
  return undefined;
}

const PiAuthCheckSchema = z.looseObject({ status: z.string(), authType: z.unknown().optional() });

/**
 * `pi auth check --provider <p> --json` is the one thing Pi offers that answers
 * "is this provider signed in" without starting a session: `{"status":"ready"}`
 * and exit 0, or `{"status":"not_ready","reason":…}` and exit 1 (pi-facts §4).
 * It reads the same `auth.json` Opensteer writes and the same ambient
 * credentials a person's own Pi home holds, which is what lets one code path
 * serve both state kinds.
 */
async function readPiAuthStatus(
  dependencies: PiHarnessDependencies,
  environment: Readonly<Record<string, string>>,
  workingDirectory: string,
  provider: string,
  signal: AbortSignal,
): Promise<z.infer<typeof PiAuthCheckSchema>> {
  const result = await runPiCommand({
    args: ["auth", "check", "--provider", provider, "--json"],
    cwd: workingDirectory,
    environment,
    launch: piLaunch(dependencies),
    maxOutputBytes: 64 * 1_024,
    signal,
    timeoutMs: piAuthCheckTimeoutMs,
  });
  const parsed = PiAuthCheckSchema.safeParse(safeJson(result.stdout));
  if (!parsed.success) throw protocolError("Pi did not report a readable authentication status");
  return parsed.data;
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value.trim());
  } catch {
    return undefined;
  }
}

/** `input` is the registry's input modality list, `("text" | "image")[]` in pi-ai's own types. */
const PiModelSchema = z.looseObject({
  id: z.string().trim().min(1).max(255),
  input: z.array(z.string().max(64)).max(32).optional(),
  name: z.string().max(255).optional(),
  provider: z.string().trim().min(1).max(255),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
});

const PiAvailableModelsSchema = z.looseObject({
  command: z.literal("get_available_models"),
  data: z.looseObject({ models: z.array(PiModelSchema) }),
});

/**
 * The catalog, read from one short-lived RPC process in the profile's own home.
 * Pi filters `get_available_models` to providers whose credential resolves, so
 * a source with no models is a source this account cannot run rather than an
 * empty catalog (pi-facts §5). The ids are never hardcoded: this build's
 * bundled snapshot is forward-dated and the overlay can change it.
 */
async function readPiCatalog(
  dependencies: PiHarnessDependencies,
  environment: Readonly<Record<string, string>>,
  workingDirectory: string,
  row: PiSourceRow,
  signal: AbortSignal,
) {
  const result = await runPiCommand({
    args: ["--mode", "rpc", "--no-context-files"],
    cwd: workingDirectory,
    environment,
    launch: piLaunch(dependencies),
    maxOutputBytes: 32 * 1_024 * 1_024,
    signal,
    stdin: [
      JSON.stringify({ id: "catalog", type: "get_available_models" }),
      JSON.stringify({ id: "commands", type: "get_commands" }),
      "",
    ].join("\n"),
    timeoutMs: piCatalogTimeoutMs,
  });
  const response = piProtocolLines(result.stdout)
    .flatMap((line) => {
      const parsed = PiAvailableModelsSchema.safeParse(safeJson(line));
      return parsed.success ? [parsed.data] : [];
    })
    .at(0);
  if (!response) throw protocolError("Pi did not return an available-model list");
  const models = response.data.models.filter((model) => model.provider === row.provider);
  const entries = piProtocolLines(result.stdout).flatMap((line) => {
    const value = safeJson(line);
    if (
      !isRecord(value) ||
      value.command !== "get_commands" ||
      !isRecord(value.data) ||
      !Array.isArray(value.data.commands)
    )
      return [];
    return value.data.commands.filter(isRecord).map((command) => ({
      name: command.name,
      kind: command.source === "skill" ? "skill" : "command",
      description: command.description,
    }));
  });
  return {
    models: assertPiCatalogSize(piModelDescriptors(models, row)),
    commands: engineCommands([
      { name: "compact", argumentHint: "Optional instructions" },
      ...entries,
    ]),
  };
}

function assertPiCatalogSize(
  descriptors: readonly HarnessModelDescriptor[],
): readonly HarnessModelDescriptor[] {
  if (descriptors.length <= maxHarnessModelsPerCatalog) return descriptors;
  throw protocolError(
    `Pi reported ${descriptors.length} models, exceeding Opensteer's complete-catalog limit of ${maxHarnessModelsPerCatalog}`,
  );
}

/** The same strict LF framing the session uses, for a one-shot process's output. */
function piProtocolLines(stdout: string): readonly string[] {
  const framer = new PiLineFramer(32 * 1_024 * 1_024);
  const lines = framer.push(Buffer.from(stdout, "utf8")).map((line) => line.toString("utf8"));
  const trailing = framer.finish();
  return trailing ? [...lines, trailing.toString("utf8")] : lines;
}

function piModelDescriptors(
  models: readonly z.infer<typeof PiModelSchema>[],
  row: PiSourceRow,
): readonly HarnessModelDescriptor[] {
  const seen = new Set<string>();
  const descriptors = models.flatMap((model) => {
    const reference = canonicalModelReference(model.id, row.sourceId);
    const modelId = ModelIdSchema.safeParse(reference.modelId);
    const providerId = ModelProviderIdSchema.safeParse(reference.providerId);
    // One unusable id is Pi's problem, never the catalog's: the rest of the
    // list is still exactly what this account can run.
    if (!modelId.success || !providerId.success) return [];
    const key = JSON.stringify([providerId.data, modelId.data]);
    if (seen.has(key)) return [];
    seen.add(key);
    const levels = piThinkingLevels(model);
    return [
      {
        // Pi's model registry states each model's input modalities; a build
        // whose registry says nothing leaves this absent rather than guessing.
        ...(model.input === undefined ? {} : { acceptsImages: model.input.includes("image") }),
        displayName: model.name?.trim() || modelDisplayName(reference.modelId),
        isDefault: false,
        modelId: modelId.data,
        // Always kept, even when it equals the canonical id: it is the only
        // string `set_model` answers to (pi-facts §5).
        nativeModelId: model.id.trim(),
        options:
          levels.length > 0
            ? [
                {
                  id: "thinking",
                  label: "Thinking",
                  type: "select" as const,
                  values: levels.map((level) => ({
                    label: reasoningEffortLabel(level),
                    value: level,
                  })),
                },
              ]
            : [],
        providerId: providerId.data,
      },
    ];
  });
  // Pi states no per-provider default in `get_available_models`, so the first
  // row is the default — decided after the unusable ids are dropped, because a
  // dropped first entry would otherwise leave the catalog with no default.
  const [first, ...rest] = descriptors;
  return first ? [{ ...first, isDefault: true }, ...rest] : [];
}

/**
 * Pi's seven thinking levels, narrowed to what the model declares.
 * `thinkingLevelMap` is tristate: an omitted key means the standard levels are
 * supported through `high` while `xhigh`/`max` are not, an explicit string means
 * supported, and `null` means unsupported (pi-facts §5).
 */
const piThinkingLevelOrder = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const piStandardThinkingLevels: readonly string[] = ["off", "minimal", "low", "medium", "high"];

export function piThinkingLevels(model: {
  readonly reasoning?: boolean | undefined;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>> | undefined;
}): readonly string[] {
  if (model.reasoning !== true) return [];
  const map = model.thinkingLevelMap;
  return piThinkingLevelOrder.filter((level) => {
    if (!map || !(level in map)) return piStandardThinkingLevels.includes(level);
    return map[level] !== null;
  });
}

/**
 * A compatible endpoint's catalog comes from the endpoint itself: Pi only knows
 * the models `models.json` names, which is the list Opensteer would be writing,
 * so asking Pi would be asking Opensteer. An endpoint that cannot be read is
 * unavailable rather than empty, exactly as the Codex compatible source reports
 * it.
 */
/** Where a model server's own settings are read, and how its API is reached. */
function piModelServerProbeOptions(
  dependencies: Pick<PiHarnessDependencies, "fetchModels" | "modelServerHome">,
  signal: AbortSignal,
): ModelServerProbeOptions {
  return {
    ...(dependencies.fetchModels ? { fetch: dependencies.fetchModels } : {}),
    ...(dependencies.modelServerHome ? { home: dependencies.modelServerHome } : {}),
    signal,
  };
}

async function inspectPiCompatibleEndpoint(
  config: PiHarnessConfig,
  context: HarnessInspectionContext,
  row: PiSourceRow,
  dependencies: Pick<PiHarnessDependencies, "fetchModels" | "modelServerHome">,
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
  await materializePiProviderHome(context.providerState);
  const apiKey = optionalString((await readPiCredential(context.providerState, row.authKey))?.key);
  let models: readonly HarnessModelDescriptor[];
  try {
    models = await discoverCompatibleEndpointModels(
      config,
      apiKey === undefined ? { kind: "none" } : { kind: "api-key", apiKey },
      {
        ...(dependencies.fetchModels ? { fetchModels: dependencies.fetchModels } : {}),
        signal: context.signal,
        timeoutMs: config.answerTimeoutMs ?? piCompatibleModelsTimeoutMs,
      },
    );
  } catch (error) {
    if (
      error instanceof CompatibleEndpointHttpError &&
      (error.status === 401 || error.status === 403)
    ) {
      const settingsKey = await modelServerSettingsKey(
        config,
        piModelServerProbeOptions(dependencies, context.signal),
      );
      return {
        connections: [
          {
            authKind: "api-key",
            connectionSlot: primaryConnectionSlot,
            label: host,
            status: "authentication-required",
          },
        ],
        detail: apiKey === undefined ? `${host} needs an API key` : `${host} rejected the API key`,
        setupMethods: [
          ...(settingsKey === undefined ? [] : [modelServerSettingsMethod(config.runtime)]),
          ...piSetupMethods(row),
        ],
        status: "authentication-required",
      };
    }
    return {
      detail: compatibleEndpointFailureDetail(host, error),
      setupMethods: piSetupMethods(row),
      status: "unavailable",
    };
  }
  if (models.length > maxHarnessModelsPerCatalog) {
    return compatibleEndpointUnavailable(
      host,
      `it reported ${models.length} models, exceeding Opensteer's complete-catalog limit of ${maxHarnessModelsPerCatalog}`,
      row,
    );
  }
  if (models.length === 0) return compatibleEndpointUnavailable(host, "it reported no models", row);
  return {
    connections: [
      {
        authKind: apiKey === undefined ? "none" : "api-key",
        connectionSlot: primaryConnectionSlot,
        label: host,
        logoutSupported: apiKey !== undefined,
        status: "connected",
      },
    ],
    detail: `${host} is reachable and ready`,
    models,
    setupMethods: piSetupMethods(row),
    status: "ready",
  };
}

const compatibleAmbientDetail =
  "An OpenAI-compatible endpoint needs a private Pi profile: the computer's own Pi home is the person's own and must not gain an Opensteer provider.";

function compatibleEndpointUnavailable(
  host: string,
  failure: string,
  row: PiSourceRow,
): HarnessInspectionResult {
  return {
    detail: `${host} did not return a model list: ${failure}`,
    setupMethods: piSetupMethods(row),
    status: "unavailable",
  };
}

/**
 * The device-code sign-in: a generated program the Runner starts with its own
 * Node and never links (see `login.ts` for why), speaking one JSON line per
 * step on stdout.
 */
async function startPiDeviceCodeLogin(
  row: PiSourceRow,
  context: HarnessAuthenticationContext,
  dependencies: PiHarnessDependencies,
): Promise<HarnessAuthenticationStart> {
  const home = await materializePiProviderHome(context.providerState);
  const scriptPath = join(home, piLoginScriptFileName);
  await replacePrivateFileAtomically(scriptPath, piLoginScriptSource());
  const entryUrl = await piPackageEntryUrl(dependencies.executable);
  const lifetime = new AbortController();
  const challenge = new Deferred<
    { readonly userCode: string; readonly verificationUrl: string } | undefined
  >();
  let settled = false;
  let resolveResult!: (result: HarnessAuthenticationResult) => void;
  const result = new Promise<HarnessAuthenticationResult>((resolvePromise) => {
    resolveResult = resolvePromise;
  });
  const finish = (outcome: HarnessAuthenticationResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    context.signal.removeEventListener("abort", abort);
    challenge.resolve(undefined);
    lifetime.abort(new Error("Pi sign-in finished"));
    resolveResult(outcome);
  };
  const abort = () => finish({ detail: `${row.label} sign-in was canceled`, status: "failed" });
  const timer = setTimeout(
    () => finish({ detail: `${row.label} sign-in timed out`, status: "failed" }),
    piDeviceCodeTimeoutMs,
  );
  timer.unref?.();

  const parsedConfig = PiHarnessConfigSchema.safeParse(context.config);
  const enterpriseDomain =
    row.sourceId === "github-copilot" && parsedConfig.success && parsedConfig.data.enterpriseDomain
      ? parsedConfig.data.enterpriseDomain
      : undefined;
  const login = (dependencies.spawnLoginProcess ?? spawnSupervised)({
    args: [
      ...piCommand(scriptPath),
      entryUrl,
      row.provider,
      ...(enterpriseDomain ? [enterpriseDomain] : []),
    ],
    cwd: home,
    environment: await piProcessEnvironment(context.environment, context.providerState),
    executable: dependencies.nodeExecutable,
    maxOutputBytes: piLoginLineMaxBytes,
    signal: lifetime.signal,
  });
  login.child.stdin?.end();
  let failure: string | undefined;
  let ready = false;
  /**
   * The child's output is the whole evidence that a sign-in happened, so it is
   * read fail-closed: a line this driver cannot parse means the program on the
   * other end is not the one this driver generated, and an exit code alone
   * never means success — only the `ready` frame does.
   */
  const accept = (line: Buffer): void => {
    const parsed = PiLoginMessageSchema.safeParse(safeJson(line.toString("utf8")));
    if (!parsed.success) {
      failure ??= `${row.label} sign-in sent something Opensteer could not read`;
      void login.terminate(0).catch(() => undefined);
      return;
    }
    if (parsed.data.type === "device_code") {
      challenge.resolve({
        userCode: parsed.data.userCode,
        verificationUrl: parsed.data.verificationUrl,
      });
      return;
    }
    if (parsed.data.type === "ready") {
      ready = true;
      return;
    }
    failure ??= parsed.data.detail;
  };
  const reader = (async () => {
    const framer = new PiLineFramer(piLoginLineMaxBytes);
    for await (const chunk of login.stdout) for (const line of framer.push(chunk)) accept(line);
    // A child that exits without a trailing newline still said something.
    const trailing = framer.finish();
    if (trailing) accept(trailing);
  })().catch((error: unknown) => {
    // An oversized or unreadable line is the same evidence as a malformed
    // frame — the program on the other end is not the one this driver wrote —
    // and it must never be discarded, even after a `ready` frame arrived.
    failure ??= error instanceof Error ? error.message : `${row.label} sign-in could not be read`;
    void login.terminate(0).catch(() => undefined);
  });
  void Promise.allSettled([reader, login.exited]).then(async () => {
    const exit = await login.exited.catch(() => ({ code: 1, signal: null }));
    finish(
      exit.code === 0 && ready && failure === undefined
        ? { status: "ready" }
        : {
            detail: (failure ?? `${row.label} sign-in did not complete`).slice(0, 500),
            status: "failed",
          },
    );
  });
  if (context.signal.aborted) abort();
  else context.signal.addEventListener("abort", abort, { once: true });

  const issued = await challenge.promise;
  if (!issued) {
    // The flow ended before a code was ever shown, so there is nothing for the
    // person to do and the outcome is already known.
    const outcome = await result;
    if (outcome.status === "ready") return { status: "ready" };
    throw new OpensteerError({ code: "harness_error", message: outcome.detail });
  }
  return {
    cancel: async () => {
      finish({ detail: `${row.label} sign-in was canceled`, status: "failed" });
      await login.terminate(0).catch(() => undefined);
    },
    challenge: {
      kind: "device-code",
      userCode: issued.userCode,
      verificationUrl: issued.verificationUrl,
    },
    result,
    status: "pending",
  };
}
