import {
  createId,
  heldToolCallTimeoutMs,
  isFreeModel,
  OpensteerError,
  RequestFormAnswersSchema,
  type ExecutionNodeId,
  type PendingRequest,
  type RequestId,
  type RequestResponse,
} from "@opensteer/core";
import {
  boundedDenialNote,
  resolvedInputParts,
  slashInput,
  createProviderProtocolLogger,
  formatRetryBudgetMessage,
  HarnessSteerDeliveryUnknownError,
  initialContinuationContextPrompt,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  TurnPublisher,
  type HarnessEvent,
  type HarnessLog,
  type HarnessModelDescriptor,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSteerInput,
  type ProviderProtocolLogger,
} from "@opensteer/harness";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { isRecord } from "@opensteer/shared/isRecord";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { debuglog, isDeepStrictEqual } from "node:util";
import type { OpencodeApi, OpencodeFormAnswer, OpencodeRemoteMcpConfig, Prompt } from "./api.js";
import type { OpencodeHarnessConfig } from "./config.js";
import {
  materializeOpencodeSkills,
  opencodeAccessModeConfiguration,
  opencodeAgentToolsAuthorizationFile,
  opencodeAgentToolsConfiguration,
  opencodeAgentToolsServer,
  opencodeChildPermissionRules,
  opencodeInstructionsFile,
  opencodeIsolatedProfileDetail,
  opencodeModel,
  opencodeOpensteerToolIds,
  opencodeRunInstructionKey,
  opencodeRunSystemPrompt,
  opencodeSessionInstructionKey,
  opencodeSessionMcpServerName,
  writeOpencodeInstructionsFile,
  type OpencodeCompatibleModelDefinition,
  type OpencodePermissionRule,
} from "./configuration.js";
import { leaveOutOpencodeMcpServers } from "./mcp-servers.js";
import {
  migrateOpencodeAuthFile,
  opencodeCacheHome,
  opencodeDataHome,
  opencodeProfileConfigHome,
  opencodeStateHome,
  readOpencodeAuthKey,
  syncCredentials,
  validateOpencodeModelVariant,
  waitForCatalog,
} from "./credentials.js";
import { OpencodeEventFollower, type OpencodeReconcileContext } from "./event-follower.js";
import {
  freeModelUnreachableFailure,
  harnessFailure,
  OpencodeHttpError,
  OpencodeProtocolError,
  permanentOpencodeFailure,
  providerFailure,
  redactOpencode,
} from "./failures.js";
import { opencodePromptInput } from "./input.js";
import type { OpencodeHarnessDependencies } from "./opencode-driver.js";
import {
  historyClockSkewGraceMs,
  type ModelInfo,
  type ModelRef,
  type OpencodeEvent,
  type OpencodeForm,
  type OpencodeJob,
  type PermissionRequest,
} from "./protocol.js";
import { reconcileTurn } from "./reconcile.js";
import {
  opencodeShellEnvironment,
  type OpencodeServerOptions,
  type RunningOpencodeServer,
} from "./server.js";
import {
  OpencodeServerOwner,
  type OpencodeServerLease,
  type OpencodeServerPool,
} from "./server-owner.js";
import {
  opencodeCompatibleProviderId,
  opencodeCompatibleSourceId,
  opencodeLocalSourceId,
  opencodeZenSourceId,
} from "./sources.js";
import { opencodeApprovalDescriptor } from "./tools.js";
import { OpencodeTurn, type TurnOutcome } from "./turn.js";

interface SessionDependencies extends OpencodeHarnessDependencies {
  readonly serverPool?: OpencodeServerPool;
  readonly compatibleModels: (
    config: OpencodeHarnessConfig,
    key: string | undefined,
    signal: AbortSignal,
    modelId: string,
  ) => Promise<readonly HarnessModelDescriptor[]>;
}

export type OpencodeSessionMode = { type: "start" } | { type: "resume"; reference: string };

type Pending = {
  providerId: string;
  sessionId: string;
} & ({ type: "approval" } | { type: "form"; fields: OpencodeForm["fields"] });

interface RegisteredDynamicMcp {
  readonly server: string;
  readonly directory: string;
  readonly url: string;
  readonly token: string;
}

const debug = debuglog("opensteer:opencode");
const unavailable = "OpenCode session is closed";
const denialMessage = "The user declined this tool call. Continue without running it.";
const interruptTimeoutMs = 10_000;
const promptAbsenceIntervalMs = 1_000;

