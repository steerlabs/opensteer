import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir, platform as hostPlatform } from "node:os";
import { join } from "node:path";
import type {
  InteractionUpdate,
  McpServerConfig,
  ModelListItem,
  SDKImage,
  SDKUserMessage,
  SettingSource,
  ToolCall,
} from "@cursor/sdk";
import {
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  HarnessIdSchema,
  OpensteerError,
  ToolOutputSchema,
  backgroundLightModels,
  createId,
  harnessUsageLimitFailureCode,
  imageGenerationToolName,
  type HarnessInstanceId,
  type ModelSelection,
  type RequestId,
  type RequestResponse,
  type RunUsage,
  type ThreadAccessMode,
  type ToolIdentity,
} from "@opensteer/core";
import {
  Deferred,
  HarnessSessionRegistry,
  HarnessSteerDeliveryUnknownError,
  SubagentNodes,
  TurnPublisher,
  assertFreshProviderSessionContext,
  clampConnectionLabel,
  createProviderProtocolLogger,
  durableHistoryWindowNotice,
  harnessInputHeader,
  harnessTurnPreamble,
  slashInput,
  initialContinuationContextPrompt,
  nativeImageBase64Budget,
  opensteerToolIdentity,
  prepareNativeImage,
  profileHarnessProviderStoreScope,
  renderHarnessSkillCatalog,
  resolveLightModel,
  resolvedInputParts,
  resolvedInputSequence,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  secretInputAuthentication,
  toHarnessError,
  toolOutputWithImages,
  withBackgroundTextDirectory,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessEvent,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLogoutSelection,
  type HarnessModelDescriptor,
  type HarnessProviderState,
  type HarnessProviderStoreScope,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSetupMethod,
  type HarnessSourceDescriptor,
  type HarnessSteerInput,
  type ProviderProtocolLogger,
} from "@opensteer/harness";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { engineDiagnosticSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { CursorHarnessConfigSchema } from "./config.js";
import {
  CursorSdkProcessRunner,
  type CursorSdkRunHandle,
  type CursorSdkRunner,
  type CursorSdkSessionHandle,
} from "./cursor-sdk-client.js";
import {
  CursorAgentSdkRunnerError,
  CursorTransportFailure,
  blockedInlineMcpServers,
  cursorSdkFailureMessage,
  isCursorAgentNotFoundError,
  isCursorAuthenticationError,
  isCursorCancellationError,
  isCursorSdkError,
  isCursorUsageLimitError,
  normalizeSteerOutcome,
  type CursorWorkerAgentOptions,
  type DeserializedRunResult,
} from "./cursor-sdk-worker-protocol.js";
import {
  CursorSdkCatalogError,
  createHttpCursorSdkCatalogClient,
  cursorModelDescriptorsFromSdk,
  cursorSdkModelSelection,
  defaultCursorApiEndpoint,
  defaultCursorBackendUrl,
  readCursorWorkspaceMcpServers,
  sniffImageMimeType,
  type CursorSdkCatalogClient,
} from "./model-catalog.js";

const cursorSourceId = "cursor";
const opensteerMcpServerName = "opensteer";

const cursorSources: readonly HarnessSourceDescriptor[] = [
  {
    detail: "Your Cursor account via the bundled Cursor Agent SDK.",
    fields: [],
    kind: "gateway",
    label: "Cursor",
    quota: "windows",
    sourceId: cursorSourceId,
    unattended: { methodId: "api-key" },
    stateKinds: ["isolated", "ambient"],
  },
] as const satisfies readonly HarnessSourceDescriptor[];

const cursorImageMediaTypes = [...attachmentNativeImageMediaTypes, "image/gif"] as const;
/** What the Cursor SDK takes as given, as base64; anything larger is fitted before delivery. */
const cursorImageBase64MaxBytes = 15 * 1_024 * 1_024;
const cursorImageMaxEdge = 8_000;

const cursorHarnessCapabilities: HarnessCapabilities = Object.freeze({
  approvals: false,
  attachments: true,
  interruption: true,
  mcpImageContent: true,
  messageAttachments: {
    nativeImages: {
      maxBytes: attachmentMaxBytes,
      maxPixels: attachmentImageMaxPixels,
      mediaTypes: cursorImageMediaTypes,
      steering: false,
    },
  },
  readsWorkingFolderInstructions: true,
  resume: true,
  steering: true,
  toolCalls: true,
  userInput: false,
  warmReuse: true,
  warmSelection: {
    model: true,
    options: ["effort", "reasoning", "reasoning_effort", "context", "fast", "thinking"],
  },
});

export const cursorFailureCode = "cursor_harness_error";
export const cursorAuthenticationFailureCode = "cursor_authentication";

const cursorAllSettingSources: readonly SettingSource[] = [
  "project",
  "user",
  "team",
  "mdm",
  "plugins",
];

const cursorNonProjectSettingSources: readonly SettingSource[] = ["user", "team", "mdm", "plugins"];

const cursorMaxTurnInputBytes = 4 * 1_024 * 1_024;
const cursorReasoningMaxLength = 250_000;
const cursorStreamedOutputMaxChars = 256 * 1_024;
const cursorInterruptTimeoutMs = 10_000;

const postTurnEndedResumeFailureMessages = new Set([
  "Agent turn stopped after repeated resume attempts made no progress",
  "Connection failed repeatedly",
]);

export interface CursorStoredCredentials {
  readonly apiKey: string;
  readonly apiKeyExpiresAtMs?: number;
  readonly backendUrl: string;
  readonly createdAtMs: number;
  readonly email?: string;
  readonly version: 1;
}

export interface CursorBrowserLoginInput {
  readonly apiKeyName: string;
  readonly backendUrl?: string;
  readonly onLoginUrl: (url: string) => void;
  readonly signal: AbortSignal;
  readonly websiteUrl?: string;
}

export interface CursorBrowserLoginResult {
  readonly apiKey: string;
  readonly apiKeyExpiresAtMs?: number;
  readonly backendUrl?: string;
  readonly email?: string;
}

export interface CursorHarnessDependencies {
  readonly catalogClient?: CursorSdkCatalogClient;
  readonly fetch?: typeof fetch;
  /** Override for unit tests verifying browser sign-in without hitting cursor.com. */
  readonly login?: (input: CursorBrowserLoginInput) => Promise<CursorBrowserLoginResult>;
  /** Verified Node executable for launching the isolated `@cursor/sdk` worker. */
  readonly nodeExecutable: string;
  /** Override platform for deterministic access-mode policy tests. */
  readonly platform?: NodeJS.Platform;
  /** Injectable API-key resolver for tests without mutating process env or home files. */
  readonly resolveApiKey?: () => Promise<string | undefined>;
  /** Runner-owned cache directory for materializing the hashed worker script. */
  readonly runtimeCacheDirectory?: string;
  /** Injectable SDK runner (mock in unit tests, or custom `CursorSdkProcessRunner`). */
  readonly sdkRunner?: CursorSdkRunner;
  /** Optional worker script path override for NDJSON worker IPC tests. */
  readonly workerScriptPath?: string;
}

export interface CursorRuntimeAgentPolicy {
  readonly autoReview: boolean;
  readonly includeProjectSettings: boolean;
  readonly sandboxEnabled: boolean;
  readonly settingSources: readonly SettingSource[];
}

/**
 * Translates Opensteer's `ThreadAccessMode` to `@cursor/sdk` local runtime
 * policy, matching T3 Code's `cursorRuntimeAgentPolicy` and `settingSources`
 * isolation rules:
 * - `"project"` settings (`.cursor/rules`, project hooks/MCP) are stripped
 *   everywhere outside `"full-access"`.
 * - `"approval-required"` and `"auto"` enable Cursor's Auto-review classifier
 *   (and sandbox everywhere outside Windows).
 * - `"auto-accept-edits"` enables the filesystem sandbox without Auto-review.
 * - `"full-access"` disables both Auto-review and sandbox and loads project settings.
 */
export function cursorRuntimeAgentPolicy(
  accessMode: ThreadAccessMode,
  platform: NodeJS.Platform = hostPlatform(),
): CursorRuntimeAgentPolicy {
  const autoReview = accessMode === "approval-required" || accessMode === "auto";
  const sandboxEnabled = accessMode !== "full-access" && !(platform === "win32" && autoReview);
  const includeProjectSettings = accessMode === "full-access" && !autoReview && !sandboxEnabled;
  return {
    autoReview,
    includeProjectSettings,
    sandboxEnabled,
    settingSources: includeProjectSettings
      ? [...cursorAllSettingSources]
      : [...cursorNonProjectSettingSources],
  };
}

function cursorCredentialFilePath(
  providerState: HarnessProviderState,
  environment: Readonly<Record<string, string>>,
): string {
  if (providerState.kind === "isolated" && providerState.providerHomeDirectory) {
    return join(providerState.providerHomeDirectory, "cursor-auth.json");
  }
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim() || homedir();
  return join(home, ".cursor", "sdk", "auth.json");
}

function parseStoredCredentials(raw: unknown): CursorStoredCredentials | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.apiKey !== "string" ||
    record.apiKey.trim().length === 0 ||
    typeof record.backendUrl !== "string" ||
    typeof record.createdAtMs !== "number"
  ) {
    return undefined;
  }
  if (
    record.apiKeyExpiresAtMs !== undefined &&
    (typeof record.apiKeyExpiresAtMs !== "number" || !Number.isFinite(record.apiKeyExpiresAtMs))
  ) {
    return undefined;
  }
  return {
    apiKey: record.apiKey.trim(),
    ...(record.apiKeyExpiresAtMs === undefined
      ? {}
      : { apiKeyExpiresAtMs: record.apiKeyExpiresAtMs }),
    backendUrl: record.backendUrl,
    createdAtMs: record.createdAtMs,
    ...(typeof record.email === "string" && record.email.trim()
      ? { email: record.email.trim() }
      : {}),
    version: 1,
  };
}

