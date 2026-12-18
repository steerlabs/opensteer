import { workerEligibility, backgroundTextResult } from "@opensteer/harness";
import {
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  canonicalModelReference,
  harnessUsageLimitFailureCode,
  modelDisplayName,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  AcpHarnessAdapter,
  createAcpProtocolClient,
  generateContainedAcpTitle,
  normalizeAcpUpdate,
  type AcpErrorContext,
  type AcpHeldAssistantContext,
  type AcpHeldAssistantDecision,
  type AcpInspectionSnapshot,
  type AcpNormalizedUpdate,
  type AcpPermissionDisposition,
  type AcpPermissionRequest,
  type AcpProtocolClient,
  type AcpSessionPolicy,
  type AcpSessionConfigOption,
} from "@opensteer/harness-acp";
import {
  Deferred,
  assertEngineMayRun,
  isolateEngineHome,
  profileHarnessProviderStoreScope,
  providerSecretFile,
  reasoningEffortLabel,
  secretInputAuthentication,
  spawnSupervised,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLogoutSelection,
  type HarnessModelDescriptor,
  type HarnessProcessLaunch,
  type HarnessProviderState,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
} from "@opensteer/harness";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AntigravityHarnessConfigSchema,
  antigravitySource,
  antigravitySourceIds,
  antigravitySources,
  type AntigravityAuthMethod,
  type AntigravityHarnessConfig,
} from "./config.js";
import {
  assertAntigravityHookBoundary,
  prepareAntigravityLaunch,
  prepareAntigravityTitleLaunch,
} from "./environment.js";
import {
  forwardAntigravityCallback,
  parseAntigravityAuthorizationUrl,
  validateAntigravityCallbackUrl,
  validateAntigravityLoginResponse,
} from "./oauth.js";
import {
  authenticationRequired,
  consumeAntigravityStderr,
  isAntigravityAuthenticationRequired,
  transformAntigravityStdout,
} from "./output.js";
import {
  extractAntigravityElicitationForm,
  extractAntigravityPermissionQuestion,
} from "./questions.js";
import { antigravityTarget, antigravityUnavailableReason } from "./release.js";
import {
  antigravityUpdateIntervalMs,
  prepareAntigravityRuntime,
  readActiveAntigravityRuntime,
  type AntigravityRuntimeCandidate,
  type AntigravityRuntimeIdentity,
  type PreparedAntigravityRuntime,
} from "./runtime.js";
import {
  isNativeAntigravitySessionId,
  removeTemporaryAntigravitySession,
} from "./session-files.js";
import { antigravityToolHoldsCompletion, antigravityToolIdentity } from "./tool-identity.js";
import {
  brokenAntigravitySessionError,
  invalidThinkingSignaturePattern,
  sanitizeAntigravityFailureMessage,
  watchAntigravityPromptOutcome,
} from "./turn-outcome.js";
import { readAntigravityUsage } from "./usage.js";

const initializeDeadlineMs = 20_000;
const authenticationLifetimeMs = 5 * 60_000;
const primaryConnectionSlot = "primary";
const antigravityClientInfo = { name: "opensteer", version: "0.0.0" } as const;
/** Every method a source can use. A release need offer only the one an account selects. */
const knownAuthMethods = new Set<string>([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
] satisfies AntigravityAuthMethod[]);

export const antigravityHarnessCapabilities: HarnessCapabilities = Object.freeze({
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
  mcpImageContent: true,
  resume: true,
  // `agy acp` 1.5+ steers a running turn natively with a follow-up `session/prompt`,
  // keeping running work and subagents alive without restart.
  steering: true,
  toolCalls: true,
  userInput: true,
  warmReuse: true,
});

function antigravityCapabilitiesForProtocol(protocolVersion: 1 | 2): HarnessCapabilities {
  if (protocolVersion === 1) return antigravityHarnessCapabilities;
  return Object.freeze({
    ...antigravityHarnessCapabilities,
    messageAttachments: {
      nativeImages: {
        ...antigravityHarnessCapabilities.messageAttachments!.nativeImages!,
        steering: false,
      },
    },
    steering: false,
  });
}

export interface AntigravityHarnessDriverOptions {
  /** Google's manifest and release downloads; tests replace it. */
  readonly fetch?: typeof fetch;
  readonly nodeExecutable: string;
  readonly runtimeCacheDirectory: string;
}

interface OwnedProtocol {
  readonly client: AcpProtocolClient;
  readonly process: ReturnType<typeof spawnSupervised>;
  close(): Promise<void>;
  error(error: unknown): unknown;
}

function apiKeyFile(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, ".opensteer-antigravity-api-key", {
    description: "Antigravity API key",
    maximumBytes: 16 * 1_024,
  });
}

function sourceConfigurationIssue(
  sourceId: string,
  config: AntigravityHarnessConfig,
  apiKey: string | undefined,
): string | undefined {
  if (sourceId === antigravitySourceIds.enterprise && (!config.gcpProject || !config.gcpLocation)) {
    return "Gemini Enterprise needs a Google Cloud project and location";
  }
  if (sourceId === antigravitySourceIds.geminiApiKey && !apiKey) {
    return "Enter a Gemini API key to use this account";
  }
  if (
    sourceId === antigravitySourceIds.agentPlatform &&
    !apiKey &&
    (!config.gcpProject || !config.gcpLocation)
  ) {
    return "Agent Platform needs an API key, or a Google Cloud project and location for Application Default Credentials";
  }
  return undefined;
}

function setupMethods(sourceId: string) {
  const source = antigravitySource(sourceId);
  if (source.authMethod === "oauth-personal" || source.authMethod === "oauth-business") {
    return [
      {
        connectionSlot: primaryConnectionSlot,
        detail: `Sign in to ${source.label} through Google's browser flow.`,
        kind: "browser-code" as const,
        label: source.label,
        methodId: source.authMethod,
      },
    ];
  }
  return [
    {
      connectionSlot: primaryConnectionSlot,
      detail: `Store the ${source.label} key in this account's private profile.`,
      inputLabel: source.authMethod === "gemini-api-key" ? "Gemini API key" : "API key",
      kind: "secret-input" as const,
      label: source.label,
      methodId: source.authMethod,
    },
  ];
}

