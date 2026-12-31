import {
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  canonicalModelReference,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  modelDisplayName,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  Deferred,
  backgroundTextFailure,
  backgroundTextResult,
  createProviderProtocolLogger,
  createStderrTailCollector,
  profileHarnessProviderStoreScope,
  providerSecretFile,
  reasoningEffortLabel,
  secretInputAuthentication,
  spawnSupervised,
  waitForStderrTail,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLog,
  type HarnessLogoutSelection,
  type HarnessModelDescriptor,
  type HarnessProcessLaunch,
  type HarnessProviderState,
  type HarnessSession,
  type HarnessSessionContext,
  type ProviderProtocolLogger,
  type SupervisedProcess,
} from "@opensteer/harness";
import {
  AcpHarnessAdapter,
  closeAcpSessionBestEffort,
  AcpCommandCatalog,
  createAcpProtocolClient,
  normalizeAcpUpdate,
  type AcpErrorContext,
  type AcpHeldAssistantContext,
  type AcpHeldAssistantDecision,
  type AcpInspectionSnapshot,
  type AcpNormalizedUpdate,
  type AcpPermissionChoice,
  type AcpPermissionDisposition,
  type AcpPermissionRequest,
  type AcpProtocolClient,
  type AcpSessionConfigOption,
  type AcpSessionPolicy,
  type AcpSessionSnapshot,
  type CreateAcpProtocolClientOptions,
} from "@opensteer/harness-acp";
import { isRecord } from "@opensteer/shared/isRecord";
import { engineDiagnosticSecrets, networkCredentialSecrets } from "@opensteer/shared/safeMessage";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AntigravityHarnessConfigSchema,
  antigravitySource,
  antigravitySourceIds,
  antigravitySources,
  type AntigravityAuthMethod,
  type AntigravityHarnessConfig,
} from "./config.js";
import { prepareAntigravityLaunch, prepareAntigravityTitleLaunch } from "./environment.js";
import {
  forwardAntigravityCallback,
  parseAntigravityAuthorizationUrl,
  validateAntigravityCallbackUrl,
  validateAntigravityLoginResponse,
} from "./oauth.js";
import {
  authenticationRequired,
  createAntigravityStderrConsumer,
  filterAntigravityStderrTail,
  isAntigravityAuthenticationRequired,
  transformAntigravityStdout,
} from "./output.js";
import {
  antigravitySessionMetadata,
  filterDuplicateProfileMcpServers,
  readAntigravityProfileMcpNames,
  waitForAntigravityProfileMcpServers,
} from "./profile-mcp.js";
import {
  antigravityChildToolSessionId,
  createAntigravityProtocolSession,
  createAntigravityReadRepair,
  isAntigravityCancelledToolCall,
  type AntigravityProtocolSession,
  type AntigravityReadRepair,
} from "./protocol.js";
import {
  extractAntigravityElicitationForm,
  extractAntigravityPermissionQuestion,
} from "./questions.js";
import {
  antigravityTarget,
  antigravityUnavailableReason,
  isCompatibleAntigravityVersion,
} from "./release.js";
import {
  antigravityUpdateIntervalMs,
  prepareAntigravityRuntime,
  readActiveAntigravityRuntime,
  type AntigravityRuntimeCandidate,
  type AntigravityRuntimeIdentity,
  type PreparedAntigravityRuntime,
} from "./runtime.js";
import {
  antigravitySessionBelongsToOtherWorkspace,
  isNativeAntigravitySessionId,
  removeTemporaryAntigravitySession,
} from "./session-files.js";
import {
  antigravityToolHoldsCompletion,
  antigravityToolIdentity,
  isAntigravityOpensteerMcpRequest,
} from "./tool-identity.js";
import {
  brokenAntigravitySessionError,
  classifyAntigravityErrorText,
  createAntigravityTurnOutcomeTracker,
  extractAntigravityApiDetails,
  invalidThinkingSignaturePattern,
  parseAntigravityResetAt,
  sanitizeAntigravityFailureMessage,
} from "./turn-outcome.js";
import { readAntigravityAccountLabel, readAntigravityUsage } from "./usage.js";

const initializeDeadlineMs = 20_000;
const inactivityTimeoutMs = 15 * 60_000;
const authenticationLifetimeMs = 5 * 60_000;
const maxTextGenerationOutputChars = 128_000;
const primaryConnectionSlot = "primary";
const antigravityClientInfo = { name: "opensteer", version: "0.0.0" } as const;

export const antigravityLegacyModelSuffixes = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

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
  // `agy` loads the Workspace's `AGENTS.md`, `GEMINI.md` and `.agents/rules` as rules.
  readsWorkingFolderInstructions: true,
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
  waitForStderrTail(timeoutMs?: number): Promise<string>;
}

