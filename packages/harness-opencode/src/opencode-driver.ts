import { workerEligibility } from "@opensteer/harness";
import { setTimeout as delay } from "node:timers/promises";
import {
  attachmentMaxBytes,
  attachmentImageMaxPixels,
  attachmentNativeImageMediaTypes,
  canonicalModelReference,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  modelDisplayName,
  OpensteerError,
  opencodeLightModelFamilies,
  type HarnessInstanceId,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  assertFreshProviderSessionContext,
  attachLabSubProviders,
  compatibleEndpointFailureDetail,
  CompatibleEndpointHttpError,
  compatibleEndpointHost,
  discoverCompatibleEndpointModels,
  HarnessSessionRegistry,
  importModelServerSettingsKey,
  modelServerSettingsKey,
  modelServerSettingsMethod,
  modelServerSettingsMethodId,
  reasoningEffortLabel,
  resolveLightModel,
  secretInputAuthentication,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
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
  type HarnessProviderStoreScope,
  type HarnessSession,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { maxHarnessModelsPerCatalog } from "@opensteer/protocol";
import { OpencodeHarnessConfigSchema, type OpencodeHarnessConfig } from "./config.js";
import {
  opencodeInspectionConfiguration,
  opencodeIsolatedProfileDetail,
  writeOpencodeConfigurationFile,
} from "./configuration.js";
import {
  opencodeCacheHome,
  opencodeDataHome,
  opencodeInspectionConfigHome,
  opencodeStateHome,
  readOpencodeAuthKey,
  removeOpencodeAuthEntry,
  removeOpencodeProfileCredentials,
  syncCredentials,
  writeOpencodeAuthEntry,
} from "./credentials.js";
import { harnessFailure, OpencodeProtocolError } from "./failures.js";
import { OpencodeHarnessSession, type OpencodeSessionMode } from "./opencode-session.js";
import type { ModelInfo } from "./protocol.js";
import {
  OpencodeServer,
  type OpencodeTransportSettings,
  type RunningOpencodeServer,
} from "./server.js";
import {
  opencodeApiKeySetupMethodId,
  opencodeCompatibleSourceId,
  opencodeProviderId,
  opencodeSetupMethods,
  opencodeSource,
  opencodeSources,
  opencodeZenSourceId,
} from "./sources.js";
import { generateOpencodeText } from "./text-generation.js";

/** Every OpenCode adapter runs with the same provider capabilities. */
const opencodeHarnessCapabilities: HarnessCapabilities = Object.freeze({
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
  // OpenCode hands an MCP tool result's content straight to the AI SDK, so an
  // image content block reaches the model as an image.
  mcpImageContent: true,
  // A Run's server reads `AGENTS.md` (or `CLAUDE.md`) from the Workspace up to its project root.
  readsWorkingFolderInstructions: true,
  resume: true,
  steering: true,
  toolCalls: true,
  userInput: true,
  // One server serves a session's Runs; its tokens are the Runner proxy's,
  // which the Runner points at each Run.
  warmReuse: true,
});

const opencodeCompatibleModelsTimeoutMs = 5_000;
export interface OpencodeHarnessDependencies {
  readonly transport?: OpencodeTransportSettings;
  readonly interruptTimeoutMs?: number;
  /** The `opencode` binary this distribution staged. */
  readonly executable: string;
  /** Arguments that precede `serve`; the tests point the driver at a fake server. */
  readonly arguments?: readonly string[];
  /** How a compatible endpoint's model list is fetched; injected by tests. */
  readonly fetchModels?: typeof fetch;
  /** Where model server apps keep their own settings; the Runner's home by default. */
  readonly modelServerHome?: string;
}

export class OpencodeHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("opencode");
  readonly sources = opencodeSources;
  /**
   * Three modes, each an explicit `permission` table. `auto` is not declared:
   * it needs a routine/non-routine judgement, and OpenCode's rules are per tool
   * and per glob with nothing in between.
   */
  readonly accessModes = [
    "approval-required",
    "auto-accept-edits",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = opencodeHarnessCapabilities;
  readonly configSchema = OpencodeHarnessConfigSchema;
  /**
   * OpenCode keeps every conversation in one sqlite database inside the XDG
   * data home, under a single profile, so a store is
   * exactly one profile and two profiles are mutually unresumable.
   */
  readonly providerStoreScope: HarnessProviderStoreScope = { kind: "profile" };
  readonly #dependencies: OpencodeHarnessDependencies;

  constructor(dependencies: OpencodeHarnessDependencies) {
    this.#dependencies = dependencies;
  }

  // No `modelCommandLaunch`: OpenCode has no command sandbox to replay, so the
  // machine-access allowance on its catalog entry is a measured fact rather
  // than a probed one.

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection = { methodId: opencodeApiKeySetupMethodId },
  ): Promise<HarnessAuthenticationStart> {
    const config = OpencodeHarnessConfigSchema.parse(context.config);
    if (selection.connectionSlot && selection.connectionSlot !== "primary") {
      throw new OpensteerError({ code: "bad_request", message: "Unknown OpenCode connection" });
    }
    const importing =
      context.sourceId === opencodeCompatibleSourceId &&
      selection.methodId === modelServerSettingsMethodId;
    if (selection.methodId !== opencodeApiKeySetupMethodId && !importing) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown OpenCode setup method" });
    }
    if (!opencodeSource(context.sourceId)) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown OpenCode source" });
    }
    if (context.providerState.kind !== "isolated") {
      throw new OpensteerError({ code: "bad_request", message: opencodeIsolatedProfileDetail });
    }
    const providerId = opencodeProviderId(context.sourceId);
    if (importing) {
      await importModelServerSettingsKey(
        config,
        (key) => writeOpencodeAuthEntry(context.providerState, providerId, key),
        {
          ...(this.#dependencies.fetchModels ? { fetch: this.#dependencies.fetchModels } : {}),
          ...(this.#dependencies.modelServerHome
            ? { home: this.#dependencies.modelServerHome }
            : {}),
          signal: context.signal,
        },
      );
      return { status: "ready" };
    }
    return secretInputAuthentication({
      cancelledDetail: "The API key was not entered",
      engineLabel: "OpenCode",
      inputLabel: `${opencodeSource(context.sourceId)?.label ?? "Provider"} API key`,
      requiredMessage: "API key is required",
      store: async (key) => {
        await writeOpencodeAuthEntry(context.providerState, providerId, key);
      },
      storeFailedDetail: "The API key could not be stored",
    });
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection = {},
  ): Promise<void> {
    OpencodeHarnessConfigSchema.parse(context.config);
    if (selection.connectionSlot && selection.connectionSlot !== "primary") {
      throw new OpensteerError({ code: "bad_request", message: "Unknown OpenCode connection" });
    }
    if (context.providerState.kind !== "isolated") return;
    await removeOpencodeAuthEntry(context.providerState, opencodeProviderId(context.sourceId));
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    // Only an isolated profile has provider files of its own; nothing else is
    // this driver's to delete.
    if (context.providerState.kind !== "isolated") return;
    await removeOpencodeProfileCredentials(context.providerState);
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    const config = OpencodeHarnessConfigSchema.parse(context.config);
    const source = opencodeSource(context.sourceId);
    if (!source) {
      return {
        detail: `OpenCode does not offer the source ${context.sourceId}`,
        status: "unavailable",
      };
    }
    if (context.providerState.kind !== "isolated") {
      return { detail: opencodeIsolatedProfileDetail, status: "unavailable" };
    }
    if (context.sourceId === opencodeCompatibleSourceId && config.baseUrl === undefined) {
      return {
        detail: "This account has no base URL for its OpenAI-compatible endpoint",
        status: "unavailable",
      };
    }
    const providerId = opencodeProviderId(context.sourceId);
    const apiKey = await readOpencodeAuthKey(context.providerState, providerId);
    // OpenCode Zen answers its free models with no credential at all
    // (`request.body.apiKey: "public"`), so an unkeyed Zen account is a working
    // account rather than one waiting to be signed in. A compatible endpoint
    // decides for itself: discovery below asks it without a key.
    if (
      apiKey === undefined &&
      context.sourceId !== opencodeZenSourceId &&
      context.sourceId !== opencodeCompatibleSourceId
    ) {
      return {
        connections: [
          {
            authKind: "api-key",
            connectionSlot: "primary",
            label: opencodeConnectionLabel(source.label, config.baseUrl),
            status: "authentication-required",
          },
        ],
        detail: `Add an API key for ${source.label} before using this account`,
        setupMethods: opencodeSetupMethods(context.sourceId),
        status: "authentication-required",
      };
    }
    if (context.sourceId === opencodeCompatibleSourceId) {
      try {
        const models = await opencodeCompatibleModels(
          config,
          apiKey,
          context.signal,
          this.#dependencies,
        );
        if (models.length === 0) {
          return {
            detail: `${opencodeConnectionLabel(source.label, config.baseUrl)} reported no models`,
            setupMethods: opencodeSetupMethods(context.sourceId),
            status: "unavailable",
          };
        }
        return {
          connections: [
            {
              authKind: apiKey === undefined ? "none" : "api-key",
              connectionSlot: "primary",
              label: opencodeConnectionLabel(source.label, config.baseUrl),
              logoutSupported: apiKey !== undefined,
              status: "connected",
            },
          ],
          detail: `${opencodeConnectionLabel(source.label, config.baseUrl)} is ready`,
          models,
          setupMethods: opencodeSetupMethods(context.sourceId),
          workerEligibility: workerEligibility(apiKey === undefined ? "none" : "api-key"),
          status: "ready",
        };
      } catch (error) {
        if (
          error instanceof CompatibleEndpointHttpError &&
          (error.status === 401 || error.status === 403)
        ) {
          const settingsKey = await modelServerSettingsKey(config, {
            ...(this.#dependencies.fetchModels ? { fetch: this.#dependencies.fetchModels } : {}),
            ...(this.#dependencies.modelServerHome
              ? { home: this.#dependencies.modelServerHome }
              : {}),
            signal: context.signal,
          });
          return {
            connections: [
              {
                authKind: "api-key",
                connectionSlot: "primary",
                label: opencodeConnectionLabel(source.label, config.baseUrl),
                status: "authentication-required",
              },
            ],
            detail:
              apiKey === undefined
                ? `${opencodeConnectionLabel(source.label, config.baseUrl)} needs an API key`
                : `${opencodeConnectionLabel(source.label, config.baseUrl)} rejected the API key`,
            setupMethods: [
              ...(settingsKey === undefined ? [] : [modelServerSettingsMethod(config.runtime)]),
              ...opencodeSetupMethods(context.sourceId),
            ],
            status: "authentication-required",
          };
        }
        return {
          detail: compatibleEndpointFailureDetail(
            opencodeConnectionLabel(source.label, config.baseUrl),
            error,
          ),
          setupMethods: opencodeSetupMethods(context.sourceId),
          status: "unavailable",
        };
      }
    }
    let server: RunningOpencodeServer | undefined;
    try {
      await writeOpencodeConfigurationFile(
        opencodeInspectionConfigHome(context.providerState),
        opencodeInspectionConfiguration({
          baseUrl: config.baseUrl,
          providerId,
          sourceId: context.sourceId,
        }),
      );
      server = await OpencodeServer.start({
        ...(this.#dependencies.arguments ? { args: this.#dependencies.arguments } : {}),
        cacheHome: opencodeCacheHome(context.providerState),
        transport: this.#dependencies.transport,
        configHome: opencodeInspectionConfigHome(context.providerState),
        dataHome: opencodeDataHome(context.providerState),
        environment: context.environment,
        executable: this.#dependencies.executable,
        signal: context.signal,
        stateHome: opencodeStateHome(context.providerState),
        workingDirectory: context.workingDirectory,
      });
      const api = server.api(context.workingDirectory).withSignal(context.signal);
      await syncCredentials(api, context.providerState, (secret) => server?.secrets.push(secret));
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]);
      const bounded = api.withSignal(signal);
      let available: ModelInfo[] = [];
      while (!available.length) {
        try {
          available = (await bounded.models()).filter((model) => model.providerID === providerId);
          if (!available.length) await delay(250, undefined, { signal });
        } catch (error) {
          if (context.signal.aborted || !signal.aborted) throw error;
          break;
        }
      }
      const enabled = available.filter((model) => model.enabled !== false);
      const defaultModel = enabled.length ? await api.defaultModel() : null;
      if (available.length === 0) {
        return {
          detail: `OpenCode reported no models for ${opencodeConnectionLabel(source.label, config.baseUrl)}`,
          setupMethods: opencodeSetupMethods(context.sourceId),
          status: "unavailable",
        };
      }
      if (enabled.length === 0) {
        return {
          connections: [
            {
              authKind: "api-key",
              connectionSlot: "primary",
              label: opencodeConnectionLabel(source.label, config.baseUrl),
              status: "authentication-required",
            },
          ],
          detail: `OpenCode has no credential for ${source.label}`,
          setupMethods: opencodeSetupMethods(context.sourceId),
          status: "authentication-required",
        };
      }
      const models = opencodeCatalogModels(enabled, defaultModel?.id, context.sourceId);
      if (models.length === 0) {
        return {
          detail: `OpenCode reported no models for ${opencodeConnectionLabel(source.label, config.baseUrl)}`,
          setupMethods: opencodeSetupMethods(context.sourceId),
          status: "unavailable",
        };
      }
      const grouped = attachLabSubProviders(models);
      return {
        connections: [
          {
            authKind: "api-key",
            connectionSlot: "primary",
            label: opencodeConnectionLabel(source.label, config.baseUrl),
            ...(apiKey === undefined ? {} : { logoutSupported: true }),
            status: "connected",
          },
        ],
        detail: `${opencodeConnectionLabel(source.label, config.baseUrl)} is ready`,
        models: grouped.models,
        ...(grouped.subProviders.length > 0 ? { subProviders: grouped.subProviders } : {}),
        lightModel: opencodeLightModel(enabled, providerId, context.sourceId),
        setupMethods: opencodeSetupMethods(context.sourceId),
        workerEligibility: workerEligibility(apiKey === undefined ? "none" : "api-key"),
        status: "ready",
      };
    } catch (error) {
      if (error instanceof OpensteerError && error.details?.testedVersion !== undefined) {
        return { detail: error.message, status: "unavailable" };
      }
      if (context.signal.aborted) throw error;
      return {
        detail: harnessFailure(error, "OpenCode account inspection failed", server?.secrets ?? [])
          .message,
        status: "unavailable",
      };
    } finally {
      await server?.stop().catch(() => undefined);
    }
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    const config = OpencodeHarnessConfigSchema.parse(context.config);
    if (!opencodeSource(context.sourceId)) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown OpenCode source" });
    }
    return new OpencodeHarnessAdapter(
      context.instanceId,
      config,
      context.sourceId,
      this.#dependencies,
      context.log,
    );
  }
}