async function startProtocol(input: {
  readonly launch: HarnessProcessLaunch;
  readonly onAuthorizationUrl?: (url: string) => Promise<void> | void;
  readonly protocolVersion: 1 | 2;
  readonly signal: AbortSignal;
}): Promise<OwnedProtocol> {
  const lifetime = new AbortController();
  const combined = AbortSignal.any([input.signal, lifetime.signal]);
  const process = spawnSupervised({
    ...input.launch,
    output: "raw",
    signal: combined,
  });
  let stderrError: unknown;
  const client = createAcpProtocolClient({
    handlers: {
      elicitation: async () => ({ action: "decline" }),
      permission: async () => null,
      readTextFile: async () => {
        throw new OpensteerError({
          code: "forbidden",
          message: "ACP probe file reads are disabled",
        });
      },
      update: () => undefined,
    },
    process,
    stdout: transformAntigravityStdout(process.stdout, input.onAuthorizationUrl),
    version: input.protocolVersion,
  });
  const stderr = consumeAntigravityStderr(process.stderr, input.onAuthorizationUrl).catch(
    (error: unknown) => {
      stderrError = error;
      client.close(error);
      lifetime.abort(error);
    },
  );
  let closed = false;
  return {
    client,
    process,
    close: async () => {
      if (closed) return;
      closed = true;
      client.close();
      lifetime.abort(new Error("Antigravity ACP operation finished"));
      await process.terminate().catch(() => undefined);
      await process.exited.catch(() => undefined);
      await stderr;
    },
    error: (error) => stderrError ?? error,
  };
}

async function initializeProtocol(
  owned: OwnedProtocol,
  protocolVersion: 1 | 2,
  signal: AbortSignal,
): Promise<AcpInspectionSnapshot> {
  try {
    const inspection = await owned.client.initialize({
      capabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
      deadlineMs: initializeDeadlineMs,
      info: antigravityClientInfo,
      signal,
    });
    if (inspection.protocolVersion !== protocolVersion) {
      throw new OpensteerError({
        code: "harness_error",
        message: `Antigravity negotiated ACP ${inspection.protocolVersion}, expected ${protocolVersion}`,
      });
    }
    return inspection;
  } catch (error) {
    throw owned.error(error);
  }
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

/** The runtime answered ACP, but is not a release Opensteer may run. */
class AntigravityIdentityError extends Error {}

/**
 * What every Antigravity release Opensteer runs must be: Google's ACP server at
 * the version its manifest named, with session resume and logout, offering at
 * least one sign-in method a source uses. Which of those methods it offers is
 * recorded, so only the accounts whose method is missing become unavailable.
 */
export function assertAntigravityRuntimeIdentity(
  inspection: AcpInspectionSnapshot,
  expectedVersion: string,
): AntigravityRuntimeIdentity {
  if (
    inspection.agentInfo?.name !== "Antigravity ACP Server" ||
    inspection.agentInfo.version !== expectedVersion ||
    (inspection.protocolVersion !== 1 && inspection.protocolVersion !== 2)
  ) {
    throw new AntigravityIdentityError(
      `The Antigravity runtime did not identify as Google's Antigravity ${expectedVersion}`,
    );
  }
  // ACP 1 advertises resume and logout; ACP 2 makes `session/resume` and
  // `auth/logout` part of every agent.
  if (inspection.protocolVersion === 1) {
    const capabilities = inspection.agentCapabilities;
    const session = record(capabilities.sessionCapabilities);
    const auth = record(capabilities.auth);
    if (!record(session?.resume) || !record(auth?.logout)) {
      throw new AntigravityIdentityError(
        "The Antigravity runtime lacks session resume or logout support",
      );
    }
  }
  const authMethods = [
    ...new Set(
      inspection.authMethods.map((method) => method.id).filter((id) => knownAuthMethods.has(id)),
    ),
  ].sort();
  if (authMethods.length === 0) {
    throw new AntigravityIdentityError(
      "The Antigravity runtime offers no sign-in method Opensteer supports",
    );
  }
  return { authMethods, protocolVersion: inspection.protocolVersion };
}

function unsupportedSourceDetail(
  runtime: Pick<PreparedAntigravityRuntime, "version">,
  source: ReturnType<typeof antigravitySource>,
): string {
  return `Antigravity ${runtime.version} does not offer ${source.label} sign-in on this computer`;
}

function canonicalContainmentPath(target: string): string | undefined {
  let candidate = target;
  const missingSuffix: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(candidate), ...missingSuffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    try {
      lstatSync(candidate);
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    const parent = dirname(candidate);
    if (parent === candidate) return undefined;
    missingSuffix.unshift(basename(candidate));
    candidate = parent;
  }
}

function isWithinRoot(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function locationsWithinWritableRoots(
  locations: readonly { readonly path?: string }[] | undefined,
  context: Pick<HarnessSessionContext, "workspacePath" | "writableRoots">,
): boolean {
  if (!locations || locations.length === 0) return false;
  const roots: string[] = [];
  for (const root of [context.workspacePath, ...context.writableRoots]) {
    if (!root.trim()) continue;
    const canonical = canonicalContainmentPath(resolve(root));
    if (canonical) roots.push(canonical);
  }
  if (roots.length === 0) return false;
  for (const location of locations) {
    const rawPath = location.path?.trim();
    if (!rawPath) return false;
    const resolved = isAbsolute(rawPath) ? rawPath : resolve(context.workspacePath, rawPath);
    const canonical = canonicalContainmentPath(resolved);
    if (!canonical || !roots.some((root) => isWithinRoot(canonical, root))) return false;
  }
  return true;
}

/**
 * Antigravity 1.5 CLI rejects legacy `yolo` and `auto_edit` session modes and
 * stays in `default`, where it asks the client before acting. Answering those
 * permission requests from Opensteer's `accessMode` keeps full-access and
 * auto-accept-edits faithful without requiring unsupported server modes.
 */
export function antigravityPermissionDisposition(
  request: AcpPermissionRequest,
  context: Pick<HarnessSessionContext, "accessMode" | "workspacePath" | "writableRoots">,
): AcpPermissionDisposition {
  if (extractAntigravityPermissionQuestion(request) !== undefined) return "ask";
  if (context.accessMode === "full-access") return "allow";
  if (context.accessMode !== "auto-accept-edits" && context.accessMode !== "auto") {
    return "ask";
  }
  const kind = request.toolCall.kind?.toLowerCase() ?? "other";
  if (kind === "read" || kind === "search" || kind === "think") return "allow";
  if (context.accessMode === "auto-accept-edits") {
    // Only non-destructive edits with every target path proven inside writable roots
    // are auto-approved; deletes, moves, and shell commands still ask explicitly.
    if (kind === "edit" && locationsWithinWritableRoots(request.toolCall.locations, context)) {
      return "allow";
    }
    return "ask";
  }
  // In `auto` mode Antigravity's native Auto reviewer already escalated this call.
  return "ask";
}

function permissionChoices(request: AcpPermissionRequest) {
  return request.options.map((option) => {
    const kind = option.kind.toLowerCase();
    return {
      hint: kind.includes("allow")
        ? ("allow-once" as const)
        : kind.includes("cancel")
          ? ("cancel" as const)
          : ("reject-once" as const),
      label: option.label,
      optionId: option.id,
    };
  });
}

function classifyError(error: unknown): OpensteerError {
  if (error instanceof OpensteerError) return error;
  const message = error instanceof Error ? error.message : "";
  if (invalidThinkingSignaturePattern.test(message)) {
    return brokenAntigravitySessionError();
  }
  if (/quota|rate.?limit|resource.?exhausted/i.test(message)) {
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      message: "This Google account has reached its Antigravity usage limit",
    });
  }
  if (looksLikeAuthenticationFailure(error)) {
    return authenticationRequired();
  }
  return new OpensteerError({ code: "harness_error", message: "Antigravity could not continue" });
}