async function readStoredCursorCredentials(
  path: string,
): Promise<CursorStoredCredentials | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
    const parsed = parseStoredCredentials(raw);
    if (!parsed) return undefined;
    if (parsed.apiKeyExpiresAtMs !== undefined && parsed.apiKeyExpiresAtMs <= Date.now()) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

class CursorCredentialWriteAbortedError extends Error {
  constructor() {
    super("Cursor sign-in was cancelled.");
  }
}

async function writeStoredCursorCredentials(
  path: string,
  credentials: CursorStoredCredentials,
  signal?: AbortSignal,
): Promise<void> {
  await replacePrivateFileAtomically(
    path,
    `${JSON.stringify(credentials, null, 2)}\n`,
    signal
      ? () => {
          if (signal.aborted) throw new CursorCredentialWriteAbortedError();
        }
      : undefined,
  );
}

function envCursorApiKey(environment: Readonly<Record<string, string>>): string | undefined {
  for (const name of ["GROK_BUILD_API_KEY", "CURSOR_API_KEY"]) {
    const direct = environment[name]?.trim();
    if (direct) return direct;
    for (const [key, value] of Object.entries(environment)) {
      if (key.toUpperCase() === name && value?.trim()) return value.trim();
    }
  }
  return undefined;
}

interface ResolvedCursorAuth {
  readonly apiKey: string;
  readonly authKind: "api-key" | "subscription";
  readonly backendUrl?: string;
  readonly email?: string;
  readonly fromEnv: boolean;
}

async function resolveCursorAuth(
  providerState: HarnessProviderState,
  environment: Readonly<Record<string, string>>,
): Promise<ResolvedCursorAuth | undefined> {
  const filePath = cursorCredentialFilePath(providerState, environment);
  const stored = await readStoredCursorCredentials(filePath);
  if (stored) {
    return {
      apiKey: stored.apiKey,
      authKind: stored.email ? "subscription" : "api-key",
      ...(stored.backendUrl ? { backendUrl: stored.backendUrl } : {}),
      ...(stored.email ? { email: stored.email } : {}),
      fromEnv: false,
    };
  }
  const envKey = envCursorApiKey(environment);
  if (envKey) {
    const envBackendUrl = environment.CURSOR_BACKEND_URL?.trim() || undefined;
    return {
      apiKey: envKey,
      authKind: "api-key",
      ...(envBackendUrl ? { backendUrl: envBackendUrl } : {}),
      fromEnv: true,
    };
  }
  return undefined;
}

async function runSdkBrowserLogin(
  input: CursorBrowserLoginInput,
): Promise<CursorBrowserLoginResult> {
  const { Cursor, InMemoryCredentialStore } = await import("@cursor/sdk");
  const store = new InMemoryCredentialStore();
  const result = await Cursor.auth.login({
    apiKeyName: input.apiKeyName,
    ...(input.backendUrl ? { backendUrl: input.backendUrl } : {}),
    onLoginUrl: input.onLoginUrl,
    openBrowser: false,
    signal: input.signal,
    store,
    ...(input.websiteUrl ? { websiteUrl: input.websiteUrl } : {}),
  });
  const saved = await store.load();
  const apiKey = saved?.apiKey ?? result.apiKey;
  if (!apiKey) {
    throw new Error("Cursor sign-in did not return credentials.");
  }
  return {
    apiKey,
    ...(saved?.apiKeyExpiresAtMs !== undefined
      ? { apiKeyExpiresAtMs: saved.apiKeyExpiresAtMs }
      : result.apiKeyExpiresAtMs !== undefined
        ? { apiKeyExpiresAtMs: result.apiKeyExpiresAtMs }
        : {}),
    ...(saved?.backendUrl ? { backendUrl: saved.backendUrl } : {}),
    ...(saved?.email ? { email: saved.email } : result.email ? { email: result.email } : {}),
  };
}

function cursorSetupMethods(): readonly HarnessSetupMethod[] {
  return [
    {
      connectionSlot: "primary",
      detail: "Sign in with your Cursor account in a browser.",
      kind: "browser-code",
      label: "Sign in with Cursor",
      methodId: "browser",
    },
    {
      connectionSlot: "primary",
      detail: "Use a Cursor API key (`CURSOR_API_KEY`).",
      inputLabel: "Cursor API key",
      inputPlaceholder: "key_...",
      kind: "secret-input",
      label: "Use API key",
      methodId: "api-key",
    },
  ];
}

/** The person's own servers go unmentioned: which of them run is their Cursor's business. */
const cursorWithoutOpensteerTools =
  "Your Cursor team's MCP policy blocks Opensteer's MCP server, so Cursor is running this turn without Opensteer tools. A Cursor team admin can allow the `opensteer` server.";

function cursorLightModels() {
  return backgroundLightModels("cursor");
}