class OpencodeHarnessAdapter implements HarnessAdapter {
  readonly capabilities = opencodeHarnessCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #config: OpencodeHarnessConfig;
  readonly #sourceId: string;
  readonly #dependencies: OpencodeHarnessDependencies;
  readonly #log: HarnessLog | undefined;
  readonly #sessions = new HarnessSessionRegistry<OpencodeHarnessSession>("OpenCode");

  constructor(
    instanceId: HarnessInstanceId,
    config: OpencodeHarnessConfig,
    sourceId: string,
    dependencies: OpencodeHarnessDependencies,
    log?: HarnessLog,
  ) {
    this.instanceId = instanceId;
    this.#config = config;
    this.#sourceId = sourceId;
    this.#dependencies = dependencies;
    this.#log = log;
  }

  async generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    return generateOpencodeText(
      { context, modelSelection, prompt, signal },
      this.#config,
      this.#sourceId,
      this.#dependencies,
    );
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    // OpenCode mints the session id, so the reference is only known once the
    // server has answered.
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

  #open(
    context: HarnessSessionContext,
    mode: OpencodeSessionMode,
  ): Promise<OpencodeHarnessSession> {
    return OpencodeHarnessSession.open(
      this.#config,
      this.#sourceId,
      {
        ...this.#dependencies,
        compatibleModels: (config, key, signal, nativeModelId) =>
          opencodeCompatibleModels(config, key, signal, this.#dependencies, nativeModelId),
      },
      context,
      mode,
      (closed) => this.#sessions.release(closed),
      this.#log,
    );
  }
}