export function normalizeAntigravityUpdate(update: unknown): readonly AcpNormalizedUpdate[] {
  const normalized = normalizeAcpUpdate(update);
  if (
    typeof update === "object" &&
    update !== null &&
    !Array.isArray(update) &&
    (update as { readonly sessionUpdate?: unknown }).sessionUpdate === "usage_update"
  ) {
    return [...normalized, { kind: "reply-ended" }];
  }
  return normalized.length > 0 ? normalized : [{ kind: "ignore" }];
}

export function classifyAntigravityAcpError(
  error: unknown,
  context: AcpErrorContext,
): OpensteerError {
  if (context.operation === "prompt") {
    const turnFailure = antigravityErrorBlocks(
      context.stderrTail,
      context.stderrBeforePrompt,
    ).findLast((block) => block.sessionId === context.providerSessionReference);
    if (turnFailure) return classifyAntigravityTurnFailure(turnFailure);
  }
  return classifyError(error);
}

interface AntigravityTurnFailure {
  readonly grpcStatus?: string;
  readonly httpStatus?: number;
  readonly message?: string;
  readonly sessionId: string;
}

function antigravityTurnFailure(
  sessionId: string,
  diagnostics: readonly string[],
): AntigravityTurnFailure {
  const stderr = diagnostics.join("\n");
  const providerFailures = [
    ...stderr.matchAll(
      /Error\s+(\d{3}),\s*Message:\s*([^\r\n]*?),\s*Status:\s*([A-Z_]+),\s*Details:/gu,
    ),
  ];
  const provider = providerFailures.at(-1);
  const system = [...stderr.matchAll(/System step error \(HTTP (\d{3})\)/gu)].at(-1);
  const statuses = [...stderr.matchAll(/\bStatus:\s*([A-Z_]+)/gu)];
  const systemMessages = [...stderr.matchAll(/System step error \(HTTP \d{3}\):\s*([^\r\n]+)/gu)];
  const grpcStatus = provider?.[3] ?? statuses.at(-1)?.[1];
  const httpStatus = provider?.[1] ?? system?.[1];
  const message = (provider?.[2] ?? systemMessages.at(-1)?.[1])?.trim();
  return {
    ...(grpcStatus ? { grpcStatus } : {}),
    ...(httpStatus ? { httpStatus: Number(httpStatus) } : {}),
    ...(message ? { message } : {}),
    sessionId,
  };
}

function antigravityErrorDiagnostics(
  stderr: string,
  stderrBeforePrompt = "",
): {
  readonly blocks: readonly AntigravityTurnFailure[];
  readonly pending: boolean;
} {
  const blocks: AntigravityTurnFailure[] = [];
  let pending: string[] = [];
  let position = 0;
  for (const line of `${stderrBeforePrompt}${stderr}`.split("\n")) {
    const lineStart = position;
    position += line.length + 1;
    if (
      /received model response error|Agent run failed|System step error \(HTTP \d{3}\)/u.test(line)
    ) {
      pending.push(line);
    }
    const marker = line.match(
      /Antigravity SDK error processing prompt for session\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/iu,
    );
    if (!marker) continue;
    // Diagnostics can precede the prompt; the session marker closes and attributes the block.
    if (
      pending.length > 0 &&
      lineStart + marker.index! + marker[0].length > stderrBeforePrompt.length
    ) {
      blocks.push(antigravityTurnFailure(marker[1]!, pending));
    }
    pending = [];
  }
  return { blocks, pending: pending.length > 0 };
}

function antigravityErrorBlocks(
  stderr: string,
  stderrBeforePrompt?: string,
): readonly AntigravityTurnFailure[] {
  return antigravityErrorDiagnostics(stderr, stderrBeforePrompt).blocks;
}

export function settleAntigravityHeldAssistant(
  context: AcpHeldAssistantContext,
): AcpHeldAssistantDecision {
  const diagnostics = antigravityErrorDiagnostics(context.stderrTail, context.stderrBeforePrompt);
  const blocks = diagnostics.blocks.filter(
    (block) => block.sessionId === context.providerSessionReference,
  );
  const failure = blocks.at(-1);
  if (!failure) return diagnostics.pending ? { status: "pending" } : { status: "succeeded" };
  return {
    discardAssistant:
      context.assistantText.trim().length > 0 &&
      failure.message?.trim() === context.assistantText.trim(),
    error: classifyAntigravityTurnFailure(failure),
    status: "failed",
  };
}