function environmentSecrets(environment: Readonly<Record<string, string>>): readonly string[] {
  return [
    ...new Set([
      ...networkCredentialSecrets(environment),
      ...engineDiagnosticSecrets(environment, 4),
    ]),
  ];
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
  readonly catalog?: AcpCommandCatalog;
  readonly launch: HarnessProcessLaunch;
  readonly onAuthorizationUrl?: (url: string) => Promise<void> | void;
  readonly protocolLogDirectory?: string;
  readonly protocolVersion: 1 | 2;
  readonly sessionKey?: string;
  readonly signal: AbortSignal;
}): Promise<OwnedProtocol> {
  const lifetime = new AbortController();
  const combined = AbortSignal.any([input.signal, lifetime.signal]);
  const secrets = environmentSecrets(input.launch.environment);
  const protocolLogger = createProviderProtocolLogger({
    directory: input.protocolLogDirectory,
    driver: "antigravity",
    secrets,
    sessionKey: input.sessionKey ?? "probe",
  });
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
      update: input.catalog?.update ?? (() => undefined),
    },
    process,
    protocolLogger,
    stdout: transformAntigravityStdout(process.stdout, input.onAuthorizationUrl),
    version: input.protocolVersion,
  });
  const stderrConsumer = createAntigravityStderrConsumer(process.stderr, {
    ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
    onError: (error) => {
      stderrError = error;
      client.close(error);
      lifetime.abort(error);
    },
    protocolLogger,
    secrets,
  });
  const stderrDone = stderrConsumer.done.catch((error: unknown) => {
    stderrError ??= error;
    client.close(error);
    lifetime.abort(error);
  });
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
      await stderrDone;
      await protocolLogger.close().catch(() => undefined);
    },
    error: (error) => stderrError ?? error,
    waitForStderrTail: async (timeoutMs = 250) =>
      filterAntigravityStderrTail(await stderrConsumer.waitForTail(timeoutMs)),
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
  return isRecord(value) ? value : undefined;
}

/** The runtime answered ACP, but is not a release Opensteer may run. */
class AntigravityIdentityError extends Error {}

/**
 * Verifies Google's Antigravity ACP server identity using semver compatibility
 * (`reported >= expectedVersion` and `>= antigravityMinimumVersion`), so minor
 * updates never brick Opensteer while downgrades and spoofed binaries still fail.
 */