function opencodeLightModel(models: readonly ModelInfo[], providerId: string, sourceId: string) {
  const families = opencodeLightModelFamilies(providerId);
  const ranking = families.flatMap((family) =>
    models
      .filter((model) => model.family === family)
      .sort((a, b) => (b.time?.released ?? 0) - (a.time?.released ?? 0) || b.id.localeCompare(a.id))
      .map((model) => ({
        modelId: canonicalModelReference(model.id, sourceId).modelId,
        options: { effort: "low" },
      })),
  );
  return resolveLightModel(opencodeCatalogModels(models, undefined, sourceId), ranking);
}

function opencodeCatalogModels(
  models: readonly ModelInfo[],
  defaultModelId: string | undefined,
  sourceId: string,
): readonly HarnessModelDescriptor[] {
  const descriptors: HarnessModelDescriptor[] = [];
  const canonicalIndexes = new Map<string, number>();
  for (const model of models) {
    if (model.enabled === false) continue;
    const reference = canonicalModelReference(model.id, sourceId);
    const modelId = ModelIdSchema.safeParse(reference.modelId);
    const providerId = ModelProviderIdSchema.safeParse(reference.providerId);
    if (!modelId.success || !providerId.success) continue;
    const key = JSON.stringify([providerId.data, modelId.data]);
    const variants = model.variants?.map((variant) => variant.id) ?? [];
    const acceptsImages = model.capabilities?.input?.includes("image");
    const descriptor = {
      // OpenCode's own capability is the only thing that knows, and it is
      // also what OpenCode checks before passing an image on; a model without
      // one leaves this absent rather than guessing.
      ...(acceptsImages === undefined ? {} : { acceptsImages }),
      ...(model.limit?.context === undefined ? {} : { contextWindow: model.limit.context }),
      ...(model.limit?.output === undefined ? {} : { maxOutputTokens: model.limit.output }),
      displayName: model.name ?? modelDisplayName(reference.modelId),
      isDefault: model.id === defaultModelId,
      modelId: modelId.data,
      // The gateway's own spelling is what a Run must send back, always,
      // even when it equals the canonical id: the canonical pair only
      // groups this model with the same model served elsewhere.
      nativeModelId: model.id,
      options:
        variants.length > 0
          ? [
              {
                id: "effort",
                label: "Reasoning",
                type: "select" as const,
                values: variants.map((variant) => ({
                  label: reasoningEffortLabel(variant),
                  value: variant,
                })),
              },
            ]
          : [],
      providerId: providerId.data,
    } satisfies HarnessModelDescriptor;
    const existingIndex = canonicalIndexes.get(key);
    if (existingIndex === undefined) {
      canonicalIndexes.set(key, descriptors.length);
      descriptors.push(descriptor);
    } else if (descriptor.isDefault && !descriptors[existingIndex]?.isDefault) {
      // Canonical aliases are one selectable model. Prefer the endpoint's
      // declared default spelling, because that is the native route it chose.
      descriptors[existingIndex] = descriptor;
    }
  }
  return withOpencodeDefault(assertOpencodeCatalogSize(descriptors));
}