export class CursorHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("cursor");
  readonly sources = cursorSources;
  readonly accessModes = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = cursorHarnessCapabilities;
  readonly configSchema = CursorHarnessConfigSchema;
  readonly environmentVariables = [
    "CURSOR_CONFIG_DIR",
    "CURSOR_DATA_DIR",
    "CURSOR_BACKEND_URL",
    "CURSOR_WEBSITE_URL",
    "CURSOR_API_KEY",
    "GROK_BUILD_API_KEY",
  ] as const;
  readonly providerStoreScope: HarnessProviderStoreScope = profileHarnessProviderStoreScope;

  readonly #dependencies: CursorHarnessDependencies;
  readonly #catalogClient: CursorSdkCatalogClient;
  readonly #sdkRunner: CursorSdkRunner;
  #lastDescriptors: readonly HarnessModelDescriptor[] = [];
  #lastSdkModels: readonly ModelListItem[] = [];

  constructor(dependencies: CursorHarnessDependencies) {
    this.#dependencies = dependencies;
    this.#catalogClient =
      dependencies.catalogClient ?? createHttpCursorSdkCatalogClient(dependencies.fetch);
    this.#sdkRunner =
      dependencies.sdkRunner ??
      new CursorSdkProcessRunner({
        nodeExecutable: dependencies.nodeExecutable,
        ...(dependencies.runtimeCacheDirectory
          ? { runtimeCacheDirectory: dependencies.runtimeCacheDirectory }
          : {}),
        ...(dependencies.workerScriptPath
          ? { workerScriptPath: dependencies.workerScriptPath }
          : {}),
      });
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    CursorHarnessConfigSchema.parse(context.config);
    const resolvedAuth = await resolveCursorAuth(context.providerState, context.environment);
    const overrideKey =
      !resolvedAuth && this.#dependencies.resolveApiKey
        ? await this.#dependencies.resolveApiKey()
        : undefined;
    const auth: ResolvedCursorAuth | undefined =
      resolvedAuth ??
      (overrideKey ? { apiKey: overrideKey, authKind: "api-key", fromEnv: true } : undefined);
    const signInRequired = (detail: string): HarnessInspectionResult => ({
      connections: [
        {
          authKind: auth?.authKind ?? "subscription",
          connectionSlot: "primary",
          label: "Cursor",
          status: "authentication-required",
        },
      ],
      detail,
      setupMethods: cursorSetupMethods(),
      status: "authentication-required",
    });

    if (!auth) {
      return signInRequired("Sign in with Cursor or add a Cursor API key.");
    }

    const backendUrl = context.environment.CURSOR_BACKEND_URL?.trim() || undefined;
    let snapshot;
    try {
      snapshot = await this.#catalogClient.readCatalog({
        apiKey: auth.apiKey,
        ...(backendUrl ? { backendUrl } : {}),
        signal: context.signal,
      });
    } catch (error) {
      if (error instanceof CursorSdkCatalogError) {
        if (error.authenticationFailure) {
          return signInRequired(
            auth.fromEnv
              ? "Cursor authentication failed. Check CURSOR_API_KEY."
              : "Cursor sign-in expired or was rejected. Sign in again.",
          );
        }
        if (error.planRequired) {
          const emailLabel = clampConnectionLabel(auth.email);
          return {
            connections: [
              {
                ...(emailLabel ? { accountLabel: emailLabel } : {}),
                authKind: auth.authKind,
                connectionSlot: "primary",
                label: "Cursor",
                logoutSupported: !auth.fromEnv,
                status: "unavailable",
              },
            ],
            detail:
              "Cursor requires a paid plan to run agents via the SDK. Upgrade this account or sign in with a different one.",
            setupMethods: cursorSetupMethods(),
            status: "unavailable",
          };
        }
        return {
          detail: error.message || "Cursor SDK catalog request failed.",
          status: "unavailable",
        };
      }
      throw error;
    }

    const grouped = cursorModelDescriptorsFromSdk(snapshot.models, context.sourceId);
    if (grouped.models.length === 0) {
      return {
        detail: "Cursor did not report any available models.",
        status: "unavailable",
      };
    }

    this.#lastDescriptors = grouped.models;
    this.#lastSdkModels = snapshot.models;

    const configuredBackendUrl =
      (context.environment.CURSOR_BACKEND_URL?.trim() || auth.backendUrl)?.replace(/\/+$/u, "") ||
      undefined;
    const usageEndpoint =
      context.environment.CURSOR_API_ENDPOINT?.trim() ||
      (configuredBackendUrl &&
      configuredBackendUrl !== defaultCursorBackendUrl &&
      configuredBackendUrl !== defaultCursorApiEndpoint
        ? configuredBackendUrl
        : defaultCursorApiEndpoint);

    const usage = this.#catalogClient.readUsageLimits
      ? await this.#catalogClient
          .readUsageLimits({
            apiEndpoint: usageEndpoint,
            apiKey: auth.apiKey,
            signal: context.signal,
          })
          .catch(() => undefined)
      : undefined;

    const accountLabel = clampConnectionLabel(snapshot.user?.userEmail ?? auth.email);
    return {
      connections: [
        {
          ...(accountLabel ? { accountLabel } : {}),
          authKind: auth.authKind,
          connectionSlot: "primary",
          label: "Cursor",
          logoutSupported: !auth.fromEnv,
          status: "connected",
          ...(usage ? { usage } : {}),
        },
      ],
      detail: "Cursor SDK is signed in and ready",
      lightModel: resolveLightModel(grouped.models, cursorLightModels()),
      commands: [{ name: "compact", kind: "command" }],
      models: grouped.models,
      setupMethods: cursorSetupMethods(),
      status: "ready",
      ...(grouped.subProviders.length > 0 ? { subProviders: grouped.subProviders } : {}),
    };
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    CursorHarnessConfigSchema.parse(context.config);
    const credentialPath = cursorCredentialFilePath(context.providerState, context.environment);
    const explicitBackendUrl = context.environment.CURSOR_BACKEND_URL?.trim() || undefined;
    const catalogBackendUrl = explicitBackendUrl ?? defaultCursorBackendUrl;
    const storedBackendUrl = explicitBackendUrl ?? defaultCursorApiEndpoint;

    if (selection.methodId === "api-key") {
      return secretInputAuthentication({
        cancelledDetail: "Cursor API key setup was cancelled.",
        engineLabel: "Cursor",
        inputLabel: "Cursor API key",
        inputPlaceholder: "key_...",
        maximumLength: 4_096,
        requiredMessage: "Enter a Cursor API key.",
        signal: context.signal,
        store: async (secret, signal) => {
          const snapshot = await this.#catalogClient.readCatalog({
            apiKey: secret,
            backendUrl: catalogBackendUrl,
            signal,
          });
          if (signal.aborted) return;
          await writeStoredCursorCredentials(
            credentialPath,
            {
              apiKey: secret,
              backendUrl: storedBackendUrl,
              createdAtMs: Date.now(),
              ...(snapshot.user?.userEmail ? { email: snapshot.user.userEmail } : {}),
              version: 1,
            },
            signal,
          );
        },
        storeFailedDetail: "Cursor rejected that API key or could not verify it.",
      });
    }

    if (selection.methodId !== "browser") {
      throw new OpensteerError({
        code: "bad_request",
        message: `Unknown Cursor sign-in method '${selection.methodId}'.`,
      });
    }

    const loginFn = this.#dependencies.login ?? runSdkBrowserLogin;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(context.signal.reason);
    if (context.signal.aborted) controller.abort(context.signal.reason);
    else context.signal.addEventListener("abort", onParentAbort, { once: true });

    let resolveUrl!: (url: string) => void;
    let rejectUrl!: (error: unknown) => void;
    const urlPromise = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve;
      rejectUrl = reject;
    });
    const resultPromise: Promise<HarnessAuthenticationResult> = loginFn({
      apiKeyName: "Opensteer",
      ...(explicitBackendUrl ? { backendUrl: explicitBackendUrl } : {}),
      onLoginUrl: (url) => resolveUrl(url),
      signal: controller.signal,
      ...(context.environment.CURSOR_WEBSITE_URL?.trim()
        ? { websiteUrl: context.environment.CURSOR_WEBSITE_URL.trim() }
        : {}),
    })
      .then(async (loginResult) => {
        if (controller.signal.aborted) {
          return { detail: "Cursor sign-in was cancelled.", status: "failed" as const };
        }
        await writeStoredCursorCredentials(
          credentialPath,
          {
            apiKey: loginResult.apiKey,
            ...(loginResult.apiKeyExpiresAtMs === undefined
              ? {}
              : { apiKeyExpiresAtMs: loginResult.apiKeyExpiresAtMs }),
            backendUrl: loginResult.backendUrl ?? storedBackendUrl,
            createdAtMs: Date.now(),
            ...(loginResult.email ? { email: loginResult.email } : {}),
            version: 1,
          },
          controller.signal,
        );
        if (controller.signal.aborted) {
          return { detail: "Cursor sign-in was cancelled.", status: "failed" as const };
        }
        return { status: "ready" as const };
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const detail =
          error instanceof CursorCredentialWriteAbortedError || controller.signal.aborted
            ? "Cursor sign-in was cancelled."
            : message.includes("Login succeeded, but creating an SDK API key failed")
              ? "Cursor signed you in, but creating an API key failed. Your team's settings may restrict API keys—ask a team admin or sign in with an API key."
              : message.includes("Login failed or timed out")
                ? "Cursor sign-in failed or timed out. Check your connection and try again."
                : `Cursor sign-in failed: ${message}`;
        rejectUrl(new OpensteerError({ code: "harness_error", message: detail }));
        return { detail, status: "failed" as const };
      })
      .finally(() => {
        context.signal.removeEventListener("abort", onParentAbort);
      });

    const authorizationUrl = await urlPromise;
    return {
      cancel: async () => {
        controller.abort(new Error("Cursor sign-in cancelled"));
        await resultPromise.catch(() => undefined);
      },
      challenge: {
        authorizationUrl,
        inputPrompt:
          "Finish signing in on Cursor in your browser. This dialog updates automatically.",
        kind: "browser-code",
      },
      result: resultPromise,
      status: "pending",
    };
  }

  async logout(
    context: HarnessAuthenticationContext,
    _selection: HarnessLogoutSelection,
  ): Promise<void> {
    const credentialPath = cursorCredentialFilePath(context.providerState, context.environment);
    await rm(credentialPath, { force: true }).catch(() => undefined);
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    if (context.providerState.kind !== "isolated") return;
    const credentialPath = cursorCredentialFilePath(context.providerState, context.environment);
    await rm(credentialPath, { force: true }).catch(() => undefined);
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    CursorHarnessConfigSchema.parse(context.config);
    if (context.sourceId !== cursorSourceId) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Cursor source" });
    }
    return new CursorHarnessAdapter(
      context.instanceId,
      this.#sdkRunner,
      this.#dependencies.platform ?? hostPlatform(),
      () => this.#lastDescriptors,
      () => this.#lastSdkModels,
    );
  }
}

class CursorHarnessAdapter implements HarnessAdapter {
  readonly capabilities = cursorHarnessCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #sdkRunner: CursorSdkRunner;
  readonly #platform: NodeJS.Platform;
  readonly #getDescriptors: () => readonly HarnessModelDescriptor[];
  readonly #getSdkModels: () => readonly ModelListItem[];
  readonly #sessions = new HarnessSessionRegistry<CursorHarnessSession>("Cursor");