function classifyAntigravityTurnFailure(failure: AntigravityTurnFailure): OpensteerError {
  if (failure.message && invalidThinkingSignaturePattern.test(failure.message)) {
    return brokenAntigravitySessionError();
  }
  const status = failure.grpcStatus;
  if (failure.httpStatus === 402 || failure.httpStatus === 429 || status === "RESOURCE_EXHAUSTED") {
    const detail = failure.message ? `: ${sanitizeAntigravityFailureMessage(failure.message)}` : "";
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      message: `Antigravity usage limit reached${detail}`,
    });
  }
  if (
    failure.httpStatus === 401 ||
    failure.httpStatus === 403 ||
    status === "UNAUTHENTICATED" ||
    status === "PERMISSION_DENIED"
  ) {
    return authenticationRequired();
  }
  return new OpensteerError({
    code: "harness_error",
    message: failure.message
      ? sanitizeAntigravityFailureMessage(failure.message)
      : "Antigravity could not continue",
  });
}

export function antigravityModelDescriptors(
  options: readonly AcpSessionConfigOption[],
  configurations: ReadonlyMap<string, readonly AcpSessionConfigOption[]>,
): readonly HarnessModelDescriptor[] {
  const model = options.find((option) => option.category === "model" || option.id === "model");
  if (model?.type !== "select" || !model.options?.length) return [];
  const descriptors = model.options.flatMap((choice) => {
    const configured = configurations.get(choice.value) ?? options;
    const effort = configured.find((option) => option.category === "thought_level");
    const effortValues =
      effort?.type === "select"
        ? (effort.options ?? []).map((candidate) => ({
            ...(candidate.description ? { description: candidate.description } : {}),
            label: reasoningEffortLabel(candidate.value),
            value: candidate.value,
          }))
        : [];
    const reference = canonicalModelReference(choice.value, "google");
    const modelId = ModelIdSchema.safeParse(reference.modelId);
    const providerId = ModelProviderIdSchema.safeParse(reference.providerId);
    if (!modelId.success || !providerId.success) return [];
    return [
      {
        acceptsImages: true,
        ...(choice.description ? { description: choice.description } : {}),
        displayName: choice.label.trim() || modelDisplayName(reference.modelId),
        isDefault: choice.value === model.currentValue,
        modelId: modelId.data,
        nativeModelId: choice.value,
        options:
          effortValues.length > 0
            ? [
                {
                  ...(typeof effort?.currentValue === "string"
                    ? { defaultValue: effort.currentValue }
                    : {}),
                  id: "effort",
                  label: "Thinking",
                  type: "select" as const,
                  values: effortValues,
                },
              ]
            : [],
        providerId: providerId.data,
      },
    ];
  });
  if (descriptors.some((descriptor) => descriptor.isDefault)) return descriptors;
  const [first, ...rest] = descriptors;
  return first ? [{ ...first, isDefault: true }, ...rest] : [];
}

/**
 * The release a new process of an adapter starts: the newest the driver has
 * activated, as long as it speaks the ACP version the adapter's capabilities
 * and session policy were built for. Processes already running keep the
 * release they started with, so an update never interrupts an open session.
 */
export function antigravityLaunchRuntime(
  adapterRuntime: PreparedAntigravityRuntime,
  latest: PreparedAntigravityRuntime | undefined,
): PreparedAntigravityRuntime {
  return latest?.protocolVersion === adapterRuntime.protocolVersion ? latest : adapterRuntime;
}

export function antigravitySessionPolicy(protocolVersion: 1 | 2): AcpSessionPolicy {
  return {
    accessModeIds: {
      "approval-required": "default",
      "auto-accept-edits": "auto_edit",
      auto: "auto",
      "full-access": "yolo",
    },
    cancel: { behavior: "wait-for-prompt" },
    clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
    clientInfo: antigravityClientInfo,
    eagerAuthentication: true,
    initializeDeadlineMs,
    model: {
      effortCategory: "thought_level",
      effortOptionId: "effort",
      legacyModelSuffixes: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
      modelCategory: "model",
      type: "config-options",
    },
    protocolVersion,
    resume: { method: "resume", suppressReplay: false },
    ...(protocolVersion === 1 ? { steering: "prompt" as const } : {}),
  };
}