function assertOpencodeCatalogSize(
  descriptors: readonly HarnessModelDescriptor[],
): readonly HarnessModelDescriptor[] {
  if (descriptors.length <= maxHarnessModelsPerCatalog) return descriptors;
  throw new OpencodeProtocolError(
    `OpenCode reported ${descriptors.length} models, exceeding Opensteer's complete-catalog limit of ${maxHarnessModelsPerCatalog}`,
  );
}

/**
 * A catalog always names one default. OpenCode's per-provider default can be a
 * model the list does not contain — an id that failed to canonicalize, or one
 * beyond the catalog cap — and a catalog where nothing is default leaves the
 * client with no model to open on.
 */
function withOpencodeDefault(
  descriptors: readonly HarnessModelDescriptor[],
): readonly HarnessModelDescriptor[] {
  if (
    descriptors.length === 0 ||
    descriptors.some((model) => model.isDefault && !model.unavailableReason)
  )
    return descriptors;
  const firstAvailable = descriptors.findIndex((model) => !model.unavailableReason);
  return descriptors.map((model, index) => ({ ...model, isDefault: index === firstAvailable }));
}

/**
 * A compatible endpoint's catalog comes from the endpoint itself. OpenCode's
 * own provider list would describe only the models this driver declared in the
 * configuration, which is the one it is about to run rather than the set the
 * account can reach.
 */
async function opencodeCompatibleModels(
  config: OpencodeHarnessConfig,
  apiKey: string | undefined,
  signal: AbortSignal,
  dependencies: OpencodeHarnessDependencies,
  nativeModelId?: string,
): Promise<readonly HarnessModelDescriptor[]> {
  const models = await discoverCompatibleEndpointModels(
    config,
    apiKey === undefined ? { kind: "none" } : { kind: "api-key", apiKey },
    {
      ...(dependencies.fetchModels ? { fetchModels: dependencies.fetchModels } : {}),
      ...(nativeModelId === undefined ? {} : { nativeModelId }),
      signal,
      timeoutMs: opencodeCompatibleModelsTimeoutMs,
    },
  );
  return withOpencodeDefault(assertOpencodeCatalogSize(models));
}

function opencodeConnectionLabel(sourceLabel: string, baseUrl: string | undefined): string {
  return baseUrl === undefined ? sourceLabel : compatibleEndpointHost(baseUrl);
}

function validateProviderReference(reference: string): string {
  const value = reference.trim();
  if (!value || value.length > 2_048 || /[\r\n]/u.test(value)) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Invalid OpenCode provider session reference",
    });
  }
  return value;
}