export class OpencodeHarnessSession implements HarnessSession {
  readonly #publisher = new TurnPublisher();
  readonly events = this.#publisher.events;
  readonly #life = new AbortController();
  readonly #requests = new Map<RequestId, Pending>();
  readonly #answering = new Set<string>();
  readonly #settledRequests = new Set<string>();
  readonly #modelCatalog = new Map<string, ModelInfo>();
  readonly #sessionKey = randomUUID();
  readonly #protocolLogger: ProviderProtocolLogger;
  readonly #owner: OpencodeServerOwner;
  readonly #ownsServerOwner: boolean;
  readonly #stopForAbort = () => {
    void this.stop().catch(() => undefined);
  };

  #lease: OpencodeServerLease | undefined;
  #server: RunningOpencodeServer | undefined;
  #detachStderrLogger: (() => void) | undefined;
  #connection: AbortController | undefined;
  #follower: OpencodeEventFollower | undefined;
  readonly #shells = new Map<
    string,
    {
      callId: string;
      label: string;
      cursor: number;
      output: string;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  readonly #shellExits = new Map<string, number | null | undefined>();
  #reference = "";
  #turn: OpencodeTurn | undefined;
  #nativeWorkMaybeActive = false;
  #stopPromise: Promise<void> | undefined;
  #writtenProfileConfig: Record<string, unknown> | undefined;
  #mcpServerName: string;
  /** Every server this conversation's OpenCode knows, the person's among them. */
  #mcpServers: readonly string[] = [];
  #registeredMcp: RegisteredDynamicMcp | undefined;
  #useStaticMcpFallback = false;
  #fallbackInstructionsFile: string | undefined;
  #skillsDirectory: string | undefined;
  #compatibleModel: OpencodeCompatibleModelDefinition | undefined;
  #renderedSessionInstructions = "";
  #recoveringPromise: Promise<RunningOpencodeServer> | undefined;

  private readonly config: OpencodeHarnessConfig;
  private readonly sourceId: string;
  private readonly dependencies: SessionDependencies;
  private context: HarnessSessionContext;
  private readonly onClose: (session: OpencodeHarnessSession) => void;
  private readonly log: HarnessLog | undefined;

  private constructor(
    config: OpencodeHarnessConfig,
    sourceId: string,
    dependencies: SessionDependencies,
    context: HarnessSessionContext,
    onClose: (session: OpencodeHarnessSession) => void,
    log?: HarnessLog,
  ) {
    this.config = config;
    this.sourceId = sourceId;
    this.dependencies = dependencies;
    this.context = context;
    this.onClose = onClose;
    this.log = log;
    this.#mcpServerName = opencodeSessionMcpServerName(context.threadId);
    this.#protocolLogger = createProviderProtocolLogger({
      directory: context.protocolLogDirectory,
      driver: "opencode",
      sessionKey: context.threadId,
      secrets: [context.agentTools.token],
    });
    const dataHome = opencodeDataHome(context.providerState);
    const stateHome = opencodeStateHome(context.providerState);
    if (dependencies.serverPool) {
      this.#owner = dependencies.serverPool.ownerFor({
        dataHome,
        stateHome,
        ...(dependencies.transport?.idleShutdownMs !== undefined
          ? { idleShutdownMs: dependencies.transport.idleShutdownMs }
          : {}),
      });
      this.#ownsServerOwner = false;
    } else {
      this.#owner = new OpencodeServerOwner({
        dataHome,
        stateHome,
        idleShutdownMs: 0,
      });
      this.#ownsServerOwner = true;
    }

    context.signal.addEventListener("abort", this.#stopForAbort, { once: true });
  }

  static async open(
    config: OpencodeHarnessConfig,
    sourceId: string,
    dependencies: SessionDependencies,
    context: HarnessSessionContext,
    mode: OpencodeSessionMode,
    onClose: (session: OpencodeHarnessSession) => void,
    log?: HarnessLog,
  ): Promise<OpencodeHarnessSession> {
    context.signal.throwIfAborted();
    if ((context.providerState.kind === "ambient") !== (sourceId === opencodeLocalSourceId)) {
      throw new OpensteerError({ code: "forbidden", message: opencodeIsolatedProfileDetail });
    }
    const session = new OpencodeHarnessSession(
      config,
      sourceId,
      dependencies,
      context,
      onClose,
      log,
    );
    try {
      await session.#prepareSessionArtifacts();
      await session.#openServer(mode);
      return session;
    } catch (error) {
      const failure = session.#failure(error, "OpenCode session could not open");
      if (permanentOpencodeFailure(error)) {
        await session.#lease?.releaseAndStopIfIdle().catch(() => undefined);
      }
      await session.#stop(false).catch(() => undefined);
      throw failure;
    }
  }

  get providerSessionReference(): string {
    return this.#reference;
  }

  get usable(): boolean {
    return !this.#life.signal.aborted && !this.#publisher.unusable;
  }

  get engineProcess(): "own" | "shared" {
    return this.#lease?.shared ? "shared" : "own";
  }

  async retireEngine(_reason: string): Promise<void> {
    await this.#lease?.retire();
  }

  async #prepareSessionArtifacts(): Promise<boolean> {
    const context = this.context;
    const selected = opencodeModel(this.sourceId, context.modelSelection);
    const compatible =
      this.sourceId === opencodeCompatibleSourceId
        ? await this.dependencies
            .compatibleModels(
              this.config,
              await readOpencodeAuthKey(context.providerState, opencodeCompatibleProviderId),
              this.#life.signal,
              selected.id,
            )
            .then((models) => models.find((item) => item.nativeModelId === selected.id))
        : undefined;
    if (
      this.sourceId === opencodeCompatibleSourceId &&
      (!compatible?.contextWindow || compatible.unavailableReason)
    ) {
      throw new OpensteerError({
        code: "harness_error",
        message:
          compatible?.unavailableReason ??
          (compatible
            ? `Set the context window for ${selected.id}`
            : `The endpoint no longer lists ${selected.id}`),
      });
    }
    this.#compatibleModel = compatible
      ? {
          modelId: selected.id,
          ...(compatible.contextWindow !== undefined
            ? { modelContextWindow: compatible.contextWindow }
            : {}),
          ...(compatible.maxOutputTokens !== undefined
            ? { modelMaxOutputTokens: compatible.maxOutputTokens }
            : {}),
          ...(compatible.acceptsImages !== undefined
            ? { modelAcceptsImages: compatible.acceptsImages }
            : {}),
        }
      : undefined;

    if (context.providerState.kind === "isolated")
      this.#skillsDirectory = await materializeOpencodeSkills(context);
    const toolIds = opencodeOpensteerToolIds(context.agentTools.tools, this.#mcpServerName);
    this.#renderedSessionInstructions = await writeOpencodeInstructionsFile(
      opencodeInstructionsFile(context),
      context,
      toolIds,
      this.#mcpServerName,
    );

    if (context.providerState.kind === "ambient") return false;
    const { changed, document } = await this.#syncProfileConfig();
    const previous = this.#writtenProfileConfig;
    this.#writtenProfileConfig = document;
    return changed && previous !== undefined;
  }

  async #syncProfileConfig(): Promise<{
    readonly changed: boolean;
    readonly document: Record<string, unknown>;
  }> {
    const context = this.context;
    const selected = opencodeModel(this.sourceId, context.modelSelection);
    const configHome = opencodeProfileConfigHome(context.providerState);
    return this.#owner.syncProfileConfig(configHome, this.#sessionKey, {
      baseUrl: this.config.baseUrl,
      providerId: selected.providerID,
      sourceId: this.sourceId,
      ...(this.#skillsDirectory ? { skillsDirectory: this.#skillsDirectory } : {}),
      ...(this.#fallbackInstructionsFile
        ? { fallbackInstructionsFile: this.#fallbackInstructionsFile }
        : {}),
      ...(this.#compatibleModel ? { compatibleModel: this.#compatibleModel } : {}),
    });
  }

  #buildServerOptions(staticRunConfiguration?: string): OpencodeServerOptions {
    const context = this.context;
    const local = context.providerState.kind === "ambient";
    const shared = context.sharedEngine;
    const environment = Object.fromEntries(
      Object.entries(context.environment)
        .filter(([name]) => !Object.hasOwn(context.commandEnvironment, name) || name === "PATH")
        .map(([name, value]) => [
          name,
          name === "PATH" ? (shared?.environment.PATH ?? value) : value,
        ]),
    );
    return {
      ...(this.dependencies.arguments ? { args: this.dependencies.arguments } : {}),
      ambient: local,
      cacheHome: opencodeCacheHome(context.providerState),
      configHome: opencodeProfileConfigHome(context.providerState),
      dataHome: opencodeDataHome(context.providerState),
      disableModelsFetch: this.sourceId === opencodeCompatibleSourceId,
      environment,
      diagnosticSecrets: [context.agentTools.token],
      executable: this.dependencies.executable,
      mode: "run",
      ...(local
        ? {
            runConfiguration: JSON.stringify({
              ...(staticRunConfiguration ? JSON.parse(staticRunConfiguration) : {}),
              policies: [{ action: "experimental.permission.save", resource: "*", effect: "deny" }],
              // Tasks are never shared from here, whatever the person set for their own sessions.
              share: "disabled",
            }),
          }
        : staticRunConfiguration !== undefined
          ? { runConfiguration: staticRunConfiguration }
          : {}),
      stateHome: opencodeStateHome(context.providerState),
      transport: this.dependencies.transport,
      workingDirectory: shared?.workingDirectory ?? context.workspacePath,
      wrapProcessLaunch: shared?.wrapProcessLaunch ?? context.wrapProcessLaunch,
      protocolLogger: this.#protocolLogger,
    };
  }

  async #acquireServer(
    signal: AbortSignal,
    staticRunConfiguration?: string,
  ): Promise<OpencodeServerLease> {
    const shared = Boolean(this.context.sharedEngine) && !this.#useStaticMcpFallback;
    const lease = await this.#owner.acquire({
      mode: "run",
      shared,
      signal,
      immediateCloseOnRelease: !shared,
      buildOptions: () => this.#buildServerOptions(staticRunConfiguration),
    });
    this.#attachLease(lease);
    return lease;
  }

  #attachLease(lease: OpencodeServerLease): void {
    this.#detachStderrLogger?.();
    this.#lease = lease;
    this.#server = lease.server;
    this.#detachStderrLogger = lease.server.attachProtocolLogger(this.#protocolLogger);
    this.#addSecret(this.context.agentTools.token);
  }

  async #configureDynamicMcp(
    api: OpencodeApi,
    server: RunningOpencodeServer,
    signal: AbortSignal,
  ): Promise<"dynamic" | "fallback-required"> {
    const serverName = opencodeSessionMcpServerName(this.context.threadId);
    const previous = this.#registeredMcp;
    if (
      previous &&
      previous.server === serverName &&
      previous.directory === this.context.workspacePath &&
      previous.url === this.context.agentTools.url &&
      previous.token === this.context.agentTools.token
    ) {
      return "dynamic";
    }
    if (
      previous &&
      (previous.directory !== this.context.workspacePath || previous.server !== serverName)
    ) {
      await server
        .api(previous.directory, this.#protocolLogger)
        .withSignal(AbortSignal.any([signal, AbortSignal.timeout(5_000)]))
        .removeMcp(previous.server)
        .catch(ignoreMcpNotFound);
      this.#registeredMcp = undefined;
    }
    const config: OpencodeRemoteMcpConfig = {
      type: "remote",
      url: this.context.agentTools.url,
      headers: { Authorization: `Bearer ${this.context.agentTools.token}` },
      oauth: false,
      codemode: false,
      timeout: { execution: heldToolCallTimeoutMs },
    };
    try {
      await api.addMcp(serverName, config);
    } catch (error) {
      if (isDynamicMcpUnsupportedError(error)) {
        this.#protocolLogger.logMeta("mcp.dynamic_unsupported_fallback", {
          status: error.status,
          tag: error.tag ?? null,
        });
        return "fallback-required";
      }
      throw error;
    }
    if (!server.capabilities.dynamicMcpImmediateConnect) {
      await delay(250, undefined, { signal });
    }
    await this.#waitForMcpReady(api, serverName, signal);
    this.#mcpServerName = serverName;
    this.#registeredMcp = {
      server: serverName,
      directory: this.context.workspacePath,
      url: this.context.agentTools.url,
      token: this.context.agentTools.token,
    };
    return "dynamic";
  }

  async #waitForMcpReady(api: OpencodeApi, serverName: string, signal: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const bounded = api.withSignal(deadline);
    while (true) {
      const entries = await bounded.mcp();
      const entry = entries.find((candidate) => candidate.name === serverName);
      if (!entry || entry.status.status !== "pending") {
        this.#mcpServers = entries.map(({ name }) => name);
        // This server was already running when the person signed in to one of theirs.
        await Promise.allSettled(
          entries
            .filter(
              ({ name, status }) =>
                status.status === "needs_auth" && this.#owner.mcpServersSignedIn.has(name),
            )
            .map(({ name }) => bounded.connectMcp(name)),
        );
        return;
      }
      await delay(100, undefined, { signal: deadline });
    }
  }

  async #switchToStaticMcpFallback(signal: AbortSignal): Promise<RunningOpencodeServer> {
    this.#useStaticMcpFallback = true;
    this.#mcpServerName = opencodeAgentToolsServer;
    this.#registeredMcp = undefined;
    // Re-render session instructions with the static `opensteer` server name.
    const toolIds = opencodeOpensteerToolIds(this.context.agentTools.tools, this.#mcpServerName);
    this.#renderedSessionInstructions = await writeOpencodeInstructionsFile(
      opencodeInstructionsFile(this.context),
      this.context,
      toolIds,
      this.#mcpServerName,
    );
    const authorization = opencodeAgentToolsAuthorizationFile(this.context);
    await replacePrivateFileAtomically(authorization, `Bearer ${this.context.agentTools.token}`);
    const staticConfig = opencodeAgentToolsConfiguration(
      this.context.agentTools.url,
      authorization,
    );
    // Release our lease and retire the server once idle so the replacement starts with OPENCODE_CONFIG_CONTENT.
    await this.#lease?.retireWhenIdle(signal);
    this.#lease = undefined;
    this.#server = undefined;
    const lease = await this.#acquireServer(signal, staticConfig);
    const api = lease.server
      .api(this.context.workspacePath, this.#protocolLogger)
      .withSignal(signal);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const bounded = api.withSignal(deadline);
    while (true) {
      const entries = await bounded.mcp();
      this.#mcpServers = entries.map(({ name }) => name);
      const own = entries.find(({ name }) => name === opencodeAgentToolsServer);
      if (own?.status.status === "connected") return lease.server;
      await delay(250, undefined, { signal: deadline });
    }
  }

  async #validatedModel(api: OpencodeApi, signal: AbortSignal): Promise<ModelRef> {
    const raw = opencodeModel(this.sourceId, this.context.modelSelection);
    const matched = await waitForCatalog(api, raw, signal);
    this.#modelCatalog.set(`${matched.providerID}/${matched.id}`, matched);
    return validateOpencodeModelVariant(raw, matched, (dropped) => {
      this.#protocolLogger.logMeta("model.variant_dropped", dropped);
      debug("Dropped unsupported OpenCode variant %o", dropped);
    });
  }

  async #validatedModelForExecute(api: OpencodeApi, signal: AbortSignal): Promise<ModelRef> {
    const raw = opencodeModel(this.sourceId, this.context.modelSelection);
    const key = `${raw.providerID}/${raw.id}`;
    let matched = this.#modelCatalog.get(key);
    if (!matched) {
      matched = await waitForCatalog(api, raw, signal);
      this.#modelCatalog.set(key, matched);
    }
    return validateOpencodeModelVariant(raw, matched, (dropped) => {
      this.#protocolLogger.logMeta("model.variant_dropped", dropped);
      debug("Dropped unsupported OpenCode variant %o", dropped);
    });
  }

  async #openServer(mode: OpencodeSessionMode): Promise<void> {
    const context = this.context;
    const controller = new AbortController();
    this.#connection = controller;
    const signal = AbortSignal.any([this.#life.signal, controller.signal]);
    await migrateOpencodeAuthFile(context.providerState);
    let server: RunningOpencodeServer;
    if (this.#useStaticMcpFallback) {
      const authorization = opencodeAgentToolsAuthorizationFile(context);
      await replacePrivateFileAtomically(authorization, `Bearer ${context.agentTools.token}`);
      const lease = await this.#acquireServer(
        signal,
        opencodeAgentToolsConfiguration(context.agentTools.url, authorization),
      );
      server = lease.server;
    } else {
      const lease = await this.#acquireServer(signal);
      server = lease.server;
    }

    let api = server.api(context.workspacePath, this.#protocolLogger).withSignal(signal);
    if (!this.#useStaticMcpFallback) {
      const mcpMode = await this.#configureDynamicMcp(api, server, signal);
      if (mcpMode === "fallback-required") {
        server = await this.#switchToStaticMcpFallback(signal);
        api = server.api(context.workspacePath, this.#protocolLogger).withSignal(signal);
      }
    }

    await syncCredentials(api, context.providerState, (secret) => this.#addSecret(secret));
    const model = await this.#validatedModel(api, signal);
    if (context.providerState.kind === "isolated")
      for (const saved of await api.savedPermissions()) await api.deleteSavedPermission(saved.id);
    const session =
      mode.type === "resume"
        ? await api.session(mode.reference)
        : await api.createSession(model, this.#rules());
    if (mode.type === "resume" && session.id !== mode.reference) {
      throw new OpencodeProtocolError(
        "OpenCode returned a different session while resuming the conversation",
      );
    }
    if (mode.type === "resume") {
      // A stopped process can leave a durable inbox item from its last Run.
      const inbox = await api.inbox(session.id);
      for (const item of inbox) {
        if (item.type === "user" && item.id.startsWith("msg_os_")) {
          await api.cancelInbox(session.id, item.id).catch(ignoreSettledError);
        }
      }
    }
    this.#reference = session.id;
    await this.#setSessionInstructions(api, session.id);
    await api.environment(session.id, this.#shellEnvironment());
    this.#follower = new OpencodeEventFollower({
      server,
      recoverServer: (recoverSignal, cause) => this.#recoverServer(recoverSignal, cause),
      signal,
      handle: (event) => this.#event(event),
      onBeforeReplay: (events) => this.#turn?.preparePendingReplay(events),
      isRelevant: (id) => this.#owns(id),
      reconcile: (recovery, reconcileContext) => this.#reconcile(recovery, reconcileContext),
      afterFlush: () => this.#maybeFinish(),
      onSkip: (type, issue) =>
        debug("Skipped an OpenCode event %o", {
          type: redactOpencode(type, this.#secrets()),
          issue,
        }),
      protocolLogger: this.#protocolLogger,
      onFatal: (error) => this.#fatal(error, "OpenCode event stream failed"),
    });
    await this.#follower.ready();
  }

  #recoverServer(signal: AbortSignal, _cause: unknown): Promise<RunningOpencodeServer> {
    this.#recoveringPromise ??= this.#doRecoverServer(signal).finally(() => {
      this.#recoveringPromise = undefined;
    });
    return this.#recoveringPromise;
  }

  async #doRecoverServer(signal: AbortSignal): Promise<RunningOpencodeServer> {
    for (const id of this.#shells.keys())
      this.#endShell(id, "failed", "OpenCode exited before reporting command completion.");
    this.#detachStderrLogger?.();
    this.#detachStderrLogger = undefined;
    await this.#lease?.release().catch(() => undefined);
    this.#lease = undefined;
    this.#server = undefined;
    this.#registeredMcp = undefined;
    this.#modelCatalog.clear();

    let server: RunningOpencodeServer;
    if (this.#useStaticMcpFallback) {
      const authorization = opencodeAgentToolsAuthorizationFile(this.context);
      await replacePrivateFileAtomically(authorization, `Bearer ${this.context.agentTools.token}`);
      const lease = await this.#acquireServer(
        signal,
        opencodeAgentToolsConfiguration(this.context.agentTools.url, authorization),
      );
      server = lease.server;
    } else {
      const lease = await this.#acquireServer(signal);
      server = lease.server;
    }

    let api = server.api(this.context.workspacePath, this.#protocolLogger).withSignal(signal);
    if (!this.#useStaticMcpFallback) {
      const mcpMode = await this.#configureDynamicMcp(api, server, signal);
      if (mcpMode === "fallback-required") {
        server = await this.#switchToStaticMcpFallback(signal);
        api = server.api(this.context.workspacePath, this.#protocolLogger).withSignal(signal);
      }
    }

    await syncCredentials(api, this.context.providerState, (secret) => this.#addSecret(secret));
    await this.#validatedModel(api, signal);
    if (this.#reference) {
      await api.environment(this.#reference, this.#shellEnvironment()).catch(ignoreSettledError);
      await this.#setSessionInstructions(api, this.#reference).catch(ignoreSettledError);
      await api
        .setInstructions(
          this.#reference,
          opencodeRunInstructionKey,
          opencodeRunSystemPrompt(this.context),
        )
        .catch(ignoreSettledError);
    }
    return server;
  }

  async #setSessionInstructions(api: OpencodeApi, id: string): Promise<void> {
    if (!this.#renderedSessionInstructions) return;
    try {
      await api.setInstructions(
        id,
        opencodeSessionInstructionKey,
        this.#renderedSessionInstructions,
      );
      if (this.#fallbackInstructionsFile !== undefined) {
        this.#fallbackInstructionsFile = undefined;
        await this.#syncProfileConfig();
      }
    } catch (error) {
      if (
        error instanceof OpencodeHttpError &&
        (error.status === 413 || error.status === 404 || error.status === 405)
      ) {
        if (this.context.providerState.kind === "ambient") throw error;
        // A private profile can supply large instructions through its own config file.
        this.#fallbackInstructionsFile = opencodeInstructionsFile(this.context);
        await this.#syncProfileConfig();
        return;
      }
      throw error;
    }
  }

  // oxlint-disable-next-line typescript/no-misused-promises -- The Runner awaits rebinding, including drivers that return void.
  async rebind(context: HarnessSessionContext): Promise<void> {
    this.#assertUsable();
    if (this.#turn)
      throw new OpensteerError({
        code: "conflict",
        message: "OpenCode already has an active turn",
      });
    context.signal.throwIfAborted();
    if (this.#recoveringPromise) {
      await this.#recoveringPromise;
    }
    const previous = this.context;
    previous.signal.removeEventListener("abort", this.#stopForAbort);
    this.context = context;
    context.signal.addEventListener("abort", this.#stopForAbort, { once: true });
    this.#addSecret(context.agentTools.token);

    const toolsChanged =
      previous.agentTools.url !== context.agentTools.url ||
      previous.agentTools.token !== context.agentTools.token ||
      previous.workspacePath !== context.workspacePath;
    const modelChanged =
      previous.modelSelection.modelId !== context.modelSelection.modelId ||
      previous.modelSelection.nativeModelId !== context.modelSelection.nativeModelId ||
      previous.modelSelection.providerId !== context.modelSelection.providerId ||
      previous.modelSelection.options.effort !== context.modelSelection.options.effort;
    const instructionsChanged =
      previous.instructions !== context.instructions ||
      previous.platformGuide !== context.platformGuide ||
      previous.runInstructionsDirectory !== context.runInstructionsDirectory ||
      !isDeepStrictEqual(previous.agentTools.tools, context.agentTools.tools) ||
      !isDeepStrictEqual(previous.skills, context.skills);
    const previousConfig = this.#writtenProfileConfig;

    let restartedServer = false;
    try {
      const profileConfigChanged = await this.#prepareSessionArtifacts();

      if (toolsChanged) {
        if (this.#useStaticMcpFallback) {
          restartedServer = true;
          await this.#retireAndReopen();
        } else {
          const server = this.#server;
          if (!server || !server.isRunning) {
            restartedServer = true;
            await this.#retireAndReopen();
          } else {
            const api = this.#api();
            const mode = await this.#configureDynamicMcp(api, server, this.#life.signal);
            if (mode === "fallback-required") {
              restartedServer = true;
              await this.#closeFollowerOnly();
              await this.#switchToStaticMcpFallback(this.#life.signal);
              await this.#openServer({ type: "resume", reference: this.#reference });
            }
          }
        }
      }

      if (profileConfigChanged) {
        let reloadSucceeded = false;
        try {
          const config = this.#writtenProfileConfig!;
          const deadline = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
          const api = this.#api().withSignal(deadline);
          const expected = opencodeReloadableConfiguration(config);
          while (
            !(await api.config()).some(
              ({ info }) =>
                info && isDeepStrictEqual(opencodeReloadableConfiguration(info), expected),
            )
          ) {
            await delay(250, undefined, { signal: deadline });
          }
          reloadSucceeded = true;
        } catch {
          restartedServer = true;
          await this.#retireAndReopen();
        }
        if (
          reloadSucceeded &&
          !isDeepStrictEqual(previousConfig?.providers, this.#writtenProfileConfig?.providers)
        ) {
          const deadline = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
          this.#modelCatalog.clear();
          await this.#validatedModel(this.#api().withSignal(deadline), deadline);
        }
      } else if (modelChanged) {
        // Warm model / variant switch: validate against the live catalog on the
        // existing server without restarting it.
        const deadline = AbortSignal.any([this.#life.signal, AbortSignal.timeout(10_000)]);
        await this.#validatedModel(this.#api().withSignal(deadline), deadline);
      }

      const api = this.#api();
      if (instructionsChanged || toolsChanged) {
        await this.#setSessionInstructions(api, this.#reference);
      }
      const current = await api.session(this.#reference);
      await this.#setRunContext(api, this.#reference);
      await this.#prepareChildren(api, this.#reference, this.#rules(), current.permissions ?? []);
    } catch (error) {
      const failure = this.#failure(error, "OpenCode could not rebind the session");
      this.#publisher.latchUnusable(failure);
      if (restartedServer) {
        // Stop a broken replacement process when no sibling borrows it, without
        // interrupting healthy sibling sessions on a shared server.
        await this.#lease?.releaseAndStopIfIdle().catch(() => undefined);
      }
      await this.stop().catch(() => undefined);
      throw failure;
    }
  }

  async #closeFollowerOnly(): Promise<void> {
    this.#connection?.abort();
    await this.#follower?.done;
    this.#follower = undefined;
  }

  async #retireAndReopen(): Promise<void> {
    await this.#closeFollowerOnly();
    await this.#removeRegisteredMcp();
    await this.#lease?.retireWhenIdle(this.#life.signal);
    this.#detachStderrLogger?.();
    this.#detachStderrLogger = undefined;
    this.#lease = undefined;
    this.#server = undefined;
    this.#modelCatalog.clear();
    this.#life.signal.throwIfAborted();
    await this.#openServer({ type: "resume", reference: this.#reference });
  }

  async #removeRegisteredMcp(): Promise<void> {
    const registered = this.#registeredMcp;
    this.#registeredMcp = undefined;
    if (!registered || !this.#server?.isRunning) return;
    await this.#server
      .api(registered.directory, this.#protocolLogger)
      .withSignal(AbortSignal.timeout(5_000))
      .removeMcp(registered.server)
      .catch(ignoreMcpNotFound);
  }

  async releaseForReuse(): Promise<boolean> {
    if (!this.usable || this.#turn || this.#requests.size || !this.#server?.isRunning) return false;
    try {
      const api = this.#api();
      if (!(await this.#rootIsIdle(api))) return false;
      await api
        .deleteInstructions(this.#reference, opencodeRunInstructionKey)
        .catch(ignoreSettledError);
      return this.usable && (await this.#rootIsIdle(api));
    } catch (error) {
      this.#fatal(error, "OpenCode could not release the session");
      return false;
    }
  }

  async #rootIsIdle(api: OpencodeApi): Promise<boolean> {
    const [active, jobs] = await Promise.all([
      api.activeSessions(),
      api.jobs(this.#reference, undefined, true),
    ]);
    return (
      !active[this.#reference] &&
      !jobs.some((job) => job.status === "running" && !this.#shells.has(job.id))
    );
  }

  async #interruptStrayExecution(api: OpencodeApi, root: string, signal: AbortSignal) {
    const deadline = AbortSignal.any([
      this.#life.signal,
      signal,
      AbortSignal.timeout(this.dependencies.interruptTimeoutMs ?? interruptTimeoutMs),
    ]);
    const bounded = api.withSignal(deadline);
    const [before, jobs] = await Promise.all([
      bounded.activeSessions(),
      bounded.jobs(root, undefined, true),
    ]);
    const running = jobs.filter((job) => job.status === "running" && !this.#shells.has(job.id));
    if (!before[root] && !running.length) return;
    if (before[root]) await bounded.interrupt(root);
    const children = new Set(running.flatMap((job) => job.childSessionID ?? []));
    await Promise.all([
      ...[...children].map((child) => bounded.interrupt(child).catch(ignoreSettledError)),
      ...running.map((job) => bounded.cancelJob(job.id).catch(ignoreSettledError)),
    ]);
    while (true) {
      const active = await bounded.activeSessions();
      if (!active[root] && ![...children].some((child) => active[child])) return;
      if (active[root]) await bounded.interrupt(root);
      await delay(100, undefined, { signal: deadline });
    }
  }

  async execute(run: HarnessRunInput): Promise<void> {
    this.#assertUsable();
    if (this.#turn)
      throw new OpensteerError({
        code: "conflict",
        message: "OpenCode already has an active turn",
      });
    if (this.#recoveringPromise) {
      await this.#recoveringPromise;
    }
    const turn = new OpencodeTurn(
      this.#reference,
      run,
      Date.now(),
      this.context.imageStore,
      (event) => this.#publish(event),
      {
        ...(this.log ? { log: this.log } : {}),
        logContext: { harness: "opencode", runId: run.runId },
        ...(this.#server ? { secrets: this.#server.secrets } : {}),
        onBudgetExceeded: (record) => {
          this.#fatal(
            new OpensteerError({
              code: "harness_error",
              message: formatRetryBudgetMessage(record, turn.retry.budgetMs),
              retryable: true,
            }),
            "OpenCode provider retry budget exhausted",
          );
        },
        // Told by name, so only where the names are OpenCode's own.
        ...(opencodeModel(this.sourceId, this.context.modelSelection).providerID ===
          opencodeZenSourceId && isFreeModel(this.context.modelSelection)
          ? {
              onFreeModelUnreachable: () =>
                this.#fatal(freeModelUnreachableFailure(), "OpenCode's free model is unreachable"),
            }
          : {}),
      },
    );
    this.#settledRequests.clear();
    this.#turn = turn;
    const interrupt = () => {
      void this.interrupt().catch(() => undefined);
    };
    run.signal.addEventListener("abort", interrupt, { once: true });
    try {
      if (run.signal.aborted) {
        this.#finish(turn, { status: "interrupted" });
        return;
      }
      const api = this.#api();
      await this.#interruptStrayExecution(api, turn.root, run.signal);
      const input = await opencodePromptInput(run.inputs, run, run.attachments);
      const initial = initialContinuationContextPrompt(this.context);
      const rules = this.#rules();
      const current = await api.session(turn.root);
      await api.updateSession(turn.root, { permissions: rules });
      await this.#prepareChildren(api, turn.root, rules, current.permissions ?? []);
      const model = await this.#validatedModelForExecute(api, run.signal);
      if (
        current.model?.id !== model.id ||
        current.model.providerID !== model.providerID ||
        (current.model.variant ?? "default") !== (model.variant ?? "default")
      ) {
        await api.selectModel(turn.root, model);
      }
      await api.setInstructions(
        turn.root,
        opencodeRunInstructionKey,
        opencodeRunSystemPrompt(this.context),
      );
      await this.#interruptStrayExecution(api, turn.root, run.signal);
      if (turn.terminal || turn.interruptRequested) return;
      turn.sending = true;
      this.#nativeWorkMaybeActive = true;
      let nativeCommand = false;
      const sentAt = Date.now();
      try {
        const first = run.inputs[0];
        const slash =
          first && slashInput(first) && run.inputs.length === 1 && !run.attachments?.size
            ? /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(
                resolvedInputParts(first, run.attachments).body.trim(),
              )
            : null;
        if (slash?.[1] === "compact" && !slash[2]) {
          await api.compact(turn.root, turn.promptId);
        } else if (
          slash &&
          (await api.commands().catch(() => [])).some((entry) => entry.name === slash[1])
        ) {
          // A command has no caller-supplied inbox ID. Its HTTP reply can wait on a live approval.
          nativeCommand = true;
          this.#promptDelivered(turn, sentAt);
          await api.command(turn.root, slash[1]!, slash[2] ?? "");
          turn.outcome ??= { status: "completed" };
        } else {
          await api.prompt(turn.root, {
            ...input,
            id: turn.promptId,
            text: initial
              ? (slashInput(first) ? [input.text, initial] : [initial, input.text]).join("\n\n")
              : input.text,
          });
        }
        turn.admitted = true;
        this.#started(turn);
      } catch (error) {
        if (nativeCommand) throw error;
        if (definiteRefusal(error)) {
          this.#nativeWorkMaybeActive = false;
          throw error;
        }
        if (!turn.admitted) {
          const found = await this.#findPrompt(api, turn.promptId, sentAt);
          if (found === "found") {
            turn.admitted = true;
            this.#started(turn);
          } else if (found === "absent") {
            this.#nativeWorkMaybeActive = false;
            throw error;
          } else {
            this.#fatal(error, "OpenCode could not confirm prompt delivery");
            return;
          }
        }
      } finally {
        turn.sending = false;
      }
      if (turn.interruptRequested) await this.#interrupt(turn);
      this.#maybeFinish();
      await turn.completion.promise;
    } catch (error) {
      if (turn.interruptWork) await turn.interruptWork;
      if (!turn.terminal)
        this.#finish(
          turn,
          turn.interruptRequested && !turn.admitted
            ? { status: "interrupted" }
            : { status: "failed", error: this.#failure(error, "OpenCode turn failed") },
        );
    } finally {
      turn.retry.dispose();
      clearTimeout(turn.settleTimer);
      run.signal.removeEventListener("abort", interrupt);
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const turn = this.#turn;
    if (!turn?.admitted || turn.terminal || turn.interruptRequested) throw noTurn();
    const prompt = await opencodePromptInput([input.input], undefined, input.attachments);
    input.signal?.throwIfAborted();
    if (this.#turn !== turn || turn.terminal || turn.interruptRequested) throw noTurn();
    const id = `${turn.promptId}_${++turn.steerSequence}`;
    const entry: typeof turn.steers extends Map<string, infer T> ? T : never = {
      delivery: "sending",
    };
    turn.steers.set(id, entry);
    const api = this.#api();
    entry.task = this.#sendSteer(api, turn, { ...prompt, id, delivery: "steer" }, entry);
    await entry.task;
  }

  async #sendSteer(
    api: OpencodeApi,
    turn: OpencodeTurn,
    prompt: Prompt,
    entry: { delivery: "sending" | "accepted" | "unknown" },
  ): Promise<void> {
    const sentAt = Date.now();
    try {
      await api.prompt(turn.root, prompt);
      entry.delivery = "accepted";
    } catch (error) {
      const found = definiteRefusal(error)
        ? "absent"
        : await this.#findPrompt(api, prompt.id, sentAt);
      if (found === "found") {
        entry.delivery = "accepted";
        return;
      }
      if (found === "absent") {
        turn.steers.delete(prompt.id);
        throw this.#failure(error, "OpenCode rejected steering");
      }
      entry.delivery = "unknown";
      this.#follower?.reconcile();
      throw new HarnessSteerDeliveryUnknownError(
        "OpenCode could not confirm delivery of the steering input",
        {
          cause: this.#failure(error, "OpenCode steering request failed"),
        },
      );
    } finally {
      this.#maybeFinish();
    }
  }

  async #findPrompt(
    api: OpencodeApi,
    id: string,
    sentAt: number,
  ): Promise<"found" | "absent" | "unknown"> {
    const deadline = AbortSignal.any([
      this.#life.signal,
      AbortSignal.timeout(this.dependencies.interruptTimeoutMs ?? 10_000),
    ]);
    const bounded = api.withSignal(deadline);
    let firstAbsentAt: number | undefined;
    try {
      do {
        try {
          const inbox = await bounded.inbox(this.#reference);
          if (inbox.some((item) => item.id === id)) return "found";
          for await (const item of bounded.paginateMessages(this.#reference)) {
            if (item.id === id) return "found";
            if (item.time.created < sentAt - historyClockSkewGraceMs) break;
          }
          const active = await bounded.activeSessions();
          if (active[this.#reference]) firstAbsentAt = undefined;
          else {
            const now = performance.now();
            firstAbsentAt ??= now;
            if (now - firstAbsentAt >= promptAbsenceIntervalMs) return "absent";
          }
        } catch (error) {
          if (error instanceof OpencodeProtocolError) return "unknown";
          firstAbsentAt = undefined;
        }
        await delay(firstAbsentAt === undefined ? 250 : promptAbsenceIntervalMs, undefined, {
          signal: deadline,
        });
      } while (!deadline.aborted);
    } catch {
      // An unknown write is never repeated.
    }
    return "unknown";
  }

  async interrupt(): Promise<void> {
    const turn = this.#turn;
    if (!turn || turn.terminal) return;
    turn.interruptRequested = true;
    turn.retry.dispose();
    if (!turn.admitted && !turn.sending) {
      this.#finish(turn, { status: "interrupted" });
      return;
    }
    if (!turn.sending || turn.delivered) await this.#interrupt(turn);
  }

  #interrupt(turn: OpencodeTurn): Promise<void> {
    turn.interruptWork ??= this.#cancelExecution(turn).catch((error: unknown) => {
      this.#fatal(error, "OpenCode could not confirm interruption");
    });
    return turn.interruptWork;
  }

  async #cancelExecution(turn: OpencodeTurn): Promise<void> {
    const api = this.#api();
    await this.#cancelSteers(turn);
    if (!turn.delivered) await api.cancelInbox(turn.root, turn.promptId).catch(ignoreSettledError);
    await api.interrupt(turn.root);
    await this.#stopShells(api);
    const running = (await api.jobs(turn.root, undefined, true)).filter(
      (job) => job.status === "running",
    );
    const children = new Set([
      ...turn.children.keys(),
      ...running.flatMap((job) => (job.childSessionID ? [job.childSessionID] : [])),
    ]);
    await Promise.all([
      ...[...children].map((child) => api.interrupt(child).catch(ignoreSettledError)),
      ...running.map((job) => api.cancelJob(job.id).catch(ignoreSettledError)),
    ]);
    const deadline = AbortSignal.any([
      this.#life.signal,
      AbortSignal.timeout(this.dependencies.interruptTimeoutMs ?? interruptTimeoutMs),
    ]);
    const bounded = api.withSignal(deadline);
    while (!turn.terminal) {
      const active = await bounded.activeSessions();
      if (![turn.root, ...children].some((id) => active[id])) {
        await this.#reconcile(deadline, { serverRestarted: false });
        const reconciled = await bounded.activeSessions();
        if (![turn.root, ...children].some((id) => reconciled[id])) {
          this.#nativeWorkMaybeActive = false;
          turn.closeOpenBlocks();
          this.#finish(
            turn,
            turn.outcome?.status === "failed" ? turn.outcome : { status: "interrupted" },
          );
          return;
        }
      }
      await delay(100, undefined, { signal: deadline });
    }
  }

  #cancelSteers(turn: OpencodeTurn): Promise<void> {
    turn.steerCleanup ??= this.#removeSteers(turn);
    return turn.steerCleanup;
  }

  async #removeSteers(turn: OpencodeTurn): Promise<void> {
    await Promise.allSettled([...turn.steers.values()].map((entry) => entry.task));
    const api = this.#api();
    await Promise.all(
      [...turn.steers.keys()].map(async (id) => {
        await api.cancelInbox(turn.root, id).catch(ignoreSettledError);
        turn.steers.delete(id);
      }),
    );
  }

  async stopNode(nodeId: ExecutionNodeId): Promise<void> {
    const turn = this.#turn;
    const child = turn?.nodes.keyForNode(nodeId);
    if (!turn || !child)
      throw new OpensteerError({ code: "not_found", message: "OpenCode subagent not found" });
    const api = this.#api();
    await api.interrupt(child);
    const jobs = await api.jobs(child, undefined, true);
    const ownJob = [...turn.jobs.values()].find(({ info }) => info.childSessionID === child)?.info;
    await Promise.all([
      ...(ownJob?.status === "running" ? [api.cancelJob(ownJob.id).catch(ignoreSettledError)] : []),
      ...jobs
        .filter((job) => job.status === "running")
        .map((job) => api.cancelJob(job.id).catch(ignoreSettledError)),
    ]);
  }

  async #prepareChildren(
    api: OpencodeApi,
    parent: string,
    rules: readonly OpencodePermissionRule[],
    previousRules: readonly OpencodePermissionRule[],
  ): Promise<void> {
    const children = await api.children(parent);
    await Promise.all(
      children
        .filter((child) => child.parentID === parent)
        .map(async (child) => {
          const next = opencodeChildPermissionRules(rules, child.permissions ?? [], previousRules);
          await api.updateSession(child.id, { permissions: next });
          await this.#setRunContext(api, child.id);
          await this.#prepareChildren(api, child.id, next, child.permissions ?? []);
        }),
    );
  }

  #setRunContext(api: OpencodeApi, id: string): Promise<unknown> {
    return Promise.all([
      api.environment(id, this.#shellEnvironment()),
      api.setInstructions(id, opencodeRunInstructionKey, opencodeRunSystemPrompt(this.context)),
    ]);
  }

  #shellEnvironment(): Record<string, string> {
    return opencodeShellEnvironment({
      ...this.context.environment,
      ...this.context.commandEnvironment,
    });
  }

  #endShell(id: string, outcome: "failed" | "completed" | "cancelled", reason?: string) {
    const shell = this.#shells.get(id);
    if (!shell) return;
    clearTimeout(shell.timer);
    this.#shells.delete(id);
    this.#shellExits.delete(id);
    this.context.onBackgroundWork?.({
      type: "ended",
      id,
      outcome,
      output: shell.output,
      ...(reason && !this.#turn?.interruptRequested && !this.#life.signal.aborted
        ? { wake: reason + " " + shell.label + "\n" + shell.output }
        : {}),
    });
  }

  async #stopShells(api: OpencodeApi) {
    await Promise.all(
      [...this.#shells.keys()].map(async (id) => {
        await api.removeShell(id).catch(ignoreSettledError);
        this.#endShell(id, "cancelled");
      }),
    );
  }

  async #readShell(id: string) {
    const shell = this.#shells.get(id);
    if (!shell || this.#life.signal.aborted) return;
    try {
      const page = await this.#api().shellOutput(id, shell.cursor);
      if (this.#shells.get(id) !== shell || this.#life.signal.aborted) return;
      if (page.cursor > shell.cursor) {
        shell.cursor = page.cursor;
        shell.output = (shell.output + page.output).slice(-4096);
        this.#reportShell(id);
        if (page.cursor < page.size && this.#shellExits.has(id)) {
          void this.#readShell(id);
          return;
        }
      }
    } catch {
      // The shell can be removed between an exit event and the output read.
    }
    if (this.#life.signal.aborted || this.#shells.get(id) !== shell) return;
    if (this.#shellExits.has(id)) {
      const code = this.#shellExits.get(id);
      if (code === null) this.#endShell(id, "cancelled");
      else {
        const outcome = code === 0 ? "completed" : "failed";
        this.#endShell(
          id,
          outcome,
          "Background command " +
            outcome +
            (code === undefined ? "" : " (exit " + code + ")") +
            ":",
        );
      }
    } else {
      shell.timer = setTimeout(() => void this.#readShell(id), 1000);
      shell.timer.unref();
    }
  }

  #reportShell(id: string) {
    const shell = this.#shells.get(id);
    if (shell)
      this.context.onBackgroundWork?.({
        type: "running",
        kind: "command",
        id,
        callId: shell.callId,
        label: shell.label,
        output: shell.output,
      });
  }

  #event(event: OpencodeEvent): void {
    if (event.type === "shell.exited" || event.type === "shell.deleted") {
      if (this.#shells.has(event.data.id) || this.#turn) {
        this.#shellExits.set(
          event.data.id,
          event.type === "shell.deleted" || event.data.status === "killed" ? null : event.data.exit,
        );
        if (this.#shellExits.size > 128)
          this.#shellExits.delete(this.#shellExits.keys().next().value!);
      }
      return;
    }
    const turn = this.#turn;
    if (!turn || turn.terminal) return;
    if (event.type === "experimental.job.updated") {
      if (turn.delivered) this.#job(turn, event.data.info);
      return;
    }
    if (event.type === "form.created") {
      if (turn.delivered) this.#openForm(event.data.form);
      return;
    }
    if (event.type === "form.replied" || event.type === "form.cancelled") {
      this.#closeRequest(event.data.id);
      return;
    }
    const { data } = event;
    if (
      !("sessionID" in data) ||
      typeof data.sessionID !== "string" ||
      !this.#owns(data.sessionID)
    ) {
      if (
        event.type === "session.created" &&
        event.data.parentID &&
        this.#owns(event.data.parentID)
      ) {
        this.#addChild(turn, event.data.sessionID, event.data.parentID);
      }
      return;
    }
    const root = data.sessionID === turn.root;
    if (!turn.delivered) {
      if (
        root &&
        ((event.type === "session.inbox.delivered" && event.data.inboxID === turn.promptId) ||
          (event.type === "session.compaction.started" && event.data.inputID === turn.promptId)) &&
        (turn.sending || turn.admitted)
      ) {
        turn.executionOpen = true;
        this.#promptDelivered(turn, event.created);
      }
      return;
    }
    if (root && event.created !== undefined && event.created < (turn.deliveredAt ?? -Infinity))
      return;
    switch (event.type) {
      case "session.created":
        return;
      case "session.inbox.enqueued": {
        const inbox = event.data;
        if (inbox.item.type === "synthetic") {
          turn.noteSynthetic(
            data.sessionID,
            inbox.inboxID,
            inbox.item.payload?.metadata,
            inbox.item.payload?.text,
            true,
          );
        }
        return;
      }
      case "session.inbox.cancelled":
      case "session.inbox.delivered":
        turn.settleInbox(event.data.inboxID);
        return;
      case "session.execution.started":
        if (root && !olderThanIdle(turn, event)) {
          turn.executionOpen = true;
        } else if (!root) {
          const parentKey = turn.children.get(data.sessionID);
          turn.nodes.ensure(data.sessionID, {
            ...(parentKey ? { parentKey } : {}),
            sessionRef: data.sessionID,
            stopSupported: true,
          });
        }
        return;
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted": {
        const outcome =
          event.type === "session.execution.succeeded"
            ? { status: "completed" as const }
            : event.type === "session.execution.failed"
              ? {
                  status: "failed" as const,
                  error: providerFailure(event.data.error, this.#secrets(), turn.freeModel),
                }
              : event.data.reason === "user"
                ? { status: "interrupted" as const }
                : event.data.reason === "superseded"
                  ? undefined
                  : {
                      status: "failed" as const,
                      error: providerFailure(
                        {
                          type: event.data.reason,
                          message: `OpenCode interrupted the execution (${event.data.reason})`,
                        },
                        this.#secrets(),
                      ),
                    };
        if (!outcome) return;
        if (root) {
          if (olderThanIdle(turn, event)) return;
          turn.executionOpen = false;
          if (outcome.status !== "interrupted" || turn.outcome?.status !== "failed")
            turn.outcome = outcome;
        } else turn.finishChild(data.sessionID, outcome.status);
        return;
      }
      case "session.step.started":
        if (!root)
          turn.nodes.update(data.sessionID, {
            model: `${event.data.model.providerID}/${event.data.model.id}`,
            effort: event.data.model.variant ?? null,
          });
        return;
      case "session.step.ended":
      case "session.step.failed":
        turn.noteUsage(
          data.sessionID,
          event.data.assistantMessageID,
          event.data.tokens,
          event.data.cost,
        );
        return;
      case "session.retry.scheduled":
        turn.noteRetry(data.sessionID, event.data.assistantMessageID, event.data);
        return;
      case "session.compaction.started":
        if (root) this.#started(turn);
        turn.noteCompactionStarted(data.sessionID, event.data.reason);
        return;
      case "session.compaction.delta":
        turn.noteCompactionDelta(data.sessionID);
        return;
      case "session.compaction.ended":
        turn.noteCompactionEnded(
          data.sessionID,
          event.data.reason,
          event.id,
          event.data.tokens,
          event.data.cost,
        );
        return;
      case "session.compaction.failed":
        turn.noteCompactionFailed(data.sessionID, event.data.reason);
        return;
      case "session.text.delta":
        turn.textDelta("text", event.data, event.data.delta);
        return;
      case "session.reasoning.delta":
        turn.textDelta("reasoning", event.data, event.data.delta);
        return;
      case "session.text.ended":
        turn.textSnapshot("text", event.data, event.data.text, true);
        return;
      case "session.reasoning.ended":
        turn.textSnapshot("reasoning", event.data, event.data.text, true);
        return;
      case "session.tool.input.started":
        turn.nameTool(data.sessionID, event.data.id, event.data.name);
        return;
      case "session.tool.called":
        turn.startTool(event.data.id, event.data.input);
        return;
      case "session.tool.progress": {
        const child = turn.noteToolProgress(event.data.id, event.data.metadata);
        if (child) this.#addChild(turn, child, data.sessionID);
        return;
      }
      case "session.tool.success": {
        const { id, metadata, content } = event.data;
        const call = turn.calls.get(id);
        const shell = metadata?.shellID;
        if (
          call?.name === "shell" &&
          typeof shell === "string" &&
          metadata?.exit === undefined &&
          metadata?.signal === undefined &&
          metadata?.timeout !== true &&
          this.#server?.capabilities.shellApi &&
          this.context.onBackgroundWork &&
          !turn.interruptRequested &&
          !this.#shells.has(shell)
        ) {
          this.#shells.set(shell, {
            callId: id,
            cursor: 0,
            output: "",
            label: typeof call.input?.command === "string" ? call.input.command : "Shell command",
          });
          this.#reportShell(shell);
          void this.#readShell(shell);
        }
        turn.finishTool(id, content, metadata);
        return;
      }
      case "session.tool.failed":
        turn.finishTool(event.data.id, [], event.data.metadata, event.data.error);
        return;
      case "permission.asked":
        this.#openPermission(event.data);
        return;
      case "permission.replied":
        this.#closeRequest(event.data.requestID);
        return;
    }
  }

  #addChild(turn: OpencodeTurn, child: string, parent: string): void {
    if (!turn.addChild(child, parent)) return;
    void this.#setRunContext(this.#api(), child).catch((error: unknown) => {
      if (this.#turn === turn && !turn.terminal && !settledError(error)) {
        this.#fatal(error, "OpenCode could not configure the child session");
      }
    });
  }

  #job(turn: OpencodeTurn, job: OpencodeJob, completeChild = true): void {
    if (!this.#owns(job.sessionID) || (job.kind !== "subagent" && job.kind !== "image")) return;
    if (job.childSessionID) this.#addChild(turn, job.childSessionID, job.sessionID);
    turn.noteJob(job);
    if (completeChild && job.childSessionID && job.status !== "running") {
      turn.finishChild(
        job.childSessionID,
        job.status === "completed"
          ? "completed"
          : job.status === "cancelled"
            ? "interrupted"
            : "failed",
      );
    }
  }

  #owns(id: string): boolean {
    return id === this.#reference || this.#turn?.children.has(id) === true;
  }

  #promptDelivered(turn: OpencodeTurn, at: number | undefined): void {
    turn.admitted = true;
    turn.delivered = true;
    turn.deliveredAt ??= at;
    this.#started(turn);
  }

  async #reconcile(signal: AbortSignal, context: OpencodeReconcileContext): Promise<void> {
    const turn = this.#turn;
    if (!turn || turn.terminal || (!turn.sending && !turn.admitted)) {
      await this.#api().withSignal(signal).activeSessions();
      return;
    }
    this.#protocolLogger.logMeta("reconcile.started", {
      sessionId: turn.root,
      serverRestarted: context.serverRestarted,
    });
    await reconcileTurn({
      api: this.#api(),
      turn,
      signal,
      secrets: this.#secrets(),
      settleMs: this.dependencies.transport?.settleMs ?? 5_000,
      serverRestarted: context.serverRestarted,
      serverExitCause: context.serverExitCause,
      promptDelivered: (at) => this.#promptDelivered(turn, at),
      registerJob: (job) => this.#job(turn, job, false),
      permission: (request) => this.#openPermission(request),
      form: (form) => this.#openForm(form),
      closeMissingRequests: (open, sessions) => {
        for (const pending of this.#requests.values()) {
          if (sessions.has(pending.sessionId) && !open.has(pending.providerId))
            this.#closeRequest(pending.providerId);
        }
      },
    });
    this.#protocolLogger.logMeta("reconcile.completed", {
      sessionId: turn.root,
      executionOpen: turn.executionOpen,
      outcome: turn.outcome?.status ?? null,
    });
  }

  #maybeFinish(): void {
    const turn = this.#turn;
    if (!turn || turn.terminal || turn.interruptRequested) return;
    if (
      turn.outcome?.status === "failed" &&
      !turn.executionOpen &&
      turn.steers.size &&
      !turn.sending
    ) {
      void this.#cancelSteers(turn).then(
        () => this.#maybeFinish(),
        (error: unknown) => this.#fatal(error, "OpenCode could not cancel queued steering"),
      );
      return;
    }
    const settleMs = this.dependencies.transport?.settleMs ?? 5_000;
    const waiting =
      turn.waitingForReports || (turn.outcome && !turn.executionOpen && turn.steers.size);
    const firstEnd = turn.firstUnreportedJobEnd;
    const settleAt = waiting
      ? firstEnd === undefined
        ? (turn.settleAt ?? Date.now() + settleMs)
        : firstEnd + settleMs
      : undefined;
    if (turn.settleAt !== settleAt) {
      clearTimeout(turn.settleTimer);
      turn.settleTimer = undefined;
      turn.settleAt = settleAt;
    }
    if (settleAt !== undefined && !turn.settleTimer) {
      const remaining = settleAt - Date.now();
      turn.settleTimer = setTimeout(
        () => {
          turn.settleTimer = undefined;
          this.#follower?.reconcile();
        },
        remaining > 0 ? remaining : 1_000,
      );
    }
    if (!turn.canSettle || !turn.outcome) return;
    if (turn.outcome.status === "interrupted" && turn.hasOpenBlocks) {
      turn.interruptBackfill ??= this.#backfillInterrupted(turn);
      return;
    }
    this.#nativeWorkMaybeActive = false;
    this.#finish(turn, turn.outcome);
  }

  async #backfillInterrupted(turn: OpencodeTurn): Promise<void> {
    try {
      await this.#reconcile(
        AbortSignal.any([
          this.#life.signal,
          AbortSignal.timeout(this.dependencies.interruptTimeoutMs ?? interruptTimeoutMs),
        ]),
        { serverRestarted: false },
      );
    } catch {
      // Publish the text already received even if the final read is unavailable.
    } finally {
      turn.interruptBackfill = undefined;
    }
    if (turn.terminal || turn.executionOpen) return;
    turn.closeOpenBlocks();
    if (!turn.interruptRequested) this.#maybeFinish();
  }

  #openPermission(request: PermissionRequest): void {
    if (!this.#owns(request.sessionID)) return;
    const turn = this.#turn;
    if (!turn || turn.terminal) return;
    const callId = request.source?.id ?? request.id;
    this.#openRequest(
      { type: "approval", providerId: request.id, sessionId: request.sessionID },
      callId,
      {
        ...opencodeApprovalDescriptor(request, turn.calls.get(callId)?.input),
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow-once", label: "Allow once" },
          { hint: "reject-once", id: "reject", label: "Reject" },
        ],
      },
    );
  }

  /** Answers `declineWebSearch`'s question, which then never reaches the person. */
  #declinesWebSearch(form: OpencodeForm): boolean {
    if (!this.dependencies.declineWebSearch || form.metadata?.kind !== "websearch.provider")
      return false;
    const choice = form.fields.find(({ options }) =>
      options?.some(({ value }) => value === "disable"),
    );
    if (!choice) return false;
    if (this.#answering.has(form.id) || this.#settledRequests.has(form.id)) return true;
    this.#answering.add(form.id);
    void this.#api()
      .replyForm(form.sessionID, form.id, { [choice.key]: "disable" })
      .then(
        () => void this.#settledRequests.add(form.id),
        (error: unknown) => {
          // Still open there: then it is the person's after all.
          if (!settledError(error)) this.#showForm(form);
        },
      )
      .finally(() => this.#answering.delete(form.id));
    return true;
  }

  #openForm(form: OpencodeForm): void {
    if (this.#owns(form.sessionID) && !this.#declinesWebSearch(form)) this.#showForm(form);
  }

  #showForm(form: OpencodeForm): void {
    const tool = form.metadata?.tool;
    this.#openRequest(
      { type: "form", providerId: form.id, sessionId: form.sessionID, fields: form.fields },
      isRecord(tool) && typeof tool.id === "string" ? tool.id : form.id,
      {
        kind: "form",
        title: form.title || "More information needed",
        fields: form.fields.map((field, index) => {
          const choices = (field.options ?? []).map((option) => ({
            label: option.label,
            value: option.value,
            ...(option.description ? { description: option.description } : {}),
          }));
          return {
            id: `question-${index}`,
            prompt: field.description || field.title || field.key,
            // Force custom answer when no selectable choices exist so the form is never unanswerable.
            custom: field.custom !== false || choices.length === 0,
            multiSelect: field.type === "multiselect",
            secret: false,
            ...(choices.length > 0 ? { choices } : {}),
          };
        }),
      },
    );
  }

  #openRequest(
    pending: Pending,
    callId: string,
    presentation: PendingRequest["presentation"],
  ): void {
    const turn = this.#turn;
    if (
      this.#settledRequests.has(pending.providerId) ||
      !turn ||
      turn.terminal ||
      [...this.#requests.values()].some((request) => request.providerId === pending.providerId)
    )
      return;
    const id = createId("request");
    this.#requests.set(id, pending);
    const kind = pending.type === "approval" ? "harness.approval" : "harness.input";
    const nodeId = turn.nodes.nodeId(pending.sessionId);
    this.#publish({
      type: "request.opened",
      data: {
        request: {
          callId,
          cancellationReason: null,
          createdAt: new Date().toISOString(),
          id,
          kind,
          mode: "live",
          ...(nodeId ? { originatingNodeId: nodeId } : {}),
          originatingOccurrenceId: null,
          originatingRunId: turn.run.runId,
          originatingThreadId: this.context.threadId,
          payload: { kind },
          presentation,
          requestedBy: turn.run.requestedBy,
          requiredActor: "requester",
          resolvedAt: null,
          resolvedBy: null,
          response: null,
          status: "pending",
        },
      },
    });
  }

  #closeRequest(providerId: string): void {
    this.#settledRequests.add(providerId);
    for (const [requestId, request] of this.#requests) {
      if (request.providerId !== providerId) continue;
      this.#requests.delete(requestId);
      if (!this.#answering.has(providerId)) {
        this.#publish({ type: "request.cancelled", data: { requestId, reason: "source-closed" } });
      }
    }
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    this.#assertUsable();
    const pending = this.#requests.get(requestId);
    if (!pending || this.#answering.has(pending.providerId)) {
      throw new OpensteerError({ code: "not_found", message: "OpenCode Request not found" });
    }
    const api = this.#api();
    this.#answering.add(pending.providerId);
    try {
      if (pending.type === "approval") {
        if (response.kind !== "choice" || !["allow-once", "reject"].includes(response.optionId))
          throw invalidResponse();
        await api.replyPermission(
          pending.sessionId,
          pending.providerId,
          response.optionId === "allow-once"
            ? { decision: "once" }
            : {
                decision: "reject",
                message:
                  boundedDenialNote(response.text, {
                    maximumBytes: 20_000,
                    tooLong: invalidResponse,
                  }) ?? denialMessage,
              },
        );
      } else {
        if (response.kind !== "form") throw invalidResponse();
        const parsed = RequestFormAnswersSchema.safeParse(response.answers);
        if (!parsed.success) throw invalidResponse();
        const answers = parsed.data;
        const answer: Record<string, OpencodeFormAnswer> = {};
        if (Object.keys(answers).length !== pending.fields.length) throw invalidResponse();
        pending.fields.forEach((field, index) => {
          const values = answers[`question-${index}`];
          if (!values || (field.type !== "multiselect" && values.length !== 1))
            throw invalidResponse();
          answer[field.key] = formAnswer(field.type, values);
        });
        await api.replyForm(pending.sessionId, pending.providerId, answer);
      }
      this.#requests.delete(requestId);
      this.#settledRequests.add(pending.providerId);
    } catch (error) {
      if (!settledError(error) && !this.#settledRequests.has(pending.providerId)) {
        if (
          definiteRefusal(error) ||
          (error instanceof OpensteerError && error.code === "bad_request")
        )
          throw this.#failure(error, "OpenCode request reply failed");
        if (!(await this.#confirmReply(api, pending))) {
          const failure = this.#failure(error, "OpenCode could not confirm the request reply");
          this.#requests.delete(requestId);
          this.#fatal(failure, failure.message);
          throw failure;
        }
      }
      this.#requests.delete(requestId);
      this.#settledRequests.add(pending.providerId);
      this.#follower?.reconcile();
    } finally {
      this.#answering.delete(pending.providerId);
    }
  }

  async #confirmReply(api: OpencodeApi, pending: Pending): Promise<boolean> {
    const signal = AbortSignal.any([
      this.#life.signal,
      AbortSignal.timeout(this.dependencies.interruptTimeoutMs ?? interruptTimeoutMs),
    ]);
    const bounded = api.withSignal(signal);
    try {
      while (!this.#settledRequests.has(pending.providerId)) {
        const requests = await (pending.type === "approval"
          ? bounded.permissions(pending.sessionId)
          : bounded.forms(pending.sessionId));
        if (!requests.some((request) => request.id === pending.providerId)) return true;
        await delay(250, undefined, { signal });
      }
      return true;
    } catch {
      return this.#settledRequests.has(pending.providerId);
    }
  }

  #started(turn: OpencodeTurn): void {
    if (turn.started) return;
    turn.started = true;
    turn.run.onWorking?.();
    this.#publish(runStartedEvent());
  }

  #finish(turn: OpencodeTurn, outcome: TurnOutcome): void {
    if (!this.#publisher.claimTerminal(turn)) return;
    try {
      clearTimeout(turn.settleTimer);
      turn.retry.dispose();
      turn.cancelImages();
      turn.endOpenCompaction(outcome.status === "failed" ? "failed" : "stopped");
      const api = this.#server?.isRunning
        ? this.#server.api(this.context.workspacePath, this.#protocolLogger)
        : undefined;
      for (const [requestId, pending] of this.#requests) {
        this.#publish({ type: "request.cancelled", data: { requestId, reason: "run-ended" } });
        if (api && !this.#life.signal.aborted) {
          const dismiss =
            pending.type === "approval"
              ? api.replyPermission(pending.sessionId, pending.providerId, {
                  decision: "reject",
                  message: denialMessage,
                })
              : api.dismissForm(pending.sessionId, pending.providerId, denialMessage);
          void dismiss.catch(() => undefined);
        }
      }
      this.#requests.clear();
      turn.nodes.endAll(outcome.status === "failed" ? "failed" : "interrupted");
      if (outcome.status === "completed") this.#started(turn);
      const usage = turn.usage();
      if (usage) this.#publish({ type: "run.usage", data: usage });
      if (outcome.status === "failed")
        this.#publish(
          runFailedEvent({
            code:
              typeof outcome.error.details?.failureCode === "string"
                ? outcome.error.details.failureCode
                : outcome.error.code,
            message: outcome.error.message,
            retryable: outcome.error.retryable,
          }),
        );
      else this.#publish(runEndedEvent(outcome.status));
    } finally {
      turn.completion.resolve();
    }
  }

  #publish(event: HarnessEvent): void {
    this.#publisher.publish(event);
  }

  #fatal(error: unknown, message: string): void {
    if (this.#life.signal.aborted || this.#publisher.unusable) return;
    const failure = this.#failure(error, message);
    this.#publisher.latchUnusable(failure);
    const turn = this.#turn;
    const removeQueued =
      turn?.steers.size && this.#server?.isRunning
        ? this.#cancelSteers(turn).catch(() => undefined)
        : Promise.resolve();
    if (turn) this.#finish(turn, { status: "failed", error: failure });
    void removeQueued.then(() => this.stop()).catch(() => undefined);
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop(true);
    return this.#stopPromise;
  }

  async #stop(notify: boolean): Promise<void> {
    const turn = this.#turn;
    for (const shell of this.#shells.values()) clearTimeout(shell.timer);
    const needsNativeStop =
      this.#shells.size > 0 ||
      this.#nativeWorkMaybeActive ||
      (turn !== undefined && !turn.terminal);
    this.#life.abort();
    this.context.signal.removeEventListener("abort", this.#stopForAbort);
    if (turn) this.#finish(turn, { status: "interrupted" });
    let nativeStopProven = !needsNativeStop;
    try {
      if (needsNativeStop && this.#server?.isRunning && this.#reference) {
        nativeStopProven = await this.#stopNativeWorkOnServer(this.#server, turn);
      }
      await this.#removeRegisteredMcp();
      await this.#follower?.done;
      if (nativeStopProven) {
        await this.#lease?.release();
      } else {
        // Native execution could not be confirmed stopped on the server; do not
        // leave a stuck idle process alive to poison the next Run.
        await this.#lease?.releaseAndStopIfIdle();
      }
      if (this.#ownsServerOwner) await this.#owner.close();
    } finally {
      this.#detachStderrLogger?.();
      this.#detachStderrLogger = undefined;
      this.#publisher.closeStream(this.#publisher.unusable);
      await this.#owner
        .unregisterProfileConfig(
          opencodeProfileConfigHome(this.context.providerState),
          this.#sessionKey,
        )
        .catch(() => undefined);
      await this.#protocolLogger.close().catch(() => undefined);
      await Promise.all(
        [
          opencodeInstructionsFile(this.context),
          opencodeAgentToolsAuthorizationFile(this.context),
        ].map((path) => rm(path, { force: true }).catch(() => undefined)),
      );
      if (notify) this.onClose(this);
    }
  }

  /**
   * Cancels any queued prompts, active root/child executions, and running jobs
   * belonging to this session on the shared OpenCode server and waits until
   * OpenCode confirms they are idle (or the server exits via `retireEngine`).
   */
  async #stopNativeWorkOnServer(
    server: RunningOpencodeServer,
    turn: OpencodeTurn | undefined,
  ): Promise<boolean> {
    const root = this.#reference;
    if (!root || !server.isRunning) {
      this.#nativeWorkMaybeActive = false;
      return true;
    }
    const serverExited = new AbortController();
    void server.exited.then(() => serverExited.abort());
    const deadline = AbortSignal.any([
      serverExited.signal,
      AbortSignal.timeout(this.dependencies.interruptTimeoutMs ?? interruptTimeoutMs),
    ]);
    const api = server.api(this.context.workspacePath, this.#protocolLogger).withSignal(deadline);
    try {
      const inbox = await api.inbox(root).catch(() => []);
      const inboxIds = new Set<string>([
        ...(turn && !turn.delivered ? [turn.promptId] : []),
        ...(turn ? [...turn.steers.keys()] : []),
        ...inbox
          .filter((item) => item.type === "user" && item.id.startsWith("msg_os_"))
          .map((item) => item.id),
      ]);
      await Promise.all(
        [...inboxIds].map((id) => api.cancelInbox(root, id).catch(ignoreSettledError)),
      );
      await api.interrupt(root);
      await this.#stopShells(api);
      const initialJobs = await api.jobs(root, undefined, true).catch(() => []);
      const runningJobs = initialJobs.filter((job) => job.status === "running");
      const children = new Set<string>([
        ...(turn ? turn.children.keys() : []),
        ...runningJobs.flatMap((job) => (job.childSessionID ? [job.childSessionID] : [])),
      ]);
      await Promise.all([
        ...[...children].map((child) => api.interrupt(child).catch(ignoreSettledError)),
        ...runningJobs.map((job) => api.cancelJob(job.id).catch(ignoreSettledError)),
      ]);
      while (server.isRunning) {
        const [active, jobs] = await Promise.all([
          api.activeSessions(),
          api.jobs(root, undefined, true).catch(() => []),
        ]);
        const stillRunningJobs = jobs.filter((job) => job.status === "running");
        for (const job of stillRunningJobs) {
          if (job.childSessionID && !children.has(job.childSessionID)) {
            children.add(job.childSessionID);
            await api.interrupt(job.childSessionID).catch(ignoreSettledError);
          }
          await api.cancelJob(job.id).catch(ignoreSettledError);
        }
        if (![root, ...children].some((id) => active[id]) && stillRunningJobs.length === 0) {
          this.#nativeWorkMaybeActive = false;
          return true;
        }
        await delay(100, undefined, { signal: deadline });
      }
      this.#nativeWorkMaybeActive = false;
      return true;
    } catch {
      if (!server.isRunning) {
        this.#nativeWorkMaybeActive = false;
        return true;
      }
      return false;
    }
  }

  #rules(): OpencodePermissionRule[] {
    return [
      ...opencodeAccessModeConfiguration(
        this.context.accessMode,
        opencodeOpensteerToolIds(this.context.agentTools.tools, this.#mcpServerName),
        this.#mcpServerName,
      ),
      ...leaveOutOpencodeMcpServers(
        this.context.mcpServersOff ?? [],
        this.#mcpServers,
        this.context.accessMode === "full-access" ? "allow" : "ask",
      ),
    ];
  }

  #api(): OpencodeApi {
    if (!this.#server) throw new OpensteerError({ code: "harness_error", message: unavailable });
    return this.#server
      .api(this.context.workspacePath, this.#protocolLogger)
      .withSignal(this.#life.signal);
  }

  #secrets(): readonly string[] {
    return this.#server?.secrets ?? [this.context.agentTools.token];
  }
  #addSecret(secret: string): void {
    if (secret && this.#server && !this.#server.secrets.includes(secret))
      this.#server.secrets.push(secret);
  }
  #failure(error: unknown, operation: string): OpensteerError {
    return harnessFailure(error, operation, this.#secrets());
  }
  #assertUsable(): void {
    if (this.#publisher.unusable) throw this.#publisher.unusable;
    if (!this.usable) throw new OpensteerError({ code: "harness_error", message: unavailable });
  }
}

function opencodeReloadableConfiguration(config: Record<string, unknown>) {
  const { instructions, skills, providers } = config;
  return { instructions, skills, providers };
}

function isDynamicMcpUnsupportedError(error: unknown): error is OpencodeHttpError {
  return (
    error instanceof OpencodeHttpError &&
    (error.status === 404 || error.status === 405) &&
    error.tag !== "LocationNotFoundError"
  );
}

function ignoreMcpNotFound(error: unknown): void {
  if (error instanceof OpencodeHttpError && error.status === 404) return;
  debug("Failed to remove dynamic OpenCode MCP server: %o", error);
}

function formAnswer(type: string, values: readonly string[]): OpencodeFormAnswer {
  if (type === "multiselect") return [...values];
  const value = values[0]!;
  if (type === "boolean") {
    if (value !== "true" && value !== "false") throw invalidResponse();
    return value === "true";
  }
  if (type === "number" || type === "integer") {
    const number = Number(value);
    if (
      !value.trim() ||
      !Number.isFinite(number) ||
      (type === "integer" && !Number.isInteger(number))
    )
      throw invalidResponse();
    return number;
  }
  return value;
}

function olderThanIdle(turn: OpencodeTurn, event: OpencodeEvent): boolean {
  return event.created !== undefined && event.created <= turn.lastIdleAt;
}

function settledError(error: unknown): boolean {
  return error instanceof OpencodeHttpError && [404, 409].includes(error.status);
}

function ignoreSettledError(error: unknown): void {
  if (!settledError(error)) throw error;
}

function definiteRefusal(error: unknown): boolean {
  return (
    (error instanceof OpencodeHttpError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408) ||
    (error instanceof Error && nodeErrorCode(error.cause) === "ECONNREFUSED")
  );
}

function invalidResponse(): OpensteerError {
  return new OpensteerError({ code: "bad_request", message: "Invalid OpenCode Request response" });
}

function noTurn(): OpensteerError {
  return new OpensteerError({ code: "conflict", message: "OpenCode has no active turn to steer" });
}