export function assertAntigravityRuntimeIdentity(
  inspection: AcpInspectionSnapshot,
  expectedVersion: string,
): AntigravityRuntimeIdentity {
  if (
    inspection.agentInfo?.name !== "Antigravity ACP Server" ||
    !isCompatibleAntigravityVersion(inspection.agentInfo.version, expectedVersion) ||
    (inspection.protocolVersion !== 1 && inspection.protocolVersion !== 2)
  ) {
    throw new AntigravityIdentityError(
      `The Antigravity runtime did not identify as Google's Antigravity ${expectedVersion} or newer`,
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

/**
 * Remaps Opensteer access modes and legacy Antigravity mode IDs (`yolo`, `auto_edit`)
 * to valid Antigravity 1.5 session modes (`"default"` or `"auto"` when advertised).
 */
export function resolveAntigravitySessionMode(
  mode: ThreadAccessMode | string,
  availableModes?: readonly { readonly id: string }[],
): string {
  if (mode === "auto") {
    if (availableModes === undefined) return "auto";
    return availableModes.some((entry) => entry.id === "auto") ? "auto" : "default";
  }
  if (
    mode === "yolo" ||
    mode === "auto_edit" ||
    mode === "full-access" ||
    mode === "auto-accept-edits" ||
    mode === "approval-required"
  ) {
    return "default";
  }
  return mode;
}

/** Finds the longest offered model family prefix matching a legacy suffixed model ID. */
export function legacyAntigravityFamily(
  offered: readonly string[],
  requested: string,
): string | undefined {
  return offered
    .filter((candidate) => requested.startsWith(`${candidate}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

function isInvalidParamsRpcError(error: unknown): boolean {
  return isRecord(error) && error.code === -32602;
}

/**
 * Applies Antigravity session mode, model, and thinking-level configuration cleanly:
 * - Remaps legacy `yolo`/`auto_edit` modes to `"default"` and falls back from `"auto"` if unadvertised
 * - Skips no-op `setConfigOption(model)` calls when Antigravity is already on the requested model
 * - Handles `"antigravity-default"` and legacy model-family suffixes cleanly
 * - Treats stale or `-32602`-rejected `thought_level` values as soft warnings instead of failing the turn
 */
export async function configureAntigravitySession(
  client: Pick<AcpProtocolClient, "setConfigOption" | "setMode" | "setModel">,
  snapshot: AcpSessionSnapshot,
  context: Pick<HarnessSessionContext, "accessMode" | "modelSelection">,
  signal: AbortSignal,
  options?: {
    readonly log?: HarnessLog;
    readonly protocolLogger?: ProviderProtocolLogger;
  },
): Promise<void> {
  const sessionId = snapshot.sessionId;
  const targetMode = resolveAntigravitySessionMode(
    context.accessMode,
    snapshot.modes?.availableModes,
  );
  if (
    snapshot.modes?.availableModes.some((mode) => mode.id === targetMode) &&
    snapshot.modes.currentModeId !== targetMode
  ) {
    await client.setMode(sessionId, targetMode, signal);
  }

  const selection = context.modelSelection;
  const requestedModelId = (selection.nativeModelId ?? selection.modelId).trim();
  const modelOption = snapshot.configOptions.find(
    (option) => (option.category === "model" || option.id === "model") && option.type === "select",
  );

  let configured = snapshot.configOptions;
  if (modelOption) {
    if (requestedModelId.length > 0 && requestedModelId !== "antigravity-default") {
      const offered = (modelOption.options ?? []).map((entry) => entry.value);
      const directMatch = offered.includes(requestedModelId);
      const familyMatch = directMatch
        ? undefined
        : legacyAntigravityFamily(offered, requestedModelId);
      const legacySuffixMatch =
        directMatch || familyMatch !== undefined
          ? undefined
          : antigravityLegacyModelSuffixes.find((suffix) =>
              offered.some((entry) => requestedModelId === `${entry}-${suffix}`),
            );
      if (!directMatch && familyMatch === undefined && legacySuffixMatch === undefined) {
        throw new OpensteerError({
          code: "bad_request",
          message: `Antigravity does not offer model ${requestedModelId} in this session`,
        });
      }
      if (directMatch) {
        if (modelOption.currentValue !== requestedModelId) {
          configured = await client.setConfigOption(
            sessionId,
            { id: modelOption.id, type: "select", value: requestedModelId },
            signal,
          );
        }
      } else if (modelOption.currentValue !== requestedModelId) {
        try {
          configured = await client.setConfigOption(
            sessionId,
            { id: modelOption.id, type: "select", value: requestedModelId },
            signal,
          );
        } catch (error) {
          if (signal.aborted || !isInvalidParamsRpcError(error) || familyMatch === undefined) {
            throw error;
          }
          if (modelOption.currentValue !== familyMatch) {
            configured = await client.setConfigOption(
              sessionId,
              { id: modelOption.id, type: "select", value: familyMatch },
              signal,
            );
          }
        }
      }
    }
  } else if (
    requestedModelId.length > 0 &&
    requestedModelId !== "antigravity-default" &&
    requestedModelId !== snapshot.legacyModels?.currentModelId
  ) {
    await client.setModel(sessionId, requestedModelId, undefined, signal);
  }

  const effort = selection.options.effort;
  if (typeof effort === "string" && effort.trim().length > 0) {
    const effortOption = configured.find(
      (option) => option.category === "thought_level" && option.type === "select",
    );
    if (!effortOption || !effortOption.options?.some((entry) => entry.value === effort)) {
      options?.log?.(
        "warn",
        "Antigravity model does not offer the saved thinking level; continuing with model default",
        { effort, modelId: requestedModelId },
      );
      options?.protocolLogger?.logMeta("antigravity.thought_level.unavailable", {
        effort,
        modelId: requestedModelId,
      });
      return;
    }
    if (effortOption.currentValue !== effort) {
      try {
        await client.setConfigOption(
          sessionId,
          { id: effortOption.id, type: "select", value: effort },
          signal,
        );
      } catch (error) {
        if (!signal.aborted && isInvalidParamsRpcError(error)) {
          options?.log?.(
            "warn",
            "Antigravity rejected the saved thinking level (-32602); continuing with model default",
            { effort, optionId: effortOption.id },
          );
          options?.protocolLogger?.logMeta("antigravity.thought_level.rejected", {
            code: -32602,
            effort,
            optionId: effortOption.id,
          });
          return;
        }
        throw error;
      }
    }
  }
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
 * permission requests from Opensteer's `accessMode` (plus verified Opensteer
 * MCP calls like `Run mcp_opensteer_<tool>?`) keeps permissions faithful
 * without requiring unsupported server modes.
 */
export function antigravityPermissionDisposition(
  request: AcpPermissionRequest,
  context: Pick<HarnessSessionContext, "accessMode" | "workspacePath" | "writableRoots"> &
    Partial<Pick<HarnessSessionContext, "agentTools">>,
): AcpPermissionDisposition {
  if (extractAntigravityPermissionQuestion(request) !== undefined) return "ask";
  if (isAntigravityOpensteerMcpRequest(request, context)) return "allow";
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

function permissionChoices(request: AcpPermissionRequest): readonly AcpPermissionChoice[] {
  return request.options.map((option) => {
    const kind = option.kind.toLowerCase();
    return {
      ...(option.description ? { description: option.description } : {}),
      hint:
        kind === "allow_always"
          ? ("allow-for-run" as const)
          : kind.includes("allow")
            ? ("allow-once" as const)
            : kind.includes("cancel")
              ? ("cancel" as const)
              : ("reject-once" as const),
      label: option.label,
      optionId: option.id,
    };
  });
}

function extractRawErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const rawData = (error as { readonly data?: unknown }).data;
    const data = isRecord(rawData) ? rawData : undefined;
    const dataMessage =
      typeof data?.details === "string"
        ? data.details
        : typeof data?.message === "string"
          ? data.message
          : undefined;
    if (dataMessage && !error.message.includes(dataMessage)) {
      return `${error.message}: ${dataMessage}`;
    }
    return error.message;
  }
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return "";
}

function classifyError(error: unknown, stderrTail = ""): OpensteerError {
  if (error instanceof OpensteerError) return error;
  const rawMessage = extractRawErrorDetail(error).trim();
  const cleanStderr = stderrTail.trim();
  const combined =
    cleanStderr && !rawMessage.includes(cleanStderr)
      ? [rawMessage, cleanStderr].filter(Boolean).join("\n")
      : rawMessage;

  if (combined) {
    const classified = classifyAntigravityErrorText(combined);
    if (classified) return classified;
  }

  if (invalidThinkingSignaturePattern.test(combined)) {
    return brokenAntigravitySessionError();
  }
  if (/quota|rate.?limit|resource.?exhausted/iu.test(combined)) {
    const resetAt = parseAntigravityResetAt(combined);
    const base = rawMessage
      ? `Antigravity usage limit reached: ${sanitizeAntigravityFailureMessage(rawMessage)}`
      : "This Google account has reached its Antigravity usage limit";
    const message = resetAt && !base.includes(resetAt) ? `${base} (resets at ${resetAt})` : base;
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      ...(resetAt ? { details: { usageLimitResetAt: resetAt } } : {}),
      message,
      retryable: true,
    });
  }
  if (
    looksLikeAuthenticationFailure(error) ||
    (cleanStderr && looksLikeAuthenticationFailure(cleanStderr))
  ) {
    return authenticationRequired();
  }
  const preserved = rawMessage
    ? cleanStderr && !rawMessage.includes(cleanStderr)
      ? `${sanitizeAntigravityFailureMessage(rawMessage)}: ${sanitizeAntigravityFailureMessage(cleanStderr)}`
      : sanitizeAntigravityFailureMessage(rawMessage)
    : cleanStderr
      ? sanitizeAntigravityFailureMessage(cleanStderr)
      : "";
  return new OpensteerError({
    code: "harness_error",
    message: preserved || "Antigravity could not continue",
  });
}

/**
 * Stateless convenience export normalizing a single Antigravity update frame.
 * Full live sessions use `createAntigravityProtocolSession()` for stateful
 * tracking of `update_steps`, execute `exitCode` promotion, and subagents.
 */
export function normalizeAntigravityUpdate(
  update: unknown,
  sessionId?: string,
): readonly AcpNormalizedUpdate[] {
  return createAntigravityProtocolSession().normalizeUpdate(update, sessionId);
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
    // Do not fold unattributed or foreign-session stderr into this prompt's RPC error.
    return classifyError(error);
  }
  return classifyError(error, context.stderrTail);
}

interface AntigravityTurnFailure {
  readonly details?: string;
  readonly grpcStatus?: string;
  readonly httpStatus?: number;
  readonly message?: string;
  readonly rawText: string;
  readonly sessionId: string;
}

function antigravityTurnFailure(
  sessionId: string,
  diagnostics: readonly string[],
): AntigravityTurnFailure {
  const stderr = diagnostics.join("\n");
  const providerFailures = [
    ...stderr.matchAll(
      /Error\s+(\d{3}),\s*Message:\s*((?:(?!,\s*Status:\s*|Error\s+\d{3},\s*Message:).)+),\s*Status:\s*([A-Z_]+)/gu,
    ),
  ];
  const provider = providerFailures.at(-1);
  const details =
    provider !== undefined && provider.index !== undefined
      ? extractAntigravityApiDetails(stderr, provider.index + provider[0].length)
      : undefined;
  const system = [...stderr.matchAll(/System step error \(HTTP (\d{3})\)/gu)].at(-1);
  const statuses = [...stderr.matchAll(/\bStatus:\s*([A-Z_]+)/gu)];
  const systemMessages = [...stderr.matchAll(/System step error \(HTTP \d{3}\):\s*([^\r\n]+)/gu)];
  const grpcStatus = provider?.[3] ?? statuses.at(-1)?.[1];
  const httpStatus = provider?.[1] ?? system?.[1];
  const message = (provider?.[2] ?? systemMessages.at(-1)?.[1])?.trim();
  return {
    ...(details ? { details } : {}),
    ...(grpcStatus ? { grpcStatus } : {}),
    ...(httpStatus ? { httpStatus: Number(httpStatus) } : {}),
    ...(message ? { message } : {}),
    rawText: stderr,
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
  const classified = classifyAntigravityErrorText(failure.rawText);
  if (classified) return classified;

  if (failure.message && invalidThinkingSignaturePattern.test(failure.message)) {
    return brokenAntigravitySessionError();
  }
  const status = failure.grpcStatus;
  if (failure.httpStatus === 402 || failure.httpStatus === 429 || status === "RESOURCE_EXHAUSTED") {
    const detail = failure.message ? `: ${sanitizeAntigravityFailureMessage(failure.message)}` : "";
    const resetAt = parseAntigravityResetAt(failure.rawText);
    const base = `Antigravity usage limit reached${detail}`;
    const message = resetAt && !base.includes(resetAt) ? `${base} (resets at ${resetAt})` : base;
    return new OpensteerError({
      code: harnessUsageLimitFailureCode,
      ...(resetAt ? { details: { usageLimitResetAt: resetAt } } : {}),
      message,
      retryable: failure.httpStatus !== 402,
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
  const cleanMessage = failure.message ? sanitizeAntigravityFailureMessage(failure.message) : "";
  const cleanDetails = failure.details ? sanitizeAntigravityFailureMessage(failure.details) : "";
  const combined =
    cleanMessage && cleanDetails && !cleanMessage.includes(cleanDetails)
      ? `${cleanMessage} (Details: ${cleanDetails})`
      : cleanMessage || cleanDetails;
  return new OpensteerError({
    code: "harness_error",
    message: combined || "Antigravity could not continue",
    retryable: failure.httpStatus !== undefined && failure.httpStatus >= 500,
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

export function antigravitySessionPolicy(
  protocolVersion: 1 | 2,
  options?: { readonly log?: HarnessLog; readonly protocolLogger?: ProviderProtocolLogger },
): AcpSessionPolicy {
  return {
    acceptsUnadvertisedHttpMcp: true,
    accessModeIds: {
      "approval-required": "default",
      "auto-accept-edits": "default",
      auto: "auto",
      "full-access": "default",
    },
    clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
    clientInfo: antigravityClientInfo,
    eagerAuthentication: true,
    inactivityTimeoutMs,
    initializeDeadlineMs,
    model: {
      configure: (client, snapshot, context, signal) =>
        configureAntigravitySession(client, snapshot, context, signal, options),
      type: "discovered",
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
        sessionKey: "verify",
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
      const launch = await prepareAntigravityLaunch({
        ...(apiKey ? { apiKey } : {}),
        authMethod: source.authMethod,
        baseEnvironment: context.environment,
        config,
        nodeExecutable: this.#options.nodeExecutable,
        providerState: context.providerState,
        runtime,
      });
      const catalog = new AcpCommandCatalog();
      owned = await startProtocol({
        catalog,
        launch: { ...launch, cwd: scratch },
        protocolVersion: runtime.protocolVersion,
        sessionKey: "inspect",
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
        let activeModel = modelOption.currentValue;
        for (const choice of modelOption.options ?? []) {
          if (choice.value === activeModel) {
            configurations.set(choice.value, session.configOptions);
          } else {
            const next = await owned.client.setConfigOption(
              session.sessionId,
              { id: modelOption.id, type: "select", value: choice.value },
              context.signal,
            );
            activeModel = choice.value;
            configurations.set(choice.value, next);
          }
        }
        if (
          typeof modelOption.currentValue === "string" &&
          activeModel !== modelOption.currentValue
        ) {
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
      const accountLabel = source.authMethod.startsWith("oauth-")
        ? await readAntigravityAccountLabel(launch.profile.cliTokenPath)
        : undefined;
      return {
        commands: catalog.get(sessionId),
        connections: [
          {
            ...(accountLabel ? { accountLabel } : {}),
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
        status: "ready",
      };
    } catch (error) {
      const failure = owned?.error(error) ?? error;
      const stderrTail = (await owned?.waitForStderrTail().catch(() => "")) ?? "";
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
      throw classifyError(failure, stderrTail);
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
      sessionKey: "logout",
      signal: context.signal,
    });
    try {
      await initializeProtocol(owned, runtime.protocolVersion, context.signal);
      await owned.client.logout(context.signal);
    } catch (error) {
      const stderrTail = await owned.waitForStderrTail().catch(() => "");
      throw classifyError(owned.error(error), stderrTail);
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
      context.log,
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
    const stderrCollector = createStderrTailCollector(child.stderr, {
      secrets: environmentSecrets(environment),
    });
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
        const exit = await child.exited;
        const tail = filterAntigravityStderrTail(await waitForStderrTail(stderrCollector));
        if (exit.code === 0 && exit.signal === null) {
          await finish({ status: "ready" });
        } else {
          const detail = tail
            ? `Google sign-in failed or was canceled: ${sanitizeAntigravityFailureMessage(tail)}`
            : "Google sign-in failed or was canceled";
          await finish({ detail, status: "failed" });
        }
      } catch {
        const tail = filterAntigravityStderrTail(await waitForStderrTail(stderrCollector));
        const detail = tail
          ? `Google sign-in failed or was canceled: ${sanitizeAntigravityFailureMessage(tail)}`
          : "Google sign-in failed or was canceled";
        await finish({ detail, status: "failed" });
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
      sessionKey: `auth-${authMethod}`,
      signal,
    });
    let submitted = false;
    let settled = false;
    let resolveResult!: (result: HarnessAuthenticationResult) => void;
    const result = new Promise<HarnessAuthenticationResult>((resolvePromise) => {
      resolveResult = resolvePromise;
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
        const tail = await owned.waitForStderrTail().catch(() => "");
        const detail = tail
          ? `Google sign-in failed or was canceled: ${sanitizeAntigravityFailureMessage(tail)}`
          : "Google sign-in failed or was canceled";
        await finish({ detail, status: "failed" });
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
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : extractRawErrorDetail(error);
  return /sign.?in|authenticat|subscription_required|no browser is available|-32000/iu.test(
    message,
  );
}

interface AntigravitySessionRuntimeState {
  readonly profileDirectory: string | undefined;
  readonly profileMcpLogFile: string | undefined;
  readonly profileMcpNames: readonly string[];
  readonly protocolSession: AntigravityProtocolSession;
  readonly readRepair: AntigravityReadRepair;
}

/**
 * Wraps the ACP protocol client with Antigravity-specific invariants:
 * - `client_view_file` read-repair across `fs/read_text_file` and `session/update`
 * - Profile MCP deduplication on `session/new` & `session/resume`
 * - `GetMcpServerStates` readiness wait before the first `session/prompt` (abortable via `cancel`)
 * - Gating `additionalDirectories` when empty or unadvertised
 * - Guarding `setMode` against legacy `yolo`/`auto_edit` mode IDs
 */
export function createAntigravityProtocolClientWrapper(
  clientOptions: CreateAcpProtocolClientOptions,
  sessionState: {
    readonly fetch?: typeof fetch;
    readonly profileDirectory: string | undefined;
    readonly profileMcpLogFile: string | undefined;
    readonly profileMcpNames: readonly string[];
    readonly readRepair: AntigravityReadRepair;
  },
  baseCreateClient: typeof createAcpProtocolClient = createAcpProtocolClient,
): AcpProtocolClient {
  const { readRepair } = sessionState;
  const logger = clientOptions.protocolLogger;
  const innerHandlers = clientOptions.handlers;

  const wrappedClient = baseCreateClient({
    ...clientOptions,
    handlers: {
      ...innerHandlers,
      readTextFile: async (filePath, line, limit) => {
        try {
          const content = await innerHandlers.readTextFile(filePath, line, limit);
          const repaired = readRepair.attempted(filePath, true);
          if (
            repaired !== undefined &&
            antigravityChildToolSessionId(repaired.toolCallId, repaired.sessionId) === undefined
          ) {
            logger?.logMeta("antigravity.read_repair.completed", repaired);
            innerHandlers.update(repaired.sessionId, {
              sessionUpdate: "tool_call_update",
              status: "completed",
              toolCallId: repaired.toolCallId,
            });
          }
          return content;
        } catch (error) {
          readRepair.attempted(filePath, false);
          throw error;
        }
      },
      update: (sessionId, update) => {
        const repaired = readRepair.repair(sessionId, update);
        innerHandlers.update(sessionId, repaired);
      },
    },
  });

  let supportsAdditionalDirectories = false;
  let profileMcpReady =
    sessionState.profileMcpNames.length === 0 || !sessionState.profileMcpLogFile;
  let profileMcpWaitController: AbortController | undefined;
  let cancelGeneration = 0;

  const sanitizeEnvironment = (
    environment: Parameters<AcpProtocolClient["newSession"]>[0],
  ): Parameters<AcpProtocolClient["newSession"]>[0] => {
    const deduplicated = filterDuplicateProfileMcpServers(
      environment.mcpServers,
      sessionState.profileMcpNames,
    );
    if (deduplicated.length !== environment.mcpServers.length) {
      logger?.logMeta("antigravity.profile_mcp.dedup", {
        dropped: environment.mcpServers.length - deduplicated.length,
      });
    }
    return {
      ...environment,
      additionalDirectories: supportsAdditionalDirectories ? environment.additionalDirectories : [],
      mcpServers: deduplicated,
    };
  };

  return {
    get version() {
      return wrappedClient.version;
    },
    ...(wrappedClient.requestExtension
      ? {
          requestExtension: (method, params, signal) =>
            wrappedClient.requestExtension!(method, params, signal),
        }
      : {}),
    close: (error) => {
      profileMcpWaitController?.abort(error);
      wrappedClient.close(error);
    },
    initialize: async (initOptions) => {
      const inspection = await wrappedClient.initialize(initOptions);
      const sessionCaps = record(inspection.agentCapabilities.sessionCapabilities);
      supportsAdditionalDirectories = sessionCaps?.additionalDirectories != null;
      // Antigravity supports native image inputs; if an older/mock initialize
      // omits `promptCapabilities`, default `image: true` so `model.type === "discovered"`
      // never falsely rejects image attachments.
      if (
        inspection.protocolVersion === 1 &&
        !isRecord(inspection.agentCapabilities.promptCapabilities)
      ) {
        return {
          ...inspection,
          agentCapabilities: {
            ...inspection.agentCapabilities,
            promptCapabilities: { image: true },
          },
        };
      }
      return inspection;
    },
    authenticate: (methodId, signal, authOptions) =>
      wrappedClient.authenticate(methodId, signal, authOptions),
    logout: (signal) => wrappedClient.logout(signal),
    newSession: (environment, signal) =>
      wrappedClient.newSession(sanitizeEnvironment(environment), signal),
    resumeSession: (reference, environment, policy, signal) =>
      wrappedClient.resumeSession(reference, sanitizeEnvironment(environment), policy, signal),
    setMode: (sessionId, modeId, signal) =>
      wrappedClient.setMode(sessionId, resolveAntigravitySessionMode(modeId), signal),
    setModel: (sessionId, modelId, metadata, signal) =>
      wrappedClient.setModel(sessionId, modelId, metadata, signal),
    setConfigOption: (sessionId, option, signal) =>
      wrappedClient.setConfigOption(sessionId, option, signal),
    prompt: async (sessionId, blocks, signal, promptOptions) => {
      if (!profileMcpReady) {
        const generation = cancelGeneration;
        const controller = new AbortController();
        profileMcpWaitController = controller;
        try {
          await waitForAntigravityProfileMcpServers({
            expectedServerNames: sessionState.profileMcpNames,
            ...(sessionState.fetch ? { fetch: sessionState.fetch } : {}),
            logFile: sessionState.profileMcpLogFile,
            profileDirectory: sessionState.profileDirectory,
            signal: AbortSignal.any([signal, controller.signal]),
          });
        } finally {
          if (profileMcpWaitController === controller) profileMcpWaitController = undefined;
        }
        if (cancelGeneration !== generation || signal.aborted) {
          return { stopReason: "cancelled" };
        }
        profileMcpReady = true;
      }
      readRepair.reset();
      return wrappedClient.prompt(sessionId, blocks, signal, promptOptions);
    },
    cancel: async (sessionId, metadata) => {
      cancelGeneration += 1;
      profileMcpWaitController?.abort(new Error("Antigravity prompt cancelled"));
      return wrappedClient.cancel(sessionId, metadata);
    },
    closeSession: (sessionId) => wrappedClient.closeSession(sessionId),
  };
}

/** Allows empty scratch workspace or only Antigravity's own empty `.agents`/`.gemini` skills dirs. */
async function hasOnlyAntigravityRuntimeDirectories(workspace: string): Promise<boolean> {
  const root = await realpath(workspace);
  const allowed = new Set([
    join(root, ".agents"),
    join(root, ".agents", "skills"),
    join(root, ".gemini"),
    join(root, ".gemini", "skills"),
  ]);
  const queue = [root];
  for (const current of queue) {
    for (const name of await readdir(current)) {
      const candidate = join(current, name);
      if (!allowed.has(candidate)) return false;
      const details = await lstat(candidate);
      if (details.isSymbolicLink() || !details.isDirectory()) return false;
      if ((await realpath(candidate)) !== candidate) return false;
      queue.push(candidate);
    }
  }
  return true;
}

class AntigravityAdapter implements HarnessAdapter {
  readonly capabilities: HarnessCapabilities;
  readonly instanceId: HarnessDriverCreateContext["instanceId"];
  readonly #adapter: AcpHarnessAdapter;
  readonly #authMethod: AntigravityAuthMethod;
  readonly #config: AntigravityHarnessConfig;
  readonly #latestRuntime: () => PreparedAntigravityRuntime | undefined;
  readonly #log: HarnessLog | undefined;
  readonly #options: AntigravityHarnessDriverOptions;
  readonly #runtime: PreparedAntigravityRuntime;
  readonly #stateByContext = new WeakMap<HarnessSessionContext, AntigravitySessionRuntimeState>();
  readonly #stateByProcess = new WeakMap<SupervisedProcess, AntigravitySessionRuntimeState>();
  #pendingLaunchState: AntigravitySessionRuntimeState | undefined;

  constructor(
    instanceId: HarnessDriverCreateContext["instanceId"],
    config: AntigravityHarnessConfig,
    authMethod: AntigravityAuthMethod,
    options: AntigravityHarnessDriverOptions,
    runtime: PreparedAntigravityRuntime,
    latestRuntime: () => PreparedAntigravityRuntime | undefined,
    log?: HarnessLog,
  ) {
    this.capabilities = antigravityCapabilitiesForProtocol(runtime.protocolVersion);
    this.instanceId = instanceId;
    this.#authMethod = authMethod;
    this.#config = config;
    this.#latestRuntime = latestRuntime;
    this.#log = log;
    this.#options = options;
    this.#runtime = runtime;
    this.#adapter = new AcpHarnessAdapter(
      instanceId,
      {
        capabilities: this.capabilities,
        engineLabel: "Antigravity",
        forSession: async (context) => {
          const profileDirectory = context.providerState.providerHomeDirectory;
          const profileMcpNames = await readAntigravityProfileMcpNames(profileDirectory);
          const profileMcpLogFile =
            profileDirectory && profileMcpNames.length > 0
              ? join(
                  profileDirectory,
                  "antigravity-acp",
                  "log",
                  `acp-server-opensteer-${randomUUID()}.log`,
                )
              : undefined;
          const protocolSession = createAntigravityProtocolSession();
          const readRepair = createAntigravityReadRepair(context.workspacePath);
          const outcomeTracker = createAntigravityTurnOutcomeTracker();
          this.#stateByContext.set(context, {
            profileDirectory,
            profileMcpLogFile,
            profileMcpNames,
            protocolSession,
            readRepair,
          });
          return {
            hooks: {
              authenticationMethod: () => this.#authMethod,
              checkInactivityCompletion: (checkContext) =>
                outcomeTracker.checkInactivityCompletion(checkContext),
              classifyError: classifyAntigravityAcpError,
              extractElicitationForm: extractAntigravityElicitationForm,
              extractPermissionQuestion: extractAntigravityPermissionQuestion,
              holdAssistant: {
                deadlineMs: 500,
                maxCharacters: 2_048,
                settle: settleAntigravityHeldAssistant,
              },
              isCancelledToolCall: isAntigravityCancelledToolCall,
              normalizeUpdate: (update, sessionId) =>
                protocolSession.normalizeUpdate(update, sessionId),
              permissionChoices,
              permissionDisposition: antigravityPermissionDisposition,
              sessionMetadata: (inspection, servers) =>
                antigravitySessionMetadata(inspection, servers),
              toolHoldsCompletion: antigravityToolHoldsCompletion,
              toolIdentity: antigravityToolIdentity,
              toolUpdates: (call) => protocolSession.toolUpdates(call),
              transformStdout: (stdout) => transformAntigravityStdout(stdout),
              watchPromptOutcome: (watchContext) => outcomeTracker.watchPromptOutcome(watchContext),
            },
            policy: antigravitySessionPolicy(
              runtime.protocolVersion,
              this.#log ? { log: this.#log } : {},
            ),
          };
        },
        launch: ({ context }) => this.#launch(context),
      },
      {
        createClient: (clientOptions) => {
          const state = this.#stateByProcess.get(clientOptions.process);
          if (!state) return createAcpProtocolClient(clientOptions);
          return createAntigravityProtocolClientWrapper(clientOptions, {
            ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
            profileDirectory: state.profileDirectory,
            profileMcpLogFile: state.profileMcpLogFile,
            profileMcpNames: state.profileMcpNames,
            readRepair: state.readRepair,
          });
        },
        spawn: (launch) => {
          const state = this.#pendingLaunchState;
          this.#pendingLaunchState = undefined;
          const child = spawnSupervised(launch);
          if (state) this.#stateByProcess.set(child, state);
          return child;
        },
      },
    );
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    const session = await this.#adapter.startSession(context);
    this.#assertSessionReference(session.providerSessionReference);
    return session;
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    this.#assertSessionReference(providerSessionReference);
    const foreignWorkspace = await antigravitySessionBelongsToOtherWorkspace({
      cwd: context.workspacePath,
      profileDirectory: context.providerState.providerHomeDirectory,
      sessionId: providerSessionReference,
    });
    if (foreignWorkspace) {
      throw new OpensteerError({
        code: harnessSessionBrokenFailureCode,
        message:
          "The Antigravity session belongs to another workspace. Starting a fresh Antigravity session with this thread's context.",
        retryable: true,
      });
    }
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
    const state = this.#stateByContext.get(context);
    if (state?.profileMcpLogFile) {
      await mkdir(dirname(state.profileMcpLogFile), { mode: 0o700, recursive: true });
    }
    const apiKey = await apiKeyFile(context.providerState).read();
    const launch = await prepareAntigravityLaunch({
      ...(apiKey ? { apiKey } : {}),
      authMethod: this.#authMethod,
      baseEnvironment: context.environment,
      config: this.#config,
      ...(state?.profileMcpLogFile ? { logFile: state.profileMcpLogFile } : {}),
      nodeExecutable: this.#options.nodeExecutable,
      providerState: context.providerState,
      runtime: this.#currentRuntime(),
    });
    // Synchronous handoff to `dependencies.spawn` (no await between launch return and spawn).
    this.#pendingLaunchState = state;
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
      let sessionId: string | undefined;
      let titleProfileDirectory: string | undefined;
      try {
        const workspace = join(scratch, "workspace");
        await mkdir(workspace, { mode: 0o700 });
        const apiKey = await apiKeyFile(context.providerState).read();
        const runtime = this.#currentRuntime();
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
        titleProfileDirectory = base.profile.geminiHome;
        const launch: HarnessProcessLaunch = context.wrapProcessLaunch({ ...base, cwd: workspace });
        const generated = await this.#runContainedTextGeneration({
          launch,
          modelSelection: input.modelSelection,
          prompt: input.prompt,
          protocolVersion: runtime.protocolVersion,
          signal: input.signal,
        });
        sessionId = generated.sessionId;
        if (!(await hasOnlyAntigravityRuntimeDirectories(workspace))) {
          throw new Error("Antigravity wrote workspace files while generating text");
        }
        return generated.text;
      } finally {
        if (titleProfileDirectory && sessionId) {
          await removeTemporaryAntigravitySession({
            cwd: join(scratch, "workspace"),
            profileDirectory: titleProfileDirectory,
            sessionId,
          }).catch(() => undefined);
        }
        await rm(scratch, { force: true, recursive: true });
      }
    });
  }

  async #runContainedTextGeneration(input: {
    readonly launch: HarnessProcessLaunch;
    readonly modelSelection: HarnessGenerateTextInput["modelSelection"];
    readonly prompt: string;
    readonly protocolVersion: 1 | 2;
    readonly signal: AbortSignal;
  }): Promise<{ readonly sessionId: string; readonly text: string }> {
    input.signal.throwIfAborted();
    const lifetime = new AbortController();
    const onAbort = () =>
      lifetime.abort(input.signal.reason ?? new Error("Antigravity text generation cancelled"));
    input.signal.addEventListener("abort", onAbort, { once: true });
    const child = spawnSupervised({
      ...input.launch,
      output: "raw",
      signal: lifetime.signal,
    });
    let output = "";
    let attemptedTool = false;
    let providerFailure: string | undefined;
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: async () => {
          throw new OpensteerError({
            code: "forbidden",
            message: "Antigravity text generation cannot read files",
          });
        },
        update: (_sessionId, update) => {
          for (const normalized of normalizeAcpUpdate(update)) {
            if (normalized.kind === "assistant") {
              if (output.length + normalized.text.length > maxTextGenerationOutputChars) {
                lifetime.abort(new Error("Antigravity text generation output was too large"));
                return;
              }
              output += normalized.text;
            } else if (normalized.kind === "tool" || normalized.kind === "subagent") {
              attemptedTool = true;
            }
          }
        },
      },
      process: child,
      stdout: transformAntigravityStdout(child.stdout),
      version: input.protocolVersion,
    });
    const stderrCollector = createStderrTailCollector(child.stderr, {
      onLine: (line) => {
        if (
          /authentication required|not authenticated|unauthorized|not logged|sign.?in required|rate.?limit|quota|RESOURCE_EXHAUSTED|credits.*depleted|model.*(?:unavailable|not found)|refus|access denied|HTTP 40[1239]/iu.test(
            line,
          )
        ) {
          const classified = backgroundTextFailure(line);
          if (classified.failure !== "failed") {
            providerFailure ??= classified.failure;
            lifetime.abort(new Error(classified.failure));
          }
        }
      },
      secrets: environmentSecrets(input.launch.environment),
    });

    let sessionId: string | undefined;
    try {
      const inspection = await client.initialize({
        capabilities: { elicitation: false, fileSystem: "none", terminal: false },
        deadlineMs: initializeDeadlineMs,
        info: antigravityClientInfo,
        signal: lifetime.signal,
      });
      if (inspection.protocolVersion !== input.protocolVersion) {
        throw new OpensteerError({
          code: "harness_error",
          message: `Antigravity negotiated ACP ${inspection.protocolVersion}, expected ${input.protocolVersion}`,
        });
      }
      await client.authenticate(this.#authMethod, lifetime.signal);
      const session = await client.newSession(
        {
          additionalDirectories: [],
          cwd: input.launch.cwd,
          mcpServers: [],
          metadata: { antigravity: { enabledTools: [] } },
        },
        lifetime.signal,
      );
      sessionId = session.sessionId;
      this.#assertSessionReference(session.sessionId);
      await configureAntigravitySession(
        client,
        session,
        { accessMode: "approval-required", modelSelection: input.modelSelection },
        lifetime.signal,
        this.#log ? { log: this.#log } : {},
      );
      const promptResult = await client.prompt(
        session.sessionId,
        [{ type: "text", text: input.prompt }],
        lifetime.signal,
      );
      if (promptResult.stopReason === "cancelled") {
        throw new OpensteerError({
          code: "harness_error",
          message: "Antigravity text generation was cancelled",
        });
      }
      if (attemptedTool) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Antigravity attempted tool work during text generation",
        });
      }
      const text = output.trim();
      if (!text) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Antigravity returned empty text generation output",
        });
      }
      return { sessionId: session.sessionId, text };
    } catch (error) {
      if (providerFailure) throw new Error(providerFailure);
      const tail = await waitForStderrTail(stderrCollector);
      if (tail) {
        const classified = backgroundTextFailure(tail);
        if (classified.failure !== "failed") throw new Error(classified.failure);
      }
      throw error;
    } finally {
      if (sessionId && !input.signal.aborted) await closeAcpSessionBestEffort(client, sessionId);
      client.close();
      lifetime.abort(new Error("Antigravity text generation finished"));
      await child.terminate().catch(() => undefined);
      await child.exited.catch(() => undefined);
      await waitForStderrTail(stderrCollector).catch(() => "");
      input.signal.removeEventListener("abort", onAbort);
    }
  }
}