export class AntigravityHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("antigravity");
  get sources() {
    const methods = this.#runtime?.authMethods;
    // Before a first download, allow the driver to be configured. Thereafter
    // expose only the methods the active release advertised. Existing accounts
    // still resolve by ID and receive a precise explanation from inspect().
    return methods
      ? antigravitySources.filter((source) =>
          methods.includes(antigravitySource(source.sourceId).authMethod),
        )
      : antigravitySources;
  }

  get downloadedVersion() {
    return this.#runtime?.version;
  }

  async restoreSources(): Promise<void> {
    if (!this.#runtime) await this.tryPrepareFast().catch(() => false);
  }
  readonly accessModes = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = antigravityHarnessCapabilities;
  readonly configSchema = AntigravityHarnessConfigSchema;
  readonly providerStoreScope = profileHarnessProviderStoreScope;
  readonly #options: AntigravityHarnessDriverOptions;
  #runtime: PreparedAntigravityRuntime | undefined;

  constructor(options: AntigravityHarnessDriverOptions) {
    this.#options = options;
  }

  /**
   * One preparation per target and day, shared by every account: a new day's
   * key asks Google's channel for a newer release while the installed one
   * keeps serving (`tryPrepareFast` answers "refresh").
   */
  preparationKey(): string {
    const target = antigravityTarget();
    return target
      ? `antigravity:${target}:${Math.floor(Date.now() / antigravityUpdateIntervalMs)}`
      : `antigravity:unsupported:${process.platform}-${process.arch}`;
  }

  async tryPrepareFast(): Promise<boolean | "refresh"> {
    // `inspect` reports the missing release; there is nothing to download.
    if (antigravityUnavailableReason()) return true;
    const active = await readActiveAntigravityRuntime({
      cacheDirectory: this.#options.runtimeCacheDirectory,
    });
    if (!active) return false;
    this.#runtime = active.runtime;
    return active.stale ? "refresh" : true;
  }

  async prepare(context: HarnessInspectionContext): Promise<void> {
    if (antigravityUnavailableReason()) return;
    this.#runtime = await prepareAntigravityRuntime({
      cacheDirectory: this.#options.runtimeCacheDirectory,
      ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
      signal: context.signal,
      validate: (candidate, signal) => this.#verifyRuntime(candidate, context.environment, signal),
    });
  }

  /**
   * Starts a candidate release for an ACP `initialize` handshake only: no
   * sign-in, session or account. It runs from the install's private scratch
   * directory as profile and home, so it reads no person's credentials and
   * writes into no account's profile.
   */
  async #verifyRuntime(
    candidate: AntigravityRuntimeCandidate,
    baseEnvironment: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<AntigravityRuntimeIdentity> {
    const profile = join(candidate.scratchDirectory, "profile");
    await assertAntigravityHookBoundary(candidate.scratchDirectory, profile);
    const launch = await prepareAntigravityLaunch({
      authMethod: "oauth-personal",
      baseEnvironment,
      config: { gcpLocation: "", gcpProject: "" },
      isolateHome: true,
      nodeExecutable: this.#options.nodeExecutable,
      providerState: {
        continuationKey: "antigravity-verification",
        kind: "isolated",
        privateStateRoot: candidate.scratchDirectory,
        providerHomeDirectory: profile,
        store: { directory: profile, id: "antigravity-verification" },
      },
      runtime: candidate,
    });
    let failure: unknown;
    for (const protocolVersion of [1, 2] as const) {
      const owned = await startProtocol({
        launch: { ...launch, cwd: candidate.scratchDirectory },
        protocolVersion,
        signal,
      });
      try {
        return assertAntigravityRuntimeIdentity(
          await initializeProtocol(owned, protocolVersion, signal),
          candidate.version,
        );
      } catch (error) {
        failure = owned.error(error);
        // A release that answered but is the wrong one gets no second protocol.
        if (failure instanceof AntigravityIdentityError) break;
      } finally {
        await owned.close();
      }
    }
    signal.throwIfAborted();
    throw new Error(`Google's Antigravity ${candidate.version} could not start on this computer`, {
      cause: failure,
    });
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    const unavailable = antigravityUnavailableReason();
    if (unavailable) return { detail: unavailable, status: "unavailable" };
    const runtime = this.#requireRuntime();
    const config = AntigravityHarnessConfigSchema.parse(context.config);
    const source = antigravitySource(context.sourceId);
    if (runtime.authMethods && !runtime.authMethods.includes(source.authMethod)) {
      return { detail: unsupportedSourceDetail(runtime, source), status: "unavailable" };
    }
    const apiKey = await apiKeyFile(context.providerState).read();
    const issue = sourceConfigurationIssue(context.sourceId, config, apiKey);
    if (issue) return this.#authenticationRequired(source, issue);

    const scratch = await this.#scratchDirectory(context.providerState, "probe");
    let sessionId: string | undefined;
    let owned: OwnedProtocol | undefined;
    try {
      await assertAntigravityHookBoundary(scratch, context.providerState.providerHomeDirectory);
      const launch = await prepareAntigravityLaunch({
        ...(apiKey ? { apiKey } : {}),
        authMethod: source.authMethod,
        baseEnvironment: context.environment,
        config,
        nodeExecutable: this.#options.nodeExecutable,
        providerState: context.providerState,
        runtime,
      });
      owned = await startProtocol({
        launch: { ...launch, cwd: scratch },
        protocolVersion: runtime.protocolVersion,
        signal: context.signal,
      });
      const initialized = await initializeProtocol(owned, runtime.protocolVersion, context.signal);
      const identity = assertAntigravityRuntimeIdentity(initialized, runtime.version);
      if (!identity.authMethods.includes(source.authMethod)) {
        return { detail: unsupportedSourceDetail(runtime, source), status: "unavailable" };
      }
      await owned.client.authenticate(source.authMethod, context.signal);
      const session = await owned.client.newSession(
        { additionalDirectories: [], cwd: scratch, mcpServers: [] },
        context.signal,
      );
      sessionId = session.sessionId;
      if (!isNativeAntigravitySessionId(sessionId)) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Antigravity returned an invalid session reference",
        });
      }
      const modelOption = session.configOptions.find(
        (option) => option.category === "model" || option.id === "model",
      );
      const configurations = new Map<string, readonly AcpSessionConfigOption[]>();
      if (modelOption?.type === "select") {
        for (const choice of modelOption.options ?? []) {
          configurations.set(
            choice.value,
            choice.value === modelOption.currentValue
              ? session.configOptions
              : await owned.client.setConfigOption(
                  session.sessionId,
                  { id: modelOption.id, type: "select", value: choice.value },
                  context.signal,
                ),
          );
        }
        if (typeof modelOption.currentValue === "string") {
          await owned.client.setConfigOption(
            session.sessionId,
            { id: modelOption.id, type: "select", value: modelOption.currentValue },
            context.signal,
          );
        }
      }
      const models = antigravityModelDescriptors(session.configOptions, configurations);
      await owned.client.closeSession(session.sessionId);
      const usage = await readAntigravityUsage({
        authMethod: source.authMethod,
        cliTokenPath: launch.profile.cliTokenPath,
        signal: context.signal,
        tokenPath: launch.profile.tokenPath,
      }).catch(() => undefined);
      return {
        connections: [
          {
            authKind: source.authKind,
            connectionSlot: primaryConnectionSlot,
            label: source.label,
            logoutSupported: source.authMethod === "agent-platform" ? apiKey !== undefined : true,
            status: "connected",
            ...(usage ? { usage } : {}),
          },
        ],
        models,
        setupMethods: setupMethods(context.sourceId),
        workerEligibility: workerEligibility(source.authKind),
        status: "ready",
      };
    } catch (error) {
      const failure = owned?.error(error) ?? error;
      if (isAntigravityAuthenticationRequired(failure) || looksLikeAuthenticationFailure(failure)) {
        return this.#authenticationRequired(source, `Sign in to ${source.label} to continue`);
      }
      context.signal.throwIfAborted();
      // A removed or altered install is reinstalled rather than reported forever.
      const active = await readActiveAntigravityRuntime({
        cacheDirectory: this.#options.runtimeCacheDirectory,
      }).catch(() => undefined);
      if (!active) {
        return {
          detail: "The Antigravity runtime needs repair",
          retryPreparation: true,
          status: "unavailable",
        };
      }
      throw classifyError(failure);
    } finally {
      await owned?.close();
      await removeTemporaryAntigravitySession({
        cwd: scratch,
        profileDirectory: context.providerState.providerHomeDirectory!,
        sessionId,
      });
      await rm(scratch, { force: true, recursive: true });
    }
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    if (selection.connectionSlot && selection.connectionSlot !== primaryConnectionSlot) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Antigravity connection" });
    }
    const source = antigravitySource(context.sourceId);
    if (selection.methodId !== source.authMethod) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Unknown Antigravity setup method",
      });
    }
    const runtime = this.#runtime;
    if (runtime?.authMethods && !runtime.authMethods.includes(source.authMethod)) {
      throw new OpensteerError({
        code: "harness_error",
        message: unsupportedSourceDetail(runtime, source),
      });
    }
    if (source.authMethod === "oauth-personal" || source.authMethod === "oauth-business") {
      return this.#browserAuthentication(context, source.authMethod);
    }
    return secretInputAuthentication({
      cancelledDetail: "The API key was not entered",
      engineLabel: "Antigravity",
      inputLabel: source.authMethod === "gemini-api-key" ? "Gemini API key" : "API key",
      maximumLength: 16 * 1_024,
      requiredMessage: "API key is required",
      signal: context.signal,
      store: (value) => apiKeyFile(context.providerState).write(value),
      storeFailedDetail: "The API key could not be stored",
    });
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection = {},
  ): Promise<void> {
    if (selection.connectionSlot && selection.connectionSlot !== primaryConnectionSlot) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Antigravity connection" });
    }
    const source = antigravitySource(context.sourceId);
    if (source.authMethod === "gemini-api-key" || source.authMethod === "agent-platform") {
      await apiKeyFile(context.providerState).remove();
      return;
    }
    const runtime = this.#requireRuntime();
    const config = AntigravityHarnessConfigSchema.parse(context.config);
    const launch = await prepareAntigravityLaunch({
      authMethod: source.authMethod,
      baseEnvironment: context.environment,
      config,
      nodeExecutable: this.#options.nodeExecutable,
      providerState: context.providerState,
      runtime,
    });
    const owned = await startProtocol({
      launch: { ...launch, cwd: context.workingDirectory },
      protocolVersion: runtime.protocolVersion,
      signal: context.signal,
    });
    try {
      await initializeProtocol(owned, runtime.protocolVersion, context.signal);
      await owned.client.logout(context.signal);
    } catch (error) {
      throw classifyError(owned.error(error));
    } finally {
      await owned.close();
    }
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    await this.logout(context);
    await apiKeyFile(context.providerState).remove();
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    return new AntigravityAdapter(
      context.instanceId,
      AntigravityHarnessConfigSchema.parse(context.config),
      antigravitySource(context.sourceId).authMethod,
      this.#options,
      this.#requireRuntime(),
      () => this.#runtime,
    );
  }

  #authenticationRequired(
    source: ReturnType<typeof antigravitySource>,
    detail: string,
  ): HarnessInspectionResult {
    return {
      connections: [
        {
          authKind: source.authKind,
          connectionSlot: primaryConnectionSlot,
          label: source.label,
          logoutSupported: true,
          status: "authentication-required",
        },
      ],
      detail,
      setupMethods: setupMethods(source.sourceId),
      status: "authentication-required",
    };
  }

  async #browserAuthentication(
    context: HarnessAuthenticationContext,
    authMethod: "oauth-business" | "oauth-personal",
  ): Promise<HarnessAuthenticationStart> {
    if (authMethod === "oauth-personal") {
      return this.#codeBrowserAuthentication(context);
    }
    return this.#loopbackBrowserAuthentication(context, authMethod);
  }

  /**
   * Antigravity 1.5 ignores `BROWSER` during ACP `authenticate` for personal
   * Google accounts. Running `antigravity acp ... --login` without a display
   * prints the Google OAuth URL on stdout and reads the pasted code or callback
   * URL from stdin, storing the token in the profile's `antigravity-oauth-token`.
   */
  async #codeBrowserAuthentication(
    context: HarnessAuthenticationContext,
  ): Promise<HarnessAuthenticationStart> {
    const runtime = this.#requireRuntime();
    const config = AntigravityHarnessConfigSchema.parse(context.config);
    const launch = await prepareAntigravityLaunch({
      authMethod: "oauth-personal",
      baseEnvironment: context.environment,
      config,
      nodeExecutable: this.#options.nodeExecutable,
      providerState: context.providerState,
      runtime,
    });
    const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...environment } = launch.environment;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([
      context.signal,
      lifetime.signal,
      AbortSignal.timeout(authenticationLifetimeMs),
    ]);
    const child = spawnSupervised({
      args: [...launch.args, "--login"],
      cwd: context.workingDirectory,
      environment,
      executable: launch.executable,
      output: "raw",
      signal,
    });
    const authorization = new Deferred<string>();
    let firstAuthorization: string | undefined;
    let settled = false;
    let submitted = false;
    let resolveResult!: (result: HarnessAuthenticationResult) => void;
    const result = new Promise<HarnessAuthenticationResult>((resolvePromise) => {
      resolveResult = resolvePromise;
    });
    const finish = async (outcome: HarnessAuthenticationResult) => {
      if (settled) return;
      settled = true;
      lifetime.abort(new Error("Antigravity sign-in finished"));
      await child.terminate().catch(() => undefined);
      await child.exited.catch(() => undefined);
      resolveResult(outcome);
    };
    const drainStderr = (async () => {
      for await (const _chunk of child.stderr) {
        // Deliberately discard stderr bytes.
      }
    })().catch(() => undefined);
    const readStdout = (async () => {
      let pending = "";
      for await (const chunk of child.stdout) {
        pending += chunk.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > 20_000) pending = "";
        for (const rawLine of lines) {
          if (rawLine.length > 20_000) continue;
          const line = rawLine.trim();
          if (!line.startsWith("https://accounts.google.com/")) continue;
          const parsed = parseAntigravityAuthorizationUrl(line, "code");
          if (firstAuthorization && firstAuthorization !== parsed.authorizationUrl) {
            throw new Error("Antigravity started more than one Google sign-in request");
          }
          firstAuthorization = parsed.authorizationUrl;
          authorization.resolve(parsed.authorizationUrl);
        }
      }
      const trailing = pending.trim();
      if (trailing.startsWith("https://accounts.google.com/")) {
        const parsed = parseAntigravityAuthorizationUrl(trailing, "code");
        if (!firstAuthorization) {
          firstAuthorization = parsed.authorizationUrl;
          authorization.resolve(parsed.authorizationUrl);
        }
      }
    })();
    const authentication = (async () => {
      try {
        await readStdout;
        await drainStderr;
        const exit = await child.exited;
        if (exit.code === 0 && exit.signal === null) {
          await finish({ status: "ready" });
        } else {
          await finish({ detail: "Google sign-in failed or was canceled", status: "failed" });
        }
      } catch {
        await finish({ detail: "Google sign-in failed or was canceled", status: "failed" });
      }
    })();
    const authorizationUrl = await Promise.race([
      authorization.promise,
      authentication.then(() => undefined),
    ]);
    if (!authorizationUrl) {
      await authentication;
      const outcome = await result;
      if (outcome.status === "ready") return { status: "ready" };
      throw new OpensteerError({ code: "harness_error", message: outcome.detail });
    }
    const pending = parseAntigravityAuthorizationUrl(authorizationUrl, "code");
    return {
      cancel: async () => finish({ detail: "Google sign-in was canceled", status: "failed" }),
      challenge: {
        authorizationUrl: pending.authorizationUrl,
        inputPrompt: "Paste the code or complete redirect URL from the Google sign-in page",
        kind: "browser-code",
      },
      result,
      status: "pending",
      submit: async (value) => {
        if (settled || submitted) {
          throw new OpensteerError({
            code: "conflict",
            message: "This sign-in is no longer pending",
          });
        }
        const response = validateAntigravityLoginResponse(pending, value);
        submitted = true;
        try {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            child.child.stdin.write(`${response}\n`, "utf8", (error) => {
              if (error) rejectWrite(error);
              else resolveWrite();
            });
          });
          child.child.stdin.end();
        } catch {
          await finish({ detail: "Could not deliver the sign-in response", status: "failed" });
        }
      },
    };
  }

  async #loopbackBrowserAuthentication(
    context: HarnessAuthenticationContext,
    authMethod: "oauth-business" | "oauth-personal",
  ): Promise<HarnessAuthenticationStart> {
    const runtime = this.#requireRuntime();
    const config = AntigravityHarnessConfigSchema.parse(context.config);
    const launch = await prepareAntigravityLaunch({
      authMethod,
      baseEnvironment: context.environment,
      config,
      nodeExecutable: this.#options.nodeExecutable,
      providerState: context.providerState,
      runtime,
    });
    const lifetime = new AbortController();
    const signal = AbortSignal.any([
      context.signal,
      lifetime.signal,
      AbortSignal.timeout(authenticationLifetimeMs),
    ]);
    const authorization = new Deferred<string>();
    let firstAuthorization: string | undefined;
    const acceptAuthorization = (value: string) => {
      const parsed = parseAntigravityAuthorizationUrl(value);
      if (firstAuthorization && firstAuthorization !== parsed.authorizationUrl) {
        lifetime.abort(new Error("Antigravity started more than one Google sign-in request"));
        return;
      }
      firstAuthorization = parsed.authorizationUrl;
      authorization.resolve(parsed.authorizationUrl);
    };
    const owned = await startProtocol({
      launch: { ...launch, cwd: context.workingDirectory },
      onAuthorizationUrl: acceptAuthorization,
      protocolVersion: runtime.protocolVersion,
      signal,
    });
    let submitted = false;
    let settled = false;
    let resolveResult!: (result: HarnessAuthenticationResult) => void;
    const result = new Promise<HarnessAuthenticationResult>((resolve) => {
      resolveResult = resolve;
    });
    const finish = async (outcome: HarnessAuthenticationResult) => {
      if (settled) return;
      settled = true;
      lifetime.abort(new Error("Antigravity sign-in finished"));
      await owned.close();
      resolveResult(outcome);
    };
    const authentication = (async () => {
      try {
        await initializeProtocol(owned, runtime.protocolVersion, signal);
        await owned.client.authenticate(authMethod, signal);
        await finish({ status: "ready" });
      } catch {
        await finish({ detail: "Google sign-in failed or was canceled", status: "failed" });
      }
    })();
    const authorizationUrl = await Promise.race([
      authorization.promise,
      authentication.then(() => undefined),
    ]);
    if (!authorizationUrl) {
      await authentication;
      const outcome = await result;
      if (outcome.status === "ready") return { status: "ready" };
      throw new OpensteerError({ code: "harness_error", message: outcome.detail });
    }
    const pending = parseAntigravityAuthorizationUrl(authorizationUrl);
    return {
      cancel: async () => finish({ detail: "Google sign-in was canceled", status: "failed" }),
      challenge: {
        authorizationUrl: pending.authorizationUrl,
        inputPrompt: "Paste the complete address from the browser after Google redirects",
        kind: "browser-code",
      },
      result,
      status: "pending",
      submit: async (value) => {
        if (settled || submitted) {
          throw new OpensteerError({
            code: "conflict",
            message: "This sign-in is no longer pending",
          });
        }
        const callback = validateAntigravityCallbackUrl(pending, value);
        submitted = true;
        try {
          await forwardAntigravityCallback(callback, signal);
        } catch {
          await finish({ detail: "Could not deliver the sign-in response", status: "failed" });
        }
      },
    };
  }

  #requireRuntime(): PreparedAntigravityRuntime {
    if (!this.#runtime) {
      throw new Error(
        antigravityUnavailableReason() ?? "Antigravity runtime has not been prepared",
      );
    }
    return this.#runtime;
  }

  async #scratchDirectory(providerState: HarnessProviderState, purpose: string): Promise<string> {
    await mkdir(providerState.privateStateRoot, { mode: 0o700, recursive: true });
    return mkdtemp(join(providerState.privateStateRoot, `antigravity-${purpose}-`));
  }
}

function looksLikeAuthenticationFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /sign.?in|authenticat|subscription_required|no browser is available|-32000/i.test(message);
}

class AntigravityAdapter implements HarnessAdapter {
  readonly capabilities: HarnessCapabilities;
  readonly instanceId: HarnessDriverCreateContext["instanceId"];
  readonly #adapter: AcpHarnessAdapter;
  readonly #authMethod: AntigravityAuthMethod;
  readonly #config: AntigravityHarnessConfig;
  readonly #latestRuntime: () => PreparedAntigravityRuntime | undefined;
  readonly #options: AntigravityHarnessDriverOptions;
  readonly #runtime: PreparedAntigravityRuntime;

  constructor(
    instanceId: HarnessDriverCreateContext["instanceId"],
    config: AntigravityHarnessConfig,
    authMethod: AntigravityAuthMethod,
    options: AntigravityHarnessDriverOptions,
    runtime: PreparedAntigravityRuntime,
    latestRuntime: () => PreparedAntigravityRuntime | undefined,
  ) {
    this.capabilities = antigravityCapabilitiesForProtocol(runtime.protocolVersion);
    this.instanceId = instanceId;
    this.#authMethod = authMethod;
    this.#config = config;
    this.#latestRuntime = latestRuntime;
    this.#options = options;
    this.#runtime = runtime;
    this.#adapter = new AcpHarnessAdapter(instanceId, {
      capabilities: this.capabilities,
      engineLabel: "Antigravity",
      hooks: {
        authenticationMethod: () => this.#authMethod,
        classifyError: classifyAntigravityAcpError,
        extractElicitationForm: extractAntigravityElicitationForm,
        extractPermissionQuestion: extractAntigravityPermissionQuestion,
        holdAssistant: {
          deadlineMs: 500,
          maxCharacters: 2_048,
          settle: settleAntigravityHeldAssistant,
        },
        normalizeUpdate: normalizeAntigravityUpdate,
        permissionChoices,
        permissionDisposition: antigravityPermissionDisposition,
        toolHoldsCompletion: antigravityToolHoldsCompletion,
        toolIdentity: antigravityToolIdentity,
        transformStdout: (stdout) => transformAntigravityStdout(stdout),
        watchPromptOutcome: async ({ context, providerSessionReference }) => {
          await assertAntigravityHookBoundary(
            context.workspacePath,
            context.providerState.providerHomeDirectory,
            context,
          );
          return watchAntigravityPromptOutcome(
            context.providerState.providerHomeDirectory,
            providerSessionReference,
          );
        },
      },
      launch: ({ context }) => this.#launch(context),
      policy: antigravitySessionPolicy(runtime.protocolVersion),
    });
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    assertEngineMayRun("antigravity", context);
    const session = await this.#adapter.startSession(context);
    this.#assertSessionReference(session.providerSessionReference);
    return session;
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    assertEngineMayRun("antigravity", context);
    this.#assertSessionReference(providerSessionReference);
    const session = await this.#adapter.resumeSession(providerSessionReference, context);
    this.#assertSessionReference(session.providerSessionReference);
    return session;
  }

  close(): Promise<void> {
    return this.#adapter.close();
  }

  #currentRuntime(): PreparedAntigravityRuntime {
    return antigravityLaunchRuntime(this.#runtime, this.#latestRuntime());
  }

  async #launch(context: HarnessSessionContext): Promise<HarnessProcessLaunch> {
    await assertAntigravityHookBoundary(
      context.workspacePath,
      context.providerState.providerHomeDirectory,
      context,
    );
    const apiKey = await apiKeyFile(context.providerState).read();
    const launch = await prepareAntigravityLaunch({
      ...(apiKey ? { apiKey } : {}),
      authMethod: this.#authMethod,
      baseEnvironment: context.environment,
      config: this.#config,
      isolateHome: isolateEngineHome(context),
      nodeExecutable: this.#options.nodeExecutable,
      providerState: context.providerState,
      runtime: this.#currentRuntime(),
    });
    return { ...launch, cwd: context.workspacePath };
  }

  #assertSessionReference(value: string): void {
    if (!isNativeAntigravitySessionId(value)) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Invalid Antigravity session reference",
      });
    }
  }

  async generateText(input: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    const { context } = input;
    return backgroundTextResult(input.signal, async () => {
      await mkdir(context.scratchDirectory, { mode: 0o700, recursive: true });
      const scratch = await mkdtemp(join(context.scratchDirectory, "antigravity-text-"));
      try {
        const workspace = join(scratch, "workspace");
        await mkdir(workspace, { mode: 0o700 });
        const apiKey = await apiKeyFile(context.providerState).read();
        const runtime = this.#currentRuntime();
        await assertAntigravityHookBoundary(workspace, join(scratch, "home"));
        const base = await prepareAntigravityTitleLaunch({
          ...(apiKey ? { apiKey } : {}),
          authMethod: this.#authMethod,
          baseEnvironment: context.environment,
          config: this.#config,
          directory: scratch,
          nodeExecutable: this.#options.nodeExecutable,
          providerState: context.providerState,
          runtime,
        });
        const launch: HarnessProcessLaunch = context.wrapProcessLaunch({ ...base, cwd: workspace });
        const generated = await generateContainedAcpTitle({
          authenticationMethod: this.#authMethod,
          clientInfo: antigravityClientInfo,
          initializeDeadlineMs,
          launch,
          modeId: "default",
          onSessionId: (value) => {
            this.#assertSessionReference(value);
          },
          prompt: input.prompt,
          modelId: input.modelSelection.nativeModelId ?? input.modelSelection.modelId,
          protocolVersion: runtime.protocolVersion,
          sessionMetadata: { antigravity: { enabledTools: [] } },
          signal: input.signal,
          transformStdout: (stdout) => transformAntigravityStdout(stdout),
        });
        if ((await readdir(workspace)).length > 0) {
          throw new Error("Antigravity wrote workspace files while naming the Thread");
        }
        return generated.text;
      } finally {
        await rm(scratch, { force: true, recursive: true });
      }
    });
  }
}