  constructor(
    instanceId: HarnessInstanceId,
    sdkRunner: CursorSdkRunner,
    platform: NodeJS.Platform,
    getDescriptors: () => readonly HarnessModelDescriptor[],
    getSdkModels: () => readonly ModelListItem[],
  ) {
    this.instanceId = instanceId;
    this.#sdkRunner = sdkRunner;
    this.#platform = platform;
    this.#getDescriptors = getDescriptors;
    this.#getSdkModels = getSdkModels;
  }

  async generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    if (signal.aborted) return { failure: "timeout", ok: false };
    const auth = await resolveCursorAuth(context.providerState, context.environment);
    if (!auth) {
      return { failure: "signed-out", ok: false };
    }
    try {
      return await withBackgroundTextDirectory(context, signal, async (directory) => {
        const workspace = join(directory, "workspace");
        const stateRoot = join(directory, "state");
        await Promise.all([
          mkdir(workspace, { mode: 0o700, recursive: true }),
          mkdir(stateRoot, { mode: 0o700, recursive: true }),
        ]);
        const sdkModel = cursorSdkModelSelection(
          modelSelection,
          this.#getDescriptors(),
          this.#getSdkModels(),
        );
        const result = await this.#sdkRunner.textGenerate({
          apiKey: auth.apiKey,
          cwd: workspace,
          environment: context.environment,
          model: sdkModel,
          prompt,
          signal,
          stateRoot,
          wrapProcessLaunch: context.wrapProcessLaunch,
        });
        const text = result.result?.trim() ?? "";
        if (result.status === "finished" && text.length > 0 && text.length <= 20_000) {
          return { ok: true, text } as const;
        }
        if (result.status === "cancelled" || signal.aborted) {
          return { failure: "timeout", ok: false } as const;
        }
        if (isCursorUsageLimitError(result.error)) {
          return { failure: "usage-limit", ok: false } as const;
        }
        if (isCursorAuthenticationError(result.error)) {
          return { failure: "signed-out", ok: false } as const;
        }
        return { failure: "failed", ok: false } as const;
      });
    } catch (error) {
      if (signal.aborted || isCursorCancellationError(error)) {
        return { failure: "timeout", ok: false };
      }
      if (isCursorUsageLimitError(error)) {
        return { failure: "usage-limit", ok: false };
      }
      if (isCursorAuthenticationError(error)) {
        return { failure: "signed-out", ok: false };
      }
      return { failure: "failed", ok: false };
    }
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    const session = await CursorHarnessSession.open({
      context,
      getDescriptors: this.#getDescriptors,
      getSdkModels: this.#getSdkModels,
      onClose: (closed) => this.#sessions.release(closed),
      operation: "create",
      platform: this.#platform,
      sdkRunner: this.#sdkRunner,
    });
    return this.#sessions.open(session.providerSessionReference, async () => session);
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    const reference = validateProviderReference(providerSessionReference);
    return this.#sessions.open(reference, () =>
      CursorHarnessSession.open({
        agentId: reference,
        context,
        getDescriptors: this.#getDescriptors,
        getSdkModels: this.#getSdkModels,
        onClose: (closed) => this.#sessions.release(closed),
        operation: "resume",
        platform: this.#platform,
        sdkRunner: this.#sdkRunner,
      }),
    );
  }

  async close(): Promise<void> {
    await this.#sessions.close();
  }
}

interface ActiveToolRecord {
  readonly callId: string;
  readonly identity: ToolIdentity;
  streamedOutput: string;
  toolCall: ToolCall;
}

interface ActiveSubagentState {
  readonly callId: string;
  readonly streamedText: string[];
  reasoningText: string;
}

interface ActiveTurn {
  answerPasses: number;
  stepAnswered: boolean;
  repeatStopped: boolean;
  assistantReply: CursorTransportFailure;
  assistantText: string;
  compacted: boolean;
  readonly completed: Deferred<void>;
  readonly completedTools: Set<string>;
  diagnosticSecrets: readonly string[];
  finalized: boolean;
  interruptRequested: boolean;
  reasoningBlocks: number;
  reasoningText: string;
  run: CursorSdkRunHandle | undefined;
  readonly runId: HarnessRunInput["runId"];
  started: boolean;
  readonly startedAtMs: number;
  readonly subagentNodes: SubagentNodes;
  readonly subagents: Map<string, ActiveSubagentState>;
  terminal: boolean;
  readonly tools: Map<string, ActiveToolRecord>;
  turnEnded: boolean;
  usage: RunUsage | undefined;
}

class CursorHarnessSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  readonly providerSessionReference: string;

  readonly #platform: NodeJS.Platform;
  readonly #getDescriptors: () => readonly HarnessModelDescriptor[];
  readonly #getSdkModels: () => readonly ModelListItem[];
  readonly #onClose: (session: CursorHarnessSession) => void;
  readonly #publisher = new TurnPublisher();
  readonly #blockedMcpServers = new Set<string>();
  #protocolLogger: ProviderProtocolLogger;
  #context: HarnessSessionContext;
  #abortListener: () => void;
  #sdkSession: CursorSdkSessionHandle;
  #activeTurn: ActiveTurn | undefined;
  readonly #shells = new Set<string>();
  #skillCatalog: string | undefined;
  #guidanceDelivered = false;
  #lastMachineAccessNotice: string | undefined;
  #closed = false;
  #stopPromise: Promise<void> | undefined;

  private constructor(options: {
    readonly context: HarnessSessionContext;
    readonly getDescriptors: () => readonly HarnessModelDescriptor[];
    readonly getSdkModels: () => readonly ModelListItem[];
    readonly onClose: (session: CursorHarnessSession) => void;
    readonly platform: NodeJS.Platform;
    readonly protocolLogger: ProviderProtocolLogger;
    readonly sdkSession: CursorSdkSessionHandle;
    readonly skillCatalog: string | undefined;
  }) {
    this.#context = options.context;
    this.#getDescriptors = options.getDescriptors;
    this.#getSdkModels = options.getSdkModels;
    this.#onClose = options.onClose;
    this.#platform = options.platform;
    this.#protocolLogger = options.protocolLogger;
    this.#sdkSession = options.sdkSession;
    void this.#sdkSession.exited?.then((reason) => {
      if (this.#closed) return;
      for (const id of this.#shells) {
        this.#context.onBackgroundWork?.({
          type: "ended",
          id,
          outcome: "failed",
          ...(!this.#activeTurn?.interruptRequested
            ? {
                wake:
                  reason +
                  " Cursor could not report the result of shell " +
                  id +
                  ". Check the command before retrying.",
              }
            : {}),
        });
      }
      this.#shells.clear();
    });
    this.#skillCatalog = options.skillCatalog;
    this.providerSessionReference = options.sdkSession.agentId;
    this.events = this.#publisher.events;
    this.#abortListener = () => void this.stop();
    this.#context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  static async open(input: {
    readonly agentId?: string;
    readonly context: HarnessSessionContext;
    readonly getDescriptors: () => readonly HarnessModelDescriptor[];
    readonly getSdkModels: () => readonly ModelListItem[];
    readonly onClose: (session: CursorHarnessSession) => void;
    readonly operation: "create" | "resume";
    readonly platform: NodeJS.Platform;
    readonly sdkRunner: CursorSdkRunner;
  }): Promise<CursorHarnessSession> {
    if (input.context.signal.aborted) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Cursor session was cancelled before startup",
      });
    }
    const auth = await resolveCursorAuth(input.context.providerState, input.context.environment);
    if (!auth) {
      throw new OpensteerError({
        code: "unauthorized",
        message: "Sign in with Cursor or add a Cursor API key.",
      });
    }
    const protocolLogger = createProviderProtocolLogger({
      directory: input.context.protocolLogDirectory,
      driver: "cursor",
      sessionKey: input.agentId ?? input.context.threadId,
    });
    const policy = cursorRuntimeAgentPolicy(input.context.accessMode, input.platform);
    const sdkModel = cursorSdkModelSelection(
      input.context.modelSelection,
      input.getDescriptors(),
      input.getSdkModels(),
    );
    const extraDirs = input.context.writableRoots.filter(
      (root) => root !== input.context.workspacePath,
    );
    const agentOptions: CursorWorkerAgentOptions = {
      apiKey: auth.apiKey,
      local: {
        autoReview: policy.autoReview,
        cwd: input.context.workspacePath,
        ...(extraDirs.length > 0 ? { dirs: extraDirs } : {}),
        enableAgentRetries: true,
        sandboxOptions: { enabled: policy.sandboxEnabled },
        settingSources: [...policy.settingSources],
      },
      mode: "agent",
      model: sdkModel,
      name: `Opensteer ${input.context.threadId}`,
    };

    const [skillCatalog, sdkSession] = await Promise.all([
      renderHarnessSkillCatalog(input.context.skills),
      input.sdkRunner
        .open({
          ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
          cwd: input.context.workspacePath,
          environment: input.context.environment,
          operation: input.operation,
          options: agentOptions,
          protocolLogger,
          providerSessionId: input.agentId ?? input.context.threadId,
          threadId: input.context.threadId,
          wrapProcessLaunch: input.context.wrapProcessLaunch,
        })
        .catch(async (error: unknown) => {
          await protocolLogger.close().catch(() => undefined);
          if (input.operation === "resume" && isCursorAgentNotFoundError(error)) {
            throw new OpensteerError({
              code: "harness_session_broken",
              message: `Cursor conversation ${input.agentId ?? "unknown"} could not be found in this Workspace.`,
              retryable: true,
            });
          }
          if (isCursorAuthenticationError(error)) {
            throw new OpensteerError({
              code: "unauthorized",
              message:
                error instanceof CursorAgentSdkRunnerError
                  ? cursorSdkFailureMessage(error)
                  : "Cursor authentication failed. Sign in again.",
            });
          }
          throw toHarnessError(error, "Cursor session failed to open");
        }),
    ]);

    return new CursorHarnessSession({
      context: input.context,
      getDescriptors: input.getDescriptors,
      getSdkModels: input.getSdkModels,
      onClose: input.onClose,
      platform: input.platform,
      protocolLogger,
      sdkSession,
      skillCatalog,
    });
  }

  get usable(): boolean {
    return !this.#closed && !this.#publisher.unusable && this.#sdkSession.isAlive();
  }

  rebind(context: HarnessSessionContext): void {
    this.#assertUsable();
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    this.#context = context;
    this.#context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  async releaseForReuse(): Promise<boolean> {
    if (!this.usable) return false;
    if (this.#activeTurn && !this.#activeTurn.finalized) {
      await this.interrupt().catch(() => undefined);
    }
    return this.usable;
  }

  async execute(run: HarnessRunInput): Promise<void> {
    this.#assertUsable();
    if (this.#activeTurn) {
      throw new OpensteerError({
        code: "conflict",
        message: "Cursor session already has an active turn",
      });
    }

    const isCompact =
      run.inputs.length === 1 &&
      run.inputs[0]?.kind === "input" &&
      slashInput(run.inputs[0]) &&
      ["/compact", "/compress"].includes(
        resolvedInputParts(run.inputs[0], run.attachments).body.trim(),
      ) &&
      (run.attachments?.size ?? 0) === 0;

    const active: ActiveTurn = {
      answerPasses: 0,
      stepAnswered: false,
      repeatStopped: false,
      assistantReply: new CursorTransportFailure(),
      assistantText: "",
      compacted: isCompact,
      completed: new Deferred<void>(),
      completedTools: new Set(),
      diagnosticSecrets: engineDiagnosticSecrets(run.environment),
      finalized: false,
      interruptRequested: run.signal.aborted,
      reasoningBlocks: 0,
      reasoningText: "",
      run: undefined,
      runId: run.runId,
      started: false,
      startedAtMs: Date.now(),
      subagentNodes: new SubagentNodes((event) => this.#publish(event)),
      subagents: new Map(),
      terminal: false,
      tools: new Map(),
      turnEnded: false,
      usage: undefined,
    };
    this.#activeTurn = active;
    const onAbort = () => void this.interrupt();
    if (!run.signal.aborted) run.signal.addEventListener("abort", onAbort, { once: true });

    try {
      if (run.signal.aborted) {
        await this.#finalizeTurn(active, "interrupted");
        return;
      }

      const policy = cursorRuntimeAgentPolicy(this.#context.accessMode, this.#platform);
      const workspaceMcps = await readCursorWorkspaceMcpServers(
        this.#context.workspacePath,
        run.environment,
        { includeProject: policy.includeProjectSettings },
      ).catch(() => ({}));

      const sdkModel = cursorSdkModelSelection(
        this.#context.modelSelection,
        this.#getDescriptors(),
        this.#getSdkModels(),
      );

      const sendWithBlocked = async (
        blocked: ReadonlySet<string>,
      ): Promise<{
        readonly handle: CursorSdkRunHandle;
        readonly usedOpensteerMcp: boolean;
      }> => {
        const mcpServers: Record<string, McpServerConfig> = { ...workspaceMcps };
        const hasOpensteerMcp =
          !blocked.has(opensteerMcpServerName) &&
          this.#context.agentTools.url.length > 0 &&
          this.#context.agentTools.token.length > 0;
        if (hasOpensteerMcp) {
          mcpServers[opensteerMcpServerName] = {
            headers: { Authorization: `Bearer ${this.#context.agentTools.token}` },
            type: "http",
            url: this.#context.agentTools.url,
          };
        }
        for (const name of blocked) delete mcpServers[name];

        const message = isCompact
          ? "/compress"
          : await this.#buildUserMessage(run, hasOpensteerMcp);

        const handle = await this.#sdkSession.send({
          listenBackgroundShells: true,
          onBackgroundShell: ({ id, command, type, stopped, exitCode }) => {
            if (this.#closed) return;
            if (type === "started") {
              if (active.interruptRequested) {
                void this.#sdkSession.stopBackgroundShell(id).catch(() => undefined);
                return;
              }
              this.#shells.add(id);
              this.#context.onBackgroundWork?.({
                type: "running",
                kind: "command",
                id,
                label: command || "Cursor shell",
              });
            } else if (this.#shells.delete(id)) {
              const outcome = stopped ? "cancelled" : exitCode ? "failed" : "completed";
              const exit = exitCode === undefined ? "" : " (exit " + exitCode + ")";
              this.#context.onBackgroundWork?.({
                type: "ended",
                id,
                outcome,
                ...(!stopped && !active.interruptRequested && !this.#activeTurn?.interruptRequested
                  ? { wake: "Background command " + outcome + exit + ": " + command }
                  : {}),
              });
            }
          },
          message,
          onDelta: (update) => this.#handleDelta(active, update),
          options: {
            ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
            mode: "agent",
            model: sdkModel,
          },
          summarize: isCompact,
        });
        return { handle, usedOpensteerMcp: hasOpensteerMcp };
      };

      let newlyBlocked: readonly string[] = [];
      let started: { readonly handle: CursorSdkRunHandle; readonly usedOpensteerMcp: boolean };
      try {
        started = await sendWithBlocked(this.#blockedMcpServers);
      } catch (error) {
        const blocked = blockedInlineMcpServers(error);
        if (blocked.length === 0) throw error;
        const nextBlocked = new Set([...this.#blockedMcpServers, ...blocked]);
        started = await sendWithBlocked(nextBlocked);
        for (const name of blocked) this.#blockedMcpServers.add(name);
        newlyBlocked = blocked;
      }

      active.run = started.handle;
      run.onWorking?.();
      this.#ensureRunStarted(active);

      if (newlyBlocked.includes(opensteerMcpServerName)) {
        this.#publish({
          data: {
            content: [{ text: cursorWithoutOpensteerTools, type: "text" }],
            messageId: createId("message"),
          },
          type: "assistant.message",
        });
      }

      if (!isCompact) {
        this.#guidanceDelivered = true;
        this.#lastMachineAccessNotice = this.#context.machineAccessNotice;
      }

      if (active.repeatStopped) this.#stopRepeatedAnswer(active);
      const result = await Promise.race([started.handle.wait, active.completed.promise]);
      if (active.repeatStopped) {
        await this.#finalizeTurn(active, active.interruptRequested ? "interrupted" : "completed");
        return;
      }
      if (!result) return;
      if (active.finalized) return;

      if (
        active.assistantText.length === 0 &&
        !isCompact &&
        !isResumeFailureAfterTurnEnded(active, result) &&
        typeof result.result === "string" &&
        result.result.length > 0
      ) {
        active.assistantReply.push(result.result);
        active.assistantText += result.result;
        this.#publish({ data: { text: result.result }, type: "assistant.delta" });
      }

      const transportFailure = active.assistantReply.failure;
      if (transportFailure !== undefined) {
        await this.#finalizeTurn(active, "failed", {
          code: cursorFailureCode,
          message: transportFailure,
          retryable: true,
        });
        return;
      }

      const status = resolveTerminalStatus(active, result);
      if (status === "failed") {
        await this.#finalizeTurn(
          active,
          "failed",
          classifyCursorFailure(result.error, this.#context.modelSelection),
        );
      } else {
        await this.#finalizeTurn(active, status);
      }
    } catch (error) {
      if (!active.finalized) {
        if (active.repeatStopped && !active.interruptRequested) {
          await this.#finalizeTurn(active, "completed");
        } else if (active.interruptRequested || this.#closed || isCursorCancellationError(error)) {
          await this.#finalizeTurn(active, "interrupted");
        } else {
          await this.#finalizeTurn(
            active,
            "failed",
            classifyCursorFailure(error, this.#context.modelSelection),
          );
        }
      }
    } finally {
      run.signal.removeEventListener("abort", onAbort);
      active.completed.resolve();
      if (this.#activeTurn === active) this.#activeTurn = undefined;
    }
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const active = this.#activeTurn;
    if (!active || active.finalized || !active.run) {
      throw new OpensteerError({
        code: "conflict",
        message: "No active Cursor turn is available to steer",
      });
    }
    const projected = resolvedInputParts(input.input, input.attachments);
    if (projected.images.length > 0) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Cursor mid-turn steering accepts text only",
      });
    }
    const text = harnessInputHeader(input.input, projected.body).trim();
    if (text.length === 0) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Cursor steer input cannot be empty",
      });
    }
    if (!this.#sdkSession.isAlive()) {
      throw new OpensteerError({
        code: "conflict",
        message: "Cursor SDK worker is not running",
      });
    }
    active.answerPasses = 0;
    active.stepAnswered = false;
    let outcome: unknown;
    try {
      outcome = await active.run.steer(text);
    } catch (error) {
      const failure = toHarnessError(error, "Failed to steer the Cursor turn");
      throw new HarnessSteerDeliveryUnknownError(failure.message, { cause: failure });
    }
    const normalized = normalizeSteerOutcome(outcome);
    if (normalized === "delivered" || normalized === "queued") return;
    throw new OpensteerError({
      code: "conflict",
      message: active.interruptRequested
        ? "Cursor turn was interrupted before accepting steer"
        : "Cursor could not deliver mid-turn steer; queue as follow-up",
    });
  }

  async interrupt(): Promise<void> {
    const active = this.#activeTurn;
    if (!active || active.finalized) return;
    active.interruptRequested = true;
    await active.run?.cancel().catch(() => undefined);
    let timedOut = false;
    await Promise.race([
      active.completed.promise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, cursorInterruptTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timedOut && !active.finalized) {
      await this.#finalizeTurn(active, "interrupted");
    }
  }

  async resolveRequest(_requestId: RequestId, _response: RequestResponse): Promise<void> {
    throw new OpensteerError({
      code: "bad_request",
      message: "Cursor Agent SDK does not expose interactive approval requests",
    });
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop(true);
    return this.#stopPromise;
  }

  async #buildUserMessage(
    run: HarnessRunInput,
    hasOpensteerMcp: boolean,
  ): Promise<string | SDKUserMessage> {
    if (run.inputs.length === 0) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Cursor turn inputs cannot be empty",
      });
    }
    const includeStaticGuidance = !this.#guidanceDelivered;
    const includeMachineAccess =
      includeStaticGuidance || this.#lastMachineAccessNotice !== this.#context.machineAccessNotice;
    const notices = [
      ...(includeStaticGuidance
        ? [
            this.#context.platformGuide,
            this.#context.instructions,
            durableHistoryWindowNotice(this.#context),
            this.#skillCatalog,
          ]
        : []),
      ...(includeMachineAccess ? [this.#context.machineAccessNotice] : []),
      ...(includeStaticGuidance && hasOpensteerMcp && this.#context.agentTools.tools.length > 0
        ? [
            `[Opensteer tools]\nMCP server \`${opensteerMcpServerName}\` provides: ${this.#context.agentTools.tools.join(", ")}.`,
          ]
        : []),
    ].filter((value): value is string => Boolean(value));

    const reportPrompt = harnessTurnPreamble(
      run,
      (input) => resolvedInputParts(input, run.attachments).body,
    );

    const textParts: string[] = [
      ...notices,
      initialContinuationContextPrompt(this.#context),
      ...(reportPrompt ? [reportPrompt] : []),
    ].filter((part): part is string => Boolean(part));

    const images: SDKImage[] = [];
    const imageCount = run.inputs.reduce(
      (sum, input) => sum + resolvedInputParts(input, run.attachments).images.length,
      0,
    );
    const maxBytes = nativeImageBase64Budget({
      count: Math.max(1, imageCount),
      perImage: cursorImageBase64MaxBytes,
      total: cursorImageBase64MaxBytes * 2,
    });

    for (const input of run.inputs) {
      const chunks: string[] = [];
      for (const part of resolvedInputSequence(input, run.attachments)) {
        if (part.type === "text") {
          chunks.push(part.text);
          continue;
        }
        const prepared = await prepareNativeImage(part.attachment, {
          mediaTypes: cursorImageMediaTypes,
          maxBytes,
          maxEdge: cursorImageMaxEdge,
        });
        const mimeType = sniffImageMimeType(prepared.bytes) ?? prepared.mediaType;
        images.push({
          data: prepared.bytes.toString("base64"),
          mimeType,
        });
      }
      const text = harnessInputHeader(input, chunks.join("\n"));
      if (input === run.inputs[0] && slashInput(input)) textParts.unshift(text);
      else textParts.push(text);
    }

    const prompt = textParts.filter(Boolean).join("\n\n");
    const bytes = Buffer.byteLength(prompt, "utf8");
    if (bytes > cursorMaxTurnInputBytes) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Cursor turn input is ${bytes} bytes, exceeding the ${cursorMaxTurnInputBytes}-byte limit`,
      });
    }
    return images.length === 0 ? prompt : { images, text: prompt };
  }

  #stopRepeatedAnswer(active: ActiveTurn): void {
    void active.run?.cancel().catch(() => undefined);
    const timer = setTimeout(() => active.completed.resolve(), cursorInterruptTimeoutMs);
    timer.unref();
    void active.completed.promise.then(() => clearTimeout(timer));
  }

  #handleDelta(active: ActiveTurn, update: InteractionUpdate): void {
    if (active.finalized || active.repeatStopped) return;
    // A dropped stream can resume the checkpoint after an answer indefinitely.
    // Allow one resume to deliver turn-ended. Real progress resets the count.
    switch (update.type) {
      case "step-started":
        active.stepAnswered = false;
        if (active.answerPasses >= 2) {
          active.repeatStopped = true;
          if (active.run) this.#stopRepeatedAnswer(active);
          return;
        }
        break;
      case "text-delta":
        active.stepAnswered = true;
        break;
      case "step-completed":
        if (active.stepAnswered || active.answerPasses) active.answerPasses++;
        if (this.#sdkSession.isAlive()) void this.#measureContext(active);
        break;
      case "turn-ended":
      case "user-message-appended":
      case "partial-tool-call":
      case "tool-call-started":
      case "tool-call-delta":
      case "tool-call-completed":
      case "summary-started":
      case "summary-completed":
        active.stepAnswered = false;
        active.answerPasses = 0;
    }
    if (update.type === "turn-ended") {
      active.turnEnded = true;
      if (update.usage) {
        active.usage = accumulateCursorUsage(active.usage, update.usage);
      }
    } else if (
      update.type === "step-started" ||
      update.type === "user-message-appended" ||
      update.type === "text-delta" ||
      update.type === "thinking-delta" ||
      update.type === "partial-tool-call" ||
      update.type === "tool-call-started" ||
      update.type === "tool-call-delta"
    ) {
      active.turnEnded = false;
    }

    this.#ensureRunStarted(active);

    switch (update.type) {
      case "text-delta": {
        this.#flushReasoning(active);
        if (active.assistantText.length === 0) {
          active.assistantReply = new CursorTransportFailure();
        }
        active.assistantReply.push(update.text);
        active.assistantText += update.text;
        if (update.text) this.#publish({ data: { text: update.text }, type: "assistant.delta" });
        return;
      }
      case "thinking-delta": {
        this.#flushAssistant(active);
        const visibleBefore = active.reasoningText.trim().length > 0;
        active.reasoningText += update.text;
        if (active.reasoningText.trim().length === 0) return;
        const blockId = `cursor-reasoning-${active.reasoningBlocks}`;
        const live = visibleBefore ? update.text : active.reasoningText;
        if (live) this.#publish({ data: { blockId, text: live }, type: "reasoning.delta" });
        return;
      }
      case "thinking-completed": {
        this.#flushReasoning(active);
        return;
      }
      case "tool-call-started":
      case "partial-tool-call":
      case "tool-call-completed": {
        this.#flushAssistant(active);
        this.#flushReasoning(active);
        this.#handleToolCallUpdate(
          active,
          update.callId,
          update.toolCall,
          update.type === "tool-call-completed",
          update.type === "partial-tool-call",
        );
        return;
      }
      case "tool-call-delta": {
        this.#handleSubagentDelta(active, update.callId, update.taskUpdate);
        return;
      }
      case "shell-tool-call-delta":
      case "shell-output-delta": {
        const callId =
          update.type === "shell-tool-call-delta"
            ? update.callId
            : typeof update.event.toolCallId === "string"
              ? update.event.toolCallId
              : undefined;
        const shells = [...active.tools.values()].filter((item) => item.toolCall.type === "shell");
        const target = callId
          ? active.tools.get(callId)
          : shells.length === 1
            ? shells[0]
            : undefined;
        if (!target || target.toolCall.type !== "shell") return;
        const chunk =
          update.type === "shell-tool-call-delta"
            ? update.content
            : readShellOutputChunk(update.event);
        if (chunk.length === 0) return;
        target.streamedOutput += chunk;
        if (target.streamedOutput.length > cursorStreamedOutputMaxChars * 2) {
          target.streamedOutput = target.streamedOutput.slice(-cursorStreamedOutputMaxChars);
        }
        this.#publish({
          data: { callId: target.callId, text: chunk },
          type: "tool.delta",
        });
        return;
      }
      case "summary-started": {
        this.#publish({
          data: { reason: active.compacted ? "manual" : "automatic", status: "running" },
          type: "run.compaction",
        });
        return;
      }
      case "summary-completed": {
        const failed = update.failed === true;
        if (!failed) {
          active.compacted = true;
          this.#guidanceDelivered = false;
          this.#lastMachineAccessNotice = undefined;
        }
        this.#publish({
          data: {
            reason: active.compacted ? "manual" : "automatic",
            status: failed ? "failed" : "created",
          },
          type: "run.compaction",
        });
        return;
      }
      case "step-completed":
      case "turn-ended": {
        this.#flushAssistant(active);
        this.#flushReasoning(active);
        return;
      }
      default:
        return;
    }
  }

  #handleToolCallUpdate(
    active: ActiveTurn,
    callId: string,
    toolCall: ToolCall,
    completed: boolean,
    partial: boolean,
  ): void {
    if (toolCall.type === "task") {
      if (partial) return;
      this.#handleTaskSubagent(active, callId, toolCall, completed);
      return;
    }

    if (active.completedTools.has(callId)) return;

    const identity = cursorToolIdentity(toolCall);
    const args = cursorToolArguments(toolCall);
    const existing = active.tools.get(callId);
    if (!existing) {
      active.tools.set(callId, {
        callId,
        identity,
        streamedOutput: "",
        toolCall,
      });
      this.#publish({
        data: {
          arguments: args,
          callId,
          ...(partial ? { provisional: true } : {}),
          tool: identity,
        },
        type: "tool.started",
      });
    } else {
      existing.toolCall = toolCall;
    }

    if (!completed) return;
    const record = active.tools.get(callId);
    active.tools.delete(callId);
    active.completedTools.add(callId);
    const isError = cursorToolFailed(toolCall);
    const rawOutput = cursorToolOutput(toolCall, record?.streamedOutput ?? "");
    const output =
      identity.name === imageGenerationToolName
        ? ToolOutputSchema.parse(rawOutput)
        : toolOutputWithImages(rawOutput, this.#context.imageStore);
    this.#publish({
      data: {
        callId,
        isError,
        output:
          toolCall.type === "shell" &&
          toolCall.result?.status === "success" &&
          Number.isSafeInteger(toolCall.result.value.exitCode)
            ? { ...output, exitCode: toolCall.result.value.exitCode }
            : output,
      },
      type: "tool.completed",
    });
  }

  #handleTaskSubagent(
    active: ActiveTurn,
    callId: string,
    toolCall: Extract<ToolCall, { readonly type: "task" }>,
    completed: boolean,
  ): void {
    const existing = active.subagents.get(callId);
    if (!existing) {
      active.subagents.set(callId, {
        callId,
        reasoningText: "",
        streamedText: [],
      });
      active.subagentNodes.open(callId, {
        ...(toolCall.args.model?.trim() ? { model: toolCall.args.model.trim() } : {}),
        nativeRef: callId,
        originCallId: callId,
        prompt: toolCall.args.prompt,
        title: toolCall.args.description || "Subagent",
      });
    } else if (toolCall.args.description || toolCall.args.model) {
      active.subagentNodes.update(callId, {
        ...(toolCall.args.model?.trim() ? { model: toolCall.args.model.trim() } : {}),
        ...(toolCall.args.description ? { title: toolCall.args.description } : {}),
      });
    }

    if (!completed) return;
    const state = active.subagents.get(callId);
    if (state && state.reasoningText.trim().length > 0) {
      active.subagentNodes.reasoning(
        callId,
        `${callId}:reasoning`,
        truncateCursorReasoning(state.reasoningText),
      );
      state.reasoningText = "";
    }
    const success = toolCall.result?.status === "success" ? toolCall.result.value : undefined;
    const stepTexts = [
      ...assistantTextsFromConversationSteps(success?.conversationSteps ?? []),
      ...(typeof success?.resultSuffix === "string" && success.resultSuffix.trim().length > 0
        ? [success.resultSuffix]
        : []),
    ];
    const finalText = stepTexts.join("\n").trim();
    if (finalText.length > 0) {
      active.subagentNodes.message(callId, finalText);
    }
    active.subagentNodes.complete(
      callId,
      cursorToolFailed(toolCall) ? "failed" : "completed",
      finalText.length > 0 ? { result: finalText } : undefined,
    );
    active.subagents.delete(callId);
  }

  #handleSubagentDelta(
    active: ActiveTurn,
    callId: string,
    taskUpdate: Extract<InteractionUpdate, { readonly type: "tool-call-delta" }>["taskUpdate"],
  ): void {
    const state = active.subagents.get(callId);
    if (!state) return;
    switch (taskUpdate.type) {
      case "text-delta":
        state.streamedText.push(taskUpdate.text);
        if (taskUpdate.text.trim()) {
          active.subagentNodes.progress(callId, state.streamedText.join("").slice(-300));
        }
        return;
      case "thinking-delta":
        state.reasoningText += taskUpdate.text;
        return;
      case "thinking-completed":
        if (state.reasoningText.trim().length > 0) {
          active.subagentNodes.reasoning(
            callId,
            `${callId}:reasoning:${Date.now()}`,
            truncateCursorReasoning(state.reasoningText),
          );
          state.reasoningText = "";
        }
        return;
      case "tool-call-started":
        active.subagentNodes.progress(callId, `Running ${taskUpdate.toolCall.type}…`);
        return;
      default:
        return;
    }
  }

  #flushAssistant(active: ActiveTurn): void {
    if (active.assistantText.length === 0) return;
    const text = active.assistantText;
    active.assistantText = "";
    this.#publish({
      data: { content: [{ text, type: "text" }], messageId: createId("message") },
      type: "assistant.message",
    });
  }

  #flushReasoning(active: ActiveTurn): void {
    if (active.reasoningText.length === 0) return;
    const blockId = `cursor-reasoning-${active.reasoningBlocks}`;
    active.reasoningBlocks += 1;
    const text = truncateCursorReasoning(active.reasoningText);
    active.reasoningText = "";
    if (text.trim().length > 0) {
      this.#publish({ data: { blockId, text }, type: "reasoning.completed" });
    }
  }

  async #measureContext(active: ActiveTurn, final = false) {
    const contextUsage = await this.#sdkSession.readContextUsage().catch(() => undefined);
    if (
      active === this.#activeTurn &&
      (!active.finalized || final) &&
      contextUsage &&
      contextUsage.maxTokens > 0
    ) {
      this.#publish({
        data: {
          measuredAt: Date.now(),
          promptCacheTtlMs: null,
          requestStartedAt: active.startedAtMs,
          usedTokens: Math.max(0, Math.round(contextUsage.usedTokens)),
          windowTokens: Math.round(contextUsage.maxTokens),
        },
        type: "run.context-measured",
      });
    }
  }

  async #finalizeTurn(
    active: ActiveTurn,
    status: "completed" | "interrupted" | "failed",
    failure?: { readonly code: string; readonly message: string; readonly retryable: boolean },
  ): Promise<void> {
    if (active.finalized) return;
    active.finalized = true;

    this.#flushReasoning(active);
    this.#flushAssistant(active);

    // Complete any unfinished tool calls cleanly before terminal event.
    for (const [callId, record] of active.tools.entries()) {
      active.completedTools.add(callId);
      const output = toolOutputWithImages(
        cursorToolOutput(record.toolCall, record.streamedOutput),
        this.#context.imageStore,
      );
      this.#publish({
        data: { callId, isError: status !== "completed", output },
        type: "tool.completed",
      });
    }
    active.tools.clear();
    active.subagentNodes.endAll(status === "completed" ? "interrupted" : status);
    active.subagents.clear();

    // Publish context measurement and turn usage before terminal event.
    if (this.#sdkSession.isAlive()) {
      await this.#measureContext(active, true);
    }
    if (active.usage) {
      this.#publish({ data: active.usage, type: "run.usage" });
      active.usage = undefined;
    }

    if (!this.#publisher.claimTerminal(active)) return;
    if (status === "failed") {
      const resolvedFailure = failure ?? {
        code: cursorFailureCode,
        message: "Cursor turn failed",
        retryable: false,
      };
      this.#publish(
        runFailedEvent({
          ...resolvedFailure,
          message: redactNetworkCredentials(resolvedFailure.message, active.diagnosticSecrets),
        }),
      );
      return;
    }
    if (status === "completed") this.#ensureRunStarted(active);
    this.#publish(runEndedEvent(status));
  }

  #ensureRunStarted(active: ActiveTurn): void {
    if (active.started) return;
    active.started = true;
    this.#publish(runStartedEvent());
  }

  #publish(event: HarnessEvent): void {
    if (this.#publisher.streamClosed) return;
    try {
      this.#publisher.publish(event);
    } catch (error) {
      const failure = toHarnessError(error, "Cursor event buffer failed");
      this.#publisher.latchUnusable(failure);
      const active = this.#activeTurn;
      if (active) {
        active.finalized = true;
        this.#publisher.claimTerminal(active);
      }
      void this.#sdkSession.close().catch(() => undefined);
      throw failure;
    }
  }

  async #stop(notifyOwner: boolean): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    const active = this.#activeTurn;
    if (active && !active.finalized) active.interruptRequested = true;
    try {
      await Promise.all(
        [...this.#shells].map((id) =>
          this.#sdkSession.stopBackgroundShell(id).catch(() => undefined),
        ),
      );
      this.#shells.clear();
      await active?.run?.cancel().catch(() => undefined);
      await this.#sdkSession.close().catch(() => undefined);
      await this.#protocolLogger.close().catch(() => undefined);
    } finally {
      if (active && !active.finalized) {
        await this.#finalizeTurn(active, "interrupted").catch(() => undefined);
      }
      this.#publisher.closeStream();
      if (notifyOwner) this.#onClose(this);
    }
  }

  #assertUsable(): void {
    if (this.#closed) {
      throw new OpensteerError({ code: "harness_error", message: "Cursor session is closed" });
    }
    if (this.#publisher.unusable) throw this.#publisher.unusable;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function validateProviderReference(reference: string): string {
  const value = reference.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Invalid Cursor provider session reference",
    });
  }
  return value;
}

function isResumeFailureAfterTurnEnded(active: ActiveTurn, result: DeserializedRunResult): boolean {
  return (
    active.turnEnded &&
    result.status === "error" &&
    postTurnEndedResumeFailureMessages.has(result.error?.message ?? "")
  );
}

function resolveTerminalStatus(
  active: ActiveTurn,
  result: DeserializedRunResult,
): "completed" | "interrupted" | "failed" {
  if (active.interruptRequested) return "interrupted";
  switch (result.status) {
    case "finished":
      return "completed";
    case "cancelled":
      return "interrupted";
    case "error":
      return isResumeFailureAfterTurnEnded(active, result) ? "completed" : "failed";
  }
}

function classifyCursorFailure(
  error: unknown,
  modelSelection: Pick<ModelSelection, "modelId" | "nativeModelId">,
): { readonly code: string; readonly message: string; readonly retryable: boolean } {
  if (isCursorUsageLimitError(error)) {
    const message =
      error instanceof CursorAgentSdkRunnerError
        ? cursorSdkFailureMessage(error)
        : error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "Cursor reported that this account has reached its usage limit.";
    return { code: harnessUsageLimitFailureCode, message, retryable: false };
  }
  if (isCursorAuthenticationError(error)) {
    const message =
      error instanceof CursorAgentSdkRunnerError
        ? cursorSdkFailureMessage(error)
        : error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "Cursor authentication failed. Sign in again.";
    return { code: cursorAuthenticationFailureCode, message, retryable: false };
  }
  const cause = error instanceof CursorAgentSdkRunnerError ? error.cause : error;
  if (
    isCursorSdkError(cause, "ConfigurationError") &&
    cause instanceof Error &&
    cause.message.startsWith("Cannot use this model:")
  ) {
    const model = modelSelection.nativeModelId ?? modelSelection.modelId;
    return {
      code: "bad_request",
      message: `Cursor cannot run the model "${model}". Choose a model available in your Cursor account.`,
      retryable: false,
    };
  }
  if (error instanceof OpensteerError) {
    return {
      code: error.code === "harness_error" ? cursorFailureCode : error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }
  if (error instanceof CursorAgentSdkRunnerError) {
    const retryable =
      cause instanceof Error &&
      (cause.name === "NetworkError" ||
        /ConnectError|RetriableError|ECONNRESET|ETIMEDOUT/iu.test(cause.message));
    return {
      code: cursorFailureCode,
      message: cursorSdkFailureMessage(error),
      retryable,
    };
  }
  return {
    code: cursorFailureCode,
    message:
      error instanceof Error && error.message.trim() ? error.message.trim() : "Cursor turn failed",
    retryable: false,
  };
}

function accumulateCursorUsage(
  previous: RunUsage | undefined,
  next: {
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens?: number | undefined;
  },
): RunUsage {
  return {
    cachedInputTokens: (previous?.cachedInputTokens ?? 0) + next.cacheReadTokens,
    cacheWriteTokens: (previous?.cacheWriteTokens ?? 0) + next.cacheWriteTokens,
    inputTokens: (previous?.inputTokens ?? 0) + next.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + next.outputTokens,
  };
}

function cursorToolIdentity(toolCall: ToolCall): ToolIdentity {
  if (toolCall.type === "mcp") {
    return opensteerToolIdentity(toolCall.args.providerIdentifier, toolCall.args.toolName);
  }
  return {
    name: toolCall.type,
    namespace: "cursor",
  };
}

function cursorToolArguments(toolCall: ToolCall): Record<string, unknown> {
  if (toolCall.type === "mcp") {
    const inner = toolCall.args.args;
    return typeof inner === "object" && inner !== null && !Array.isArray(inner)
      ? (inner as Record<string, unknown>)
      : {};
  }
  const raw = toolCall.args as unknown;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function cursorToolFailed(toolCall: ToolCall): boolean {
  if (toolCall.result?.status === "error") return true;
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    return toolCall.result.value.exitCode !== 0;
  }
  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    return toolCall.result.value.isError === true;
  }
  return false;
}

function cursorToolOutput(toolCall: ToolCall, streamedOutput: string): unknown {
  if (!toolCall.result) return streamedOutput ? { output: streamedOutput } : {};
  if (toolCall.type === "mcp" && toolCall.result.status === "success") {
    const mcpValue = toolCall.result.value;
    return {
      ...mcpValue,
      content: mcpValue.content.flatMap((block) => {
        const blocks: unknown[] = [];
        if (block.text !== undefined) blocks.push({ text: block.text.text, type: "text" });
        if (block.image !== undefined) {
          blocks.push({
            data: block.image.data,
            mimeType: block.image.mimeType,
            type: "image",
          });
        }
        return blocks;
      }),
    };
  }
  // The call names only the file: what changed in it is in the result.
  if (
    toolCall.type === "edit" &&
    toolCall.result.status === "success" &&
    toolCall.result.value.diffString
  )
    return toolCall.result.value.diffString;
  if (toolCall.result.status === "success") return toolCall.result.value;
  return (
    toolCall.result.error ??
    (streamedOutput ? { output: streamedOutput } : { error: "Tool failed" })
  );
}

function readShellOutputChunk(event: Readonly<Record<string, unknown>>): string {
  if (event.case !== "stdout" && event.case !== "stderr") return "";
  const value = event.value;
  if (typeof value !== "object" || value === null || !("data" in value)) return "";
  const data = (value as { data?: unknown }).data;
  return typeof data === "string" ? data : "";
}

function assistantTextsFromConversationSteps(steps: readonly unknown[]): readonly string[] {
  return steps.flatMap((step) => {
    if (typeof step !== "object" || step === null) return [];
    const record = step as Record<string, unknown>;
    if (record.type === "assistantMessage") {
      const msg = record.message as Record<string, unknown> | undefined;
      return typeof msg?.text === "string" && msg.text.length > 0 ? [msg.text] : [];
    }
    const nested = record.assistantMessage as Record<string, unknown> | undefined;
    return typeof nested?.text === "string" && nested.text.length > 0 ? [nested.text] : [];
  });
}

function truncateCursorReasoning(text: string): string {
  return text.length > cursorReasoningMaxLength
    ? `${text.slice(0, cursorReasoningMaxLength)}…`
    : text;
}
