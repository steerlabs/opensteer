import { randomUUID } from "node:crypto";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  engineCommands,
  planEvents,
  contextMeasurement,
  slashInput,
  backgroundWakeId,
  type HarnessMcpServers,
  type HarnessProcessLaunch,
} from "@opensteer/harness";
import { createUuidV7Mint } from "@muse-code/sdk";
import { engineDiagnosticSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import {
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  attachmentNativeImageMediaTypes,
  HarnessIdSchema,
  OpensteerError,
  type ExecutionNodeId,
  RequestFormAnswersSchema,
  createId,
  harnessCatalogEntry,
  harnessUsageLimitFailureCode,
  normalizeToolOutput,
  stripOpensteerToolPrefix,
  type HarnessInstanceId,
  type PendingRequest,
  type RequestId,
  type RequestResponse,
  type RunUsage,
  type ThreadAccessMode,
  type ToolIdentity,
  type UserId,
} from "@opensteer/core";
import {
  Deferred,
  HarnessSessionRegistry,
  HarnessSteerDeliveryUnknownError,
  SubagentNodes,
  TurnPublisher,
  assertFreshProviderSessionContext,
  boundedDenialNote,
  collectStreamText,
  createProviderProtocolLogger,
  durableHistoryWindowNotice,
  initialContinuationContextPrompt,
  meetsMinimumVersion,
  profileHarnessProviderStoreScope,
  providerSecretFile,
  readVerifiedAttachmentBytes,
  renderHarnessSkillCatalog,
  resolvedInputParts,
  resolvedInputSequence,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  secretInputAuthentication,
  spawnSupervised,
  toHarnessError,
  waitForStderrTail,
  withBackgroundTextDirectory,
  backgroundTextResult,
  harnessTurnPreamble,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessEvent,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLogoutSelection,
  type HarnessObservedUsage,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSourceDescriptor,
  type HarnessSteerInput,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  type ProviderProtocolLogger,
  type ResolvedAttachment,
  type SupervisedProcess,
  GuidanceDelivery,
  type GuidanceTicket,
  opensteerToolIdentity,
  usageWindowHasReset,
} from "@opensteer/harness";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { copyFile, mkdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MuseHarnessConfigSchema } from "./config.js";
import { resolveMuseExecutable } from "./executable.js";
import { museModelDescriptors, museSelectedEffort } from "./model-catalog.js";
import { listMuseMcpServers, signInToMuseMcpServer } from "./mcp-servers.js";
import {
  MuseApprovalResolvedSchema,
  MuseApprovalUpdatedSchema,
  MuseHost,
  MuseItemDeltaSchema,
  MuseItemEventSchema,
  MuseItemReadOutputSchema,
  MuseRequestTimeoutError,
  MuseSessionTokenUsageSchema,
  MuseSessionViewHealthChangedSchema,
  MuseTurnCompletedSchema,
  MuseUserInputSettledSchema,
  MuseViewGapSchema,
  collapseStderrTail,
  defaultMuseInterruptTimeoutMs,
  isMuseMspError,
  parseMuseApprovalDecide,
  parseMuseApprovalRequest,
  parseMuseItem,
  parseMuseModelList,
  parseMuseSessionResume,
  parseMuseSessionStart,
  parseMuseSetApprovalMode,
  parseMuseTurnStart,
  parseMuseTurnSteer,
  parseMuseUserInputRequest,
  readMuseSubscriptionUsage,
  MuseUsageRefreshResultSchema,
  type ApprovalDecideResult,
  type ApprovalRequestParams,
  type ApprovalUpdatedParams,
  type Item,
  type MuseCommandMethod,
  type MuseCommandParamsMap,
  type SessionConfig,
  type SubscriptionUsage,
  type TurnInputPart,
  type TurnStartParams,
  type UserInputAnswer,
  type UserInputQuestion,
  type UserInputRequestParams,
} from "./protocol.js";

const museSourceId = "meta";
const museDeviceMethodId = "muse-subscription";
const museApiKeyMethodId = "muse-api-key";
const museApiKeyFileName = ".opensteer-meta-api-key";
/** Muse's limit on a typed answer to one of its questions (msp `UserInputAnswer.freeText`). */
const museFreeTextMaxLength = 500;
const mintUuid = createUuidV7Mint();
const museSources = [
  {
    detail: "Meta models through Muse Code, using a subscription or Meta API key.",
    fields: [],
    kind: "first-party",
    label: "Meta",
    modelSettings: true,
    quota: "windows",
    sourceId: museSourceId,
    unattended: { methodId: museApiKeyMethodId },
    stateKinds: ["ambient", "isolated"],
  },
] as const satisfies readonly HarnessSourceDescriptor[];

const museCapabilities: HarnessCapabilities = Object.freeze({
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
  mcpImageContent: true,
  resume: true,
  steering: true,
  toolCalls: true,
  userInput: true,
  warmReuse: true,
});

const setupMethods = [
  {
    connectionSlot: "primary",
    detail: "Approve Muse Code's device code in a browser.",
    kind: "device-code",
    label: "Muse Code subscription",
    methodId: museDeviceMethodId,
  },
  {
    connectionSlot: "primary",
    detail: "Store a Meta API key in this profile's private Muse Code home.",
    inputLabel: "Meta API key",
    inputPlaceholder: "META_API_KEY",
    kind: "secret-input",
    label: "Meta API key",
    methodId: museApiKeyMethodId,
  },
] as const;

export interface MuseHarnessDependencies {
  readonly executable: string;
  /** Arguments before the Muse subcommand; fake protocol processes use this seam. */
  readonly arguments?: readonly string[];
  /** Per-RPC timeout in milliseconds; defaults to 30_000. */
  readonly requestTimeoutMs?: number;
  /** Bounded interrupt and unqueue timeout in milliseconds; defaults to 3_000. */
  readonly interruptTimeoutMs?: number;
}

const commandTimeoutMs = 30_000;
const startupTimeoutMs = 20_000;

async function museSkills(host: MuseHost, sessionId: string) {
  const result = await host
    .request("skill/list", { sessionId }, { timeoutMs: 3000 })
    .catch(() => undefined);
  if (!Array.isArray(result?.skills)) return [];
  return result.skills.filter(isRecord).map((row) => ({
    name: row.selector,
    kind: "skill",
    description: row.description,
    argumentHint: row.argumentHint,
  }));
}

export class MuseHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("muse");
  readonly sources = museSources;
  readonly accessModes = [
    "approval-required",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = museCapabilities;
  readonly configSchema = MuseHarnessConfigSchema;
  readonly environmentVariables = [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "MUSE_PROJECTS_HOME",
  ] as const;
  readonly providerStoreScope = profileHarnessProviderStoreScope;
  readonly #dependencies: MuseHarnessDependencies;

  constructor(dependencies: MuseHarnessDependencies) {
    this.#dependencies = dependencies;
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    MuseHarnessConfigSchema.parse(context.config);
    if (context.sourceId !== museSourceId) {
      return {
        detail: `Muse Code does not offer the source ${context.sourceId}`,
        status: "unavailable",
      };
    }
    const runtime = harnessCatalogEntry("muse")?.runtime;
    if (!runtime || runtime.shape !== "installed")
      throw new Error("Muse Code catalog runtime is invalid");
    const environment = await museEnvironment(context.environment, context.providerState);
    const key = environment.META_API_KEY;
    let version: string;
    try {
      version = (await this.#run(context, environment, ["--version"], commandTimeoutMs)).stdout;
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT" || String(error).includes("not on the PATH")) {
        return {
          detail: `Muse Code is not installed. Install it from ${runtime.installUrl}`,
          status: "unavailable",
        };
      }
      throw error;
    }
    if (
      !meetsMinimumVersion(
        version.replace(/^Muse Code\s+/u, "").split(/\s+/u)[0] ?? "",
        runtime.minimumVersion,
      )
    ) {
      return {
        detail: `Muse Code ${version.trim() || "unknown"} is installed; Opensteer needs ${runtime.minimumVersion} or newer`,
        status: "unavailable",
      };
    }
    let host: MuseHost | undefined;
    let forceClose = false;
    try {
      host = await MuseHost.open({
        args: [
          ...(this.#dependencies.arguments ?? []),
          "serve",
          "--disable-shell",
          "--disable-write",
          "--no-session-log",
        ],
        cwd: context.workingDirectory,
        environment,
        executable: this.#resolveExecutable(environment, context.workingDirectory),
        experimentalApi: true,
        ...(this.#dependencies.interruptTimeoutMs === undefined
          ? {}
          : { interruptTimeoutMs: this.#dependencies.interruptTimeoutMs }),
        onNotification: () => undefined,
        onProtocolError: () => undefined,
        onServerRequest: async () => ({}),
        requestedCapabilities: [],
        ...(this.#dependencies.requestTimeoutMs === undefined
          ? {}
          : { requestTimeoutMs: this.#dependencies.requestTimeoutMs }),
        signal: context.signal,
        startupTimeoutMs,
        wrapProcessLaunch: identityLaunch,
      });
      const opened = host;
      // A Meta API key runs without a Meta login, so only a subscription login is checked.
      const [modelList, account] = await Promise.all([
        opened.request("model/list", {}),
        key
          ? undefined
          : readMuseAccount(opened, () => this.#cliAccount(context, environment), context.signal),
      ]);
      if (account?.signedIn === false) return museAuthenticationRequired(context.providerState);
      const models = museModelDescriptors(parseMuseModelList(modelList));
      if (models.length === 0) {
        // A definite login with no models is the account's own state. With the sign-in unknown, an
        // empty list proves nothing: the account is checked again rather than called signed out.
        return {
          detail:
            !key && account === undefined
              ? "Muse Code reported no models and its sign-in could not be checked; Opensteer will check again"
              : "Muse Code did not report any models available to this account",
          status: "unavailable",
        };
      }
      // MSP only lists invocable skills for an open workspace session. The probe has no log or tools.
      const sessionId = mintUuid();
      const model = models[0]!;
      const skills = await opened
        .command(
          "session/start",
          {
            sessionId,
            modelId: model.nativeModelId ?? model.modelId,
            providerId: "meta",
            approvalMode: "denyUnmatched",
            permissionProfile: ":ask-me",
            config: { mcpServers: {} },
            workspaceRoot: context.workingDirectory,
            workspaceRoots: [context.workingDirectory],
          },
          { timeoutMs: 3000 },
        )
        .then(
          () => museSkills(opened, sessionId),
          () => [],
        );
      context.signal.throwIfAborted();
      const observed = withRefusedUsage(
        account?.usage ? observedUsage(account.usage) : undefined,
        context.providerState.continuationKey,
        Date.now(),
      );
      const billingLabel = account?.plan ? safeLabel(account.plan) : "";
      return {
        connections: [
          {
            authKind: key ? "api-key" : "subscription",
            connectionSlot: "primary",
            label: "Muse Code",
            logoutSupported: true,
            status: "connected",
            ...(observed ? { usage: observed } : {}),
            ...(billingLabel ? { billingLabel } : {}),
          },
        ],
        detail: "Muse Code is ready",
        commands: engineCommands([{ name: "compact" }, ...skills]),
        models,
        setupMethods: museSetupMethods(context.providerState),
        status: "ready",
      };
    } catch (error) {
      forceClose = true;
      throw error;
    } finally {
      await host?.close({ force: forceClose });
    }
  }

  /**
   * The sign-in fact from a Muse Code without `usage/refresh`: `muse usage` refuses a host with no
   * Meta login. Its output is only optional usage, so an unreadable answer never blocks the account.
   */
  async #cliAccount(
    context: HarnessInspectionContext,
    environment: Readonly<Record<string, string>>,
  ): Promise<MuseAccount | undefined> {
    const checked = await this.#run(
      context,
      environment,
      ["usage", "--json"],
      commandTimeoutMs,
      true,
    );
    if (checked.exitCode !== 0) {
      return /not logged in|not authenticated/iu.test(checked.stderr)
        ? { signedIn: false }
        : undefined;
    }
    let output: unknown;
    try {
      output = JSON.parse(checked.stdout) as unknown;
    } catch {
      return { signedIn: true };
    }
    // 1.5 wraps the observation as `{schemaVersion, allowance, reason, hint}`; older builds print it bare.
    const usage =
      readMuseSubscriptionUsage(output) ??
      readMuseSubscriptionUsage(recordValue(output, "allowance"));
    return { signedIn: true, ...(usage ? { usage } : {}) };
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart> {
    MuseHarnessConfigSchema.parse(context.config);
    assertSelection(selection.connectionSlot);
    if (selection.methodId === museApiKeyMethodId) {
      if (context.providerState.kind !== "isolated") {
        throw new OpensteerError({
          code: "bad_request",
          message: "Add a private Muse Code profile to store a Meta API key",
        });
      }
      return secretInputAuthentication({
        cancelledDetail: "The Meta API key was not entered",
        engineLabel: "Muse Code",
        inputLabel: "Meta API key",
        maximumLength: 16_384,
        requiredMessage: "Meta API key is required",
        signal: context.signal,
        store: async (secret) => {
          await museApiKeyFile(context.providerState).write(secret);
          forgetRefusal(context.providerState.continuationKey);
        },
        storeFailedDetail: "The Meta API key could not be stored",
      });
    }
    if (selection.methodId !== museDeviceMethodId) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Muse Code setup method" });
    }
    return this.#deviceAuthentication(context);
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection = {},
  ): Promise<void> {
    assertSelection(selection.connectionSlot);
    const key = await museApiKey(context.providerState);
    if (key && context.providerState.kind === "isolated") {
      await museApiKeyFile(context.providerState).remove();
      forgetRefusal(context.providerState.continuationKey);
      return;
    }
    const environment = await museEnvironment(context.environment, context.providerState);
    const result = await this.#run(context, environment, ["logout"], 30_000, true);
    if (result.exitCode !== 0)
      throw new OpensteerError({ code: "harness_error", message: "Muse Code could not sign out" });
    forgetRefusal(context.providerState.continuationKey);
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    forgetRefusal(context.providerState.continuationKey);
    if (context.providerState.kind !== "isolated") return;
    await museApiKeyFile(context.providerState).remove();
    const home = context.providerState.providerHomeDirectory;
    if (home) await rm(join(home, "config", "muse", "auth.json"), { force: true });
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    if (context.sourceId !== museSourceId) {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Muse Code source" });
    }
    MuseHarnessConfigSchema.parse(context.config);
    return new MuseHarnessAdapter(context.instanceId, this.#dependencies);
  }

  async #deviceAuthentication(
    context: HarnessAuthenticationContext,
  ): Promise<HarnessAuthenticationStart> {
    const environment = await museEnvironment(context.environment, context.providerState);
    const process = spawnSupervised({
      args: [...(this.#dependencies.arguments ?? []), "login"],
      cwd: context.workingDirectory,
      environment,
      executable: this.#resolveExecutable(environment, context.workingDirectory),
      maxOutputBytes: 64 * 1_024,
      signal: context.signal,
    });
    const challenge = await waitForDeviceCode(process, context.signal);
    const result = process.exited.then((exit) => {
      if (exit.code !== 0)
        return { detail: "Muse Code sign-in was canceled or failed", status: "failed" } as const;
      forgetRefusal(context.providerState.continuationKey);
      return { status: "ready" } as const;
    });
    return {
      cancel: async () => process.terminate(0),
      challenge,
      result,
      status: "pending",
    };
  }

  readonly mcpServers: HarnessMcpServers = {
    list: async (context) => listMuseMcpServers(await this.#mcpLaunch(context), context.signal),
    signIn: async (context, name) =>
      signInToMuseMcpServer(await this.#mcpLaunch(context), name, context.signal),
    stateKinds: ["ambient"],
  };

  async #mcpLaunch(context: HarnessInspectionContext): Promise<HarnessProcessLaunch> {
    const environment = await museEnvironment(context.environment, context.providerState);
    return {
      args: this.#dependencies.arguments ?? [],
      cwd: context.workingDirectory,
      environment,
      executable: this.#resolveExecutable(environment, context.workingDirectory),
    };
  }

  #resolveExecutable(environment: Readonly<Record<string, string>>, cwd: string): string {
    return resolveMuseExecutable(this.#dependencies.executable, { cwd, environment });
  }

  async #run(
    context: HarnessInspectionContext,
    environment: Readonly<Record<string, string>>,
    args: readonly string[],
    timeoutMs: number,
    allowFailure = false,
  ): Promise<{
    readonly exitCode: number | null;
    readonly stderr: string;
    readonly stdout: string;
  }> {
    const lifetime = new AbortController();
    const process = spawnSupervised({
      args: [...(this.#dependencies.arguments ?? []), ...args],
      cwd: context.workingDirectory,
      environment,
      executable: this.#resolveExecutable(environment, context.workingDirectory),
      maxOutputBytes: 256 * 1_024,
      signal: AbortSignal.any([lifetime.signal, context.signal]),
    });
    const timer = setTimeout(() => lifetime.abort(), timeoutMs);
    timer.unref?.();
    const [stdout, stderr, exit] = await Promise.all([
      collectStreamText(process.stdout),
      collectStreamText(process.stderr),
      process.exited,
    ]).finally(() => clearTimeout(timer));
    const redactedStderr = redactNetworkCredentials(stderr, engineDiagnosticSecrets(environment));
    if (!allowFailure && exit.code !== 0) {
      const detail = collapseStderrTail(redactedStderr);
      throw new OpensteerError({
        code: "harness_error",
        message: detail ? `Muse Code command failed: ${detail}` : "Muse Code command failed",
      });
    }
    return {
      exitCode: exit.code,
      stderr: redactedStderr,
      stdout,
    };
  }
}

class MuseHarnessAdapter implements HarnessAdapter {
  readonly capabilities = museCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #dependencies: MuseHarnessDependencies;
  readonly #sessions = new HarnessSessionRegistry<MuseHarnessSession>("Muse Code");

  constructor(instanceId: HarnessInstanceId, dependencies: MuseHarnessDependencies) {
    this.instanceId = instanceId;
    this.#dependencies = dependencies;
  }

  async generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    return backgroundTextResult(signal, async () => {
      return withBackgroundTextDirectory(context, signal, async (directory) => {
        signal.throwIfAborted();
        const workspace = join(directory, "workspace");
        const config = join(directory, "config");
        const data = join(directory, "data");
        const projects = join(directory, "projects");
        await Promise.all(
          [workspace, config, data, projects].map((path) =>
            mkdir(path, { recursive: true, mode: 0o700 }),
          ),
        );
        await copyMuseAuthentication(context, config);
        const environment = await museEnvironment(context.environment, context.providerState, {
          XDG_CONFIG_HOME: config,
          XDG_DATA_HOME: data,
          MUSE_PROJECTS_HOME: projects,
          HOME: directory,
        });
        let host: MuseHost | undefined;
        let text = "";
        let failure: string | undefined;
        let settled = false;
        const done = new Deferred<void>();
        const settle = () => {
          if (settled) return;
          settled = true;
          done.resolve();
        };
        const sessionId = mintUuid();
        try {
          host = await MuseHost.open({
            maxOutputBytes: 64 * 1024,
            args: [
              ...(this.#dependencies.arguments ?? []),
              "serve",
              "--disable-shell",
              "--disable-write",
              "--no-session-log",
            ],
            cwd: workspace,
            environment,
            executable: resolveMuseExecutable(this.#dependencies.executable, {
              cwd: workspace,
              environment,
            }),
            ...(this.#dependencies.interruptTimeoutMs === undefined
              ? {}
              : { interruptTimeoutMs: this.#dependencies.interruptTimeoutMs }),
            onNotification: (method, params) => {
              try {
                if (method === "item/completed") {
                  const parsed = MuseItemEventSchema.safeParse(params);
                  if (parsed.success) {
                    const item = parseMuseItem(parsed.data.item);
                    if (item.kind === "agentMessage" && item.text) {
                      text += item.text;
                      if (text.length > 20_000) {
                        void host?.close();
                        settle();
                      }
                    }
                  }
                }
                if (method === "turn/completed") {
                  const parsed = MuseTurnCompletedSchema.safeParse(params);
                  if (!parsed.success) return;
                  if (parsed.data.terminal !== "completed") {
                    failure = parsed.data.error?.message ?? parsed.data.reason ?? "failed";
                  }
                  settle();
                }
              } catch {
                // Never abort the SDK read loop from a malformed notification.
              }
            },
            onProtocolError: () => {
              failure ??= "failed";
              settle();
            },
            onServerRequest: async () => {
              failure ??= "refused";
              settle();
              void host?.close();
              return {};
            },
            requestedCapabilities: [],
            ...(this.#dependencies.requestTimeoutMs === undefined
              ? {}
              : { requestTimeoutMs: this.#dependencies.requestTimeoutMs }),
            signal,
            startupTimeoutMs,
            wrapProcessLaunch: context.wrapProcessLaunch,
          });
          const opened = host;
          let disconnecting = false;
          const onDisconnect = async () => {
            if (settled || disconnecting || signal.aborted) return;
            disconnecting = true;
            const stderr = await waitForStderrTail(opened.stderrTail, 250);
            if (settled || signal.aborted) return;
            const detail = collapseStderrTail(stderr);
            failure ??= detail
              ? `Muse Code exited unexpectedly: ${detail}`
              : "Muse Code exited unexpectedly";
            settle();
          };
          void opened.connection.closed.then(onDisconnect);
          void opened.exited.then(onDisconnect);
          parseMuseSessionStart(
            await opened.command("session/start", {
              approvalMode: "denyUnmatched",
              config: { mcpServers: {} },
              modelId: modelSelection.nativeModelId ?? modelSelection.modelId,
              permissionProfile: ":ask-me",
              providerId: "meta",
              sessionId,
              workspaceRoot: workspace,
              workspaceRoots: [workspace],
            }),
          );
          const result = parseMuseTurnStart(
            await opened.startTurn({
              displayText: prompt,
              ifBusy: "queue",
              input: [{ text: prompt, type: "text" }],
              ...(await turnEffort(opened, sessionId, modelSelection)),
              sessionId,
              workspaceRoots: [workspace],
            }),
          );
          if (result.disposition !== "started")
            throw new Error("Muse Code did not start the title turn");
          const abort = () => void opened.close({ force: true }).then(() => settle());
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          try {
            await done.promise;
            signal.throwIfAborted();
            if (failure)
              throw new Error(
                redactNetworkCredentials(failure, engineDiagnosticSecrets(environment)),
              );
            if (!text.trim()) throw new Error("Muse Code did not return a title");
            return text.trim();
          } finally {
            signal.removeEventListener("abort", abort);
          }
        } finally {
          settled = true;
          await host?.close();
        }
      });
    });
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertNativeSession(context);
    assertFreshProviderSessionContext(context);
    const reference = mintUuid();
    if (context.nativeFork)
      return this.#sessions.openUnreferenced(() => this.#open(reference, context, false));
    return this.#sessions.open(reference, () => this.#open(reference, context, false));
  }

  async resumeSession(reference: string, context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertNativeSession(context);
    if (!/^[0-9a-f-]{36}$/iu.test(reference)) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Invalid Muse Code session reference",
      });
    }
    return this.#sessions.open(reference, () => this.#open(reference, context, true));
  }

  close(): Promise<void> {
    return this.#sessions.close();
  }

  #open(
    reference: string,
    context: HarnessSessionContext,
    resume: boolean,
  ): Promise<MuseHarnessSession> {
    return MuseHarnessSession.open(this.#dependencies, context, reference, resume, (session) =>
      this.#sessions.release(session),
    );
  }
}

interface ActiveTurn {
  effort?: Awaited<ReturnType<typeof turnEffort>>;
  compact?: boolean;
  readonly joined: Set<string>;
  readonly completion: Deferred<void>;
  readonly nodes: SubagentNodes;
  /** Items opened but not yet completed, so `item/delta` can be routed by kind. */
  readonly openItems: Map<string, OpenItem>;
  readonly requestedBy: UserId;
  readonly runId: HarnessRunInput["runId"];
  readonly workflows: Set<string>;
  readonly itemRevisions: Map<string, number>;
  readonly settledNodes: Set<string>;
  readonly settledRequests: Set<string>;
  readonly workflowPhases: Map<string, string[]>;
  readonly subagents: Set<string>;
  readonly childIds: Set<string>;
  readonly childSessionIds: Set<string>;
  readonly deferredChildApprovals: ApprovalRequestParams[];
  beforeStart?: Array<(active: ActiveTurn) => void>;
  guidance?: GuidanceTicket;
  interruptPromise?: Promise<void>;
  interruptRequested: boolean;
  rootCompleted: boolean;
  terminal: boolean;
  turnId?: string;
  usage?: RunUsage;
}

interface OpenItem {
  readonly callId: string;
  readonly kind: string;
  summaryPart?: number;
}

type MusePending =
  | {
      readonly kind: "approval";
      readonly nativeId: string;
      /** What the person was shown, and answers. */
      request: ApprovalRequestParams;
      /** What Muse has made of it since, while an answer to `request` was on its way. */
      since?: ApprovalRequestParams;
      /** True after a non-terminal `approval/decide` succeeded for the current requirement stage. */
      stageDecided: boolean;
    }
  | {
      readonly kind: "input";
      readonly nativeId: string;
      readonly request: UserInputRequestParams;
    };

class MuseHarnessSession implements HarnessSession {
  #reference: string;
  get providerSessionReference(): string {
    return this.#reference;
  }
  readonly events: AsyncIterable<HarnessEvent>;
  readonly #dependencies: MuseHarnessDependencies;
  #context: HarnessSessionContext;
  readonly #onClose: (session: MuseHarnessSession) => void;
  readonly #publisher: TurnPublisher;
  readonly #protocolLogger: ProviderProtocolLogger;
  readonly #pending = new Map<RequestId, MusePending>();
  readonly #pendingByNativeId = new Map<string, RequestId>();
  readonly #answering = new Map<string, number | true>();
  readonly #autoApprovals = new Map<string, ApprovalRequestParams>();
  readonly #disconnectingHosts = new WeakSet<MuseHost>();
  #host: MuseHost | undefined;
  #closingHost: Promise<void> | undefined;
  #diagnosticSecrets: readonly string[] = [];
  #active: ActiveTurn | undefined;
  #wake: undefined | { wakeId: string; turnId: string; events: Array<[string, unknown]> };
  readonly #endedTurns = new Set<string>();
  #closed = false;
  #compacting = false;
  #guidance = new GuidanceDelivery();
  #approvalOutlivesRun = false;
  #sessionUnusable = false;
  readonly #processLifetime = new AbortController();
  readonly #abortListener = () => void this.stop();
  #skillCatalog: string | undefined;
  #latestUsage: SubscriptionUsage | undefined;
  #stopPromise: Promise<void> | undefined;

  private constructor(
    dependencies: MuseHarnessDependencies,
    context: HarnessSessionContext,
    reference: string,
    onClose: (session: MuseHarnessSession) => void,
  ) {
    this.#dependencies = dependencies;
    this.#context = context;
    this.#reference = reference;
    this.#onClose = onClose;
    this.#publisher = new TurnPublisher();
    this.#protocolLogger = createProviderProtocolLogger({
      directory: context.protocolLogDirectory,
      driver: "muse",
      secrets: engineDiagnosticSecrets(context.environment),
      sessionKey: context.threadId,
    });
    this.events = this.#publisher.events;
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  get usable(): boolean {
    return (
      !this.#closed &&
      !this.#sessionUnusable &&
      !this.#publisher.unusable &&
      this.#host !== undefined
    );
  }

  static async open(
    dependencies: MuseHarnessDependencies,
    context: HarnessSessionContext,
    reference: string,
    resume: boolean,
    onClose: (session: MuseHarnessSession) => void,
  ): Promise<MuseHarnessSession> {
    assertNativeSession(context);
    const session = new MuseHarnessSession(dependencies, context, reference, onClose);
    try {
      session.#skillCatalog = await renderHarnessSkillCatalog(context.skills);
      await session.#launch(resume);
      return session;
    } catch (error) {
      await session.#stop(false, true);
      throw normalizeResumeError(error, resume);
    }
  }

  async execute(run: HarnessRunInput): Promise<void> {
    this.#assertUsable();
    if (this.#active)
      throw new OpensteerError({
        code: "conflict",
        message: "Muse Code already has an active turn",
      });
    if (!this.#host) await this.#launch(true);
    const active: ActiveTurn = {
      joined: new Set(),
      completion: new Deferred<void>(),
      interruptRequested: run.signal.aborted,
      nodes: new SubagentNodes((event) => this.#publish(event)),
      openItems: new Map(),
      requestedBy: run.requestedBy,
      rootCompleted: false,
      runId: run.runId,
      terminal: false,
      workflows: new Set(),
      itemRevisions: new Map(),
      settledNodes: new Set(),
      settledRequests: new Set(),
      workflowPhases: new Map(),
      subagents: new Set(),
      childIds: new Set(),
      childSessionIds: new Set(),
      deferredChildApprovals: [],
    };
    this.#active = active;
    const abort = () => {
      active.interruptRequested = true;
      void this.interrupt();
    };
    if (!run.signal.aborted) run.signal.addEventListener("abort", abort, { once: true });
    try {
      if (run.signal.aborted) {
        this.#terminal(active, "interrupted");
        return;
      }
      const host = this.#requireHost();
      const wake = this.#wake;
      if (wake && run.inputs.some((input) => backgroundWakeId(input) === wake.wakeId)) {
        this.#wake = undefined;
        active.turnId = wake.turnId;
        this.#publish(runStartedEvent());
        for (const [method, params] of wake.events) {
          if (active.terminal) break;
          this.#notification(method, params);
        }
        await active.completion.promise;
        return;
      }
      const first = run.inputs[0];
      if (
        first &&
        run.inputs.length === 1 &&
        slashInput(first) &&
        !run.attachments?.size &&
        resolvedInputParts(first, run.attachments).body.trim() === "/compact"
      ) {
        active.compact = true;
        this.#compacting = true;
        this.#publish(runStartedEvent());
        try {
          const result = await this.#callHostCommand("session/compact", {
            sessionId: this.providerSessionReference,
          });
          if (!active.terminal && result.status !== "accepted")
            this.#failure(
              active,
              this.#refusal(result.reason ?? "Muse has no context to compact."),
            );
          await active.completion.promise;
        } finally {
          this.#compacting = false;
        }
        return;
      }
      await this.#callHostCommand("session/setModel", {
        model: {
          modelId: nativeModel(this.#context),
          providerId: "meta",
        },
        sessionId: this.providerSessionReference,
      });
      await this.#applyApprovalMode(host);
      const workspace = await realpath(this.#context.workspacePath);
      const roots = await Promise.all(
        [workspace, ...this.#context.writableRoots].map((path) => realpath(path)),
      );
      this.#skillCatalog = await renderHarnessSkillCatalog(this.#context.skills);
      const input = await museTurnInput(run.inputs, run.attachments, this.#turnNotices(run));
      if (first && slashInput(first) && input[0]?.type === "text" && input[0].text) {
        const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(input[0].text);
        if (
          match?.[1] &&
          (await museSkills(host, this.providerSessionReference)).some(
            (skill) => skill.name === match[1],
          )
        ) {
          input[0] = {
            type: "skill",
            selector: match[1],
            ...(match[2] ? { arguments: match[2] } : {}),
          };
        }
      }
      active.effort = await turnEffort(
        host,
        this.providerSessionReference,
        this.#context.modelSelection,
      );
      if (active.interruptRequested) {
        this.#terminal(active, "interrupted");
        return;
      }
      // The SDK can dispatch events from the same read as the ack before startTurn resolves.
      active.beforeStart = [];
      const result = parseMuseTurnStart(
        await this.#callHostStartTurn({
          displayText: run.inputs
            .flatMap((input) => resolvedInputParts(input, run.attachments).body)
            .join("\n"),
          ifBusy: "queue",
          input,
          ...active.effort,
          sessionId: this.providerSessionReference,
          workspaceRoots: [...new Set(roots)],
        }),
      );
      const events = active.beforeStart;
      delete active.beforeStart;
      if (result.disposition !== "started") {
        let retryable = false;
        let message = "Muse Code did not start a new turn. Try again when the session is idle.";
        if (result.disposition === "queued") {
          try {
            await host.unqueueTurn({
              sessionId: this.providerSessionReference,
              turnId: result.turnId,
            });
            retryable = true;
          } catch {
            // Reclaim lost the race (or timed out): stop the launched turn and retire this session.
            this.#sessionUnusable = true;
            await host
              .interruptTurn({ sessionId: this.providerSessionReference, turnId: result.turnId })
              .catch(() => undefined);
            message = "Muse Code started a queued turn that could not be reclaimed cleanly.";
          }
        } else {
          this.#sessionUnusable = true;
        }
        if (active.interruptRequested) {
          this.#terminal(active, "interrupted");
        } else {
          this.#failure(active, { code: "conflict", message, retryable });
        }
        return;
      }
      if (active.terminal) {
        this.#sessionUnusable = true;
        await host
          .interruptTurn({ sessionId: this.providerSessionReference, turnId: result.turnId })
          .catch(() => undefined);
        return;
      }
      active.turnId = result.turnId;
      this.#publish(runStartedEvent());
      for (const event of events) {
        try {
          event(active);
        } catch (error) {
          this.#protocolLogger.logMeta("notification.replay_error", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (active.interruptRequested) await this.interrupt();
      await active.completion.promise;
    } catch (error) {
      if (!active.terminal) this.#failure(active, this.#refusal(error));
    } finally {
      run.signal.removeEventListener("abort", abort);
      this.#cancelPending("run-ended");
      if (this.#active === active) this.#active = undefined;
    }
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const active = this.#active;
    if (!active?.turnId || active.terminal) {
      throw new OpensteerError({ code: "conflict", message: "Muse Code has no steerable turn" });
    }
    const turnInput = await museTurnInput([input.input], input.attachments);
    this.#assertUsable();
    if (this.#active !== active || !active.turnId || active.terminal) {
      throw new OpensteerError({ code: "conflict", message: "Muse Code has no steerable turn" });
    }
    this.#requireHost();
    const expectedTurnId = active.turnId;
    let result: ReturnType<typeof parseMuseTurnSteer>;
    try {
      result = parseMuseTurnSteer(
        await this.#callHostCommand("turn/steer", {
          expectedTurnId,
          input: turnInput,
          ...active.effort,
          sessionId: this.providerSessionReference,
        }),
      );
    } catch (error) {
      throw toMuseSteerError(error);
    }
    if (result.turnId !== expectedTurnId) {
      throw new HarnessSteerDeliveryUnknownError("Muse Code steered a different turn");
    }
  }

  async stopNode(nodeId: ExecutionNodeId): Promise<void> {
    const active = this.#active;
    const key = active?.nodes.keyForNode(nodeId);
    if (!active || active.terminal || active.interruptRequested || !key || !this.#host)
      throw new OpensteerError({
        code: "conflict",
        message: "Muse Code has no running child for this subagent",
      });
    if (active.subagents.has(key))
      await this.#callHostCommand("subagent/stop", {
        sessionId: this.providerSessionReference,
        subagentId: key,
        reason: "Opensteer subagent stopped",
      });
    else if (key.startsWith("workflow:") && active.workflows.has(key.slice(9)))
      await this.#callHostCommand("workflow/cancel", {
        sessionId: this.providerSessionReference,
        workflowRunId: key.slice(9),
      });
    else
      throw new OpensteerError({
        code: "conflict",
        message: "Muse Code cannot stop this workflow member separately",
      });
  }

  async interrupt(): Promise<void> {
    const active = this.#active;
    if (!active || active.terminal) return;
    active.interruptRequested = true;
    if (!active.turnId && !active.compact) return;
    if (this.#compacting) {
      this.#hostFailure(
        new OpensteerError({
          code: "harness_error",
          message: "Muse Code host closed to interrupt compaction",
        }),
      );
      await this.#closingHost;
      return;
    }
    if (!active.turnId) return;
    if (active.interruptPromise) {
      await active.interruptPromise;
      return;
    }
    const host = this.#host;
    if (!host) return;
    const interruptTimeoutMs =
      this.#dependencies.interruptTimeoutMs ?? defaultMuseInterruptTimeoutMs;
    const runInterrupt = async () => {
      const commands: Promise<unknown>[] = [
        host.interruptTurn(
          {
            sessionId: this.providerSessionReference,
            turnId: active.turnId!,
          },
          { timeoutMs: interruptTimeoutMs },
        ),
      ];
      for (const key of active.subagents) {
        commands.push(
          host.command(
            "subagent/stop",
            {
              reason: "Opensteer Run stopped",
              sessionId: this.providerSessionReference,
              subagentId: key,
            },
            { timeoutMs: interruptTimeoutMs },
          ),
        );
      }
      for (const workflowRunId of active.workflows) {
        commands.push(
          host.command(
            "workflow/cancel",
            {
              sessionId: this.providerSessionReference,
              workflowRunId,
            },
            { timeoutMs: interruptTimeoutMs },
          ),
        );
      }
      const results = await Promise.allSettled(commands);
      const timedOut = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected" && result.reason instanceof MuseRequestTimeoutError,
      );
      if (timedOut) {
        this.#hostFailure(
          toHarnessError(timedOut.reason, "Muse Code interrupt timed out; host closed"),
        );
        return;
      }
      if (active.terminal) return;
      const confirmed = await Promise.race([
        active.completion.promise.then(() => true),
        delayMs(interruptTimeoutMs).then(() => false),
      ]);
      if (!confirmed && !active.terminal) {
        this.#hostFailure(
          new OpensteerError({
            code: "harness_error",
            message: "Muse Code did not confirm interruption in time; host closed",
          }),
        );
      }
    };
    active.interruptPromise = runInterrupt();
    await active.interruptPromise;
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    this.#assertUsable();
    const pending = this.#pending.get(requestId);
    if (!pending)
      throw new OpensteerError({ code: "not_found", message: "Muse Code Request not found" });
    if (pending.kind === "approval") {
      if (response.kind !== "choice") throw invalidResponse();
      if (pending.stageDecided) {
        throw new OpensteerError({ code: "not_found", message: "Muse Code Request not found" });
      }
      const choice = pending.request.availableChoices.find(
        (candidate) => candidate.choiceId === response.optionId,
      );
      if (!choice) throw invalidResponse();
      const feedback = response.text
        ? boundedDenialNote(response.text, { maximumBytes: 20_000, tooLong: invalidResponse })
        : undefined;
      const requirementId = pending.request.currentRequirementId;
      const nativeKey = nativeApprovalKey(pending.request.approvalId);
      this.#noteApprovalScope(choice);
      this.#answering.set(nativeKey, requirementId.sourceIndex);
      try {
        const decided = parseMuseApprovalDecide(
          await this.#callHostCommand("approval/decide", {
            approvalId: pending.request.approvalId,
            choiceId: choice.choiceId,
            ...(feedback && choice.acceptsFeedback ? { feedback } : {}),
            requirementId,
            sessionId: this.providerSessionReference,
          }),
        );
        const current = this.#pending.get(requestId);
        if (decided.terminal) {
          this.#active?.settledRequests.add(nativeKey);
          if (current === pending) this.#deletePending(requestId);
        } else if (
          current === pending &&
          current.kind === "approval" &&
          current.request.currentRequirementId.sourceIndex === requirementId.sourceIndex
        ) {
          // Multi-stage approval: retain pending state until the next stage arrives or approval/resolved settles it.
          current.stageDecided = true;
        }
      } catch (error) {
        // Muse refused it because the stage had changed: the person is asked about what it is now,
        // in a Request of its own, since this one has had its answer.
        if (isMuseMspError(error) && pending.since && this.#pending.get(requestId) === pending) {
          this.#answering.delete(nativeKey);
          this.#openApproval(pending.since, true);
        }
        throw error;
      } finally {
        if (this.#answering.get(nativeKey) === requirementId.sourceIndex) {
          this.#answering.delete(nativeKey);
        }
      }
      return;
    }
    if (response.kind !== "form") throw invalidResponse();
    const answers = RequestFormAnswersSchema.parse(response.answers);
    const wireAnswers = formatMuseUserInputAnswers(pending.request.questions, answers);
    const nativeKey = nativeInputKey(pending.request.userInputId);
    this.#answering.set(nativeKey, true);
    try {
      await this.#callHostCommand("userInput/answer", {
        answers: wireAnswers,
        sessionId: this.providerSessionReference,
        userInputId: pending.request.userInputId,
      });
      this.#active?.settledRequests.add(nativeKey);
      if (this.#pending.get(requestId) === pending) this.#deletePending(requestId);
    } finally {
      this.#answering.delete(nativeKey);
    }
  }

  rebind(context: HarnessSessionContext): void {
    if (this.#active) throw new Error("A Muse session cannot be rebound during a Run");
    this.#assertUsable();
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    this.#context = context;
    context.signal.addEventListener("abort", this.#abortListener, { once: true });
  }

  async releaseForReuse(): Promise<boolean> {
    return (
      !this.#closed &&
      !this.#publisher.unusable &&
      !this.#active &&
      !this.#compacting &&
      !this.#approvalOutlivesRun &&
      !this.#sessionUnusable &&
      !!this.#host &&
      this.#pending.size === 0 &&
      this.#autoApprovals.size === 0
    );
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop(true);
    return this.#stopPromise;
  }

  async #callHostCommand<M extends MuseCommandMethod>(
    method: M,
    params: MuseCommandParamsMap[M],
    options?: { readonly commandId?: string; readonly timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    try {
      return await this.#requireHost().command(method, params, options);
    } catch (error) {
      if (error instanceof MuseRequestTimeoutError) {
        const failure = toHarnessError(error, `${error.message}; host closed`);
        this.#hostFailure(failure);
        throw failure;
      }
      throw error;
    }
  }

  async #callHostStartTurn(
    params: Omit<TurnStartParams, "commandId">,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.#requireHost().startTurn(params);
    } catch (error) {
      if (error instanceof MuseRequestTimeoutError) {
        const failure = toHarnessError(error, `${error.message}; host closed`);
        this.#hostFailure(failure);
        throw failure;
      }
      throw error;
    }
  }

  async #launch(resume: boolean): Promise<void> {
    if (this.#closed) throw new Error("Muse Code session is closed");
    this.#guidance = new GuidanceDelivery();
    this.#compacting = false;
    const environment = await museEnvironment(
      this.#context.environment,
      this.#context.providerState,
    );
    const workspace = await realpath(this.#context.workspacePath);
    const host = await MuseHost.open({
      args: [
        ...(this.#dependencies.arguments ?? []),
        "serve",
        "--trust-workspace",
        ...(this.#context.accessMode === "full-access" ? ["--disable-sandbox"] : []),
      ],
      cwd: workspace,
      environment,
      executable: resolveMuseExecutable(this.#dependencies.executable, {
        cwd: workspace,
        environment,
      }),
      ...(this.#dependencies.interruptTimeoutMs === undefined
        ? {}
        : { interruptTimeoutMs: this.#dependencies.interruptTimeoutMs }),
      onNotification: (method, params) => this.#notification(method, params),
      onProtocolError: (error) => {
        const stderr = collapseStderrTail(host.stderrTail.tail(1_000));
        const base = toHarnessError(error, "Muse Code protocol failed");
        this.#hostFailure(
          stderr && !base.message.includes(stderr)
            ? new OpensteerError({
                code: base.code,
                message: `${base.message}: ${stderr}`,
                cause: base,
              })
            : base,
        );
      },
      onServerRequest: (method, params) => this.#serverRequest(method, params),
      protocolLogger: this.#protocolLogger,
      ...(this.#dependencies.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: this.#dependencies.requestTimeoutMs }),
      signal: this.#processLifetime.signal,
      startupTimeoutMs,
      wrapProcessLaunch: (launch) => {
        const wrapped = this.#context.wrapProcessLaunch(launch);
        this.#diagnosticSecrets = engineDiagnosticSecrets(wrapped.environment);
        return wrapped;
      },
    });
    if (!host.initializeResult.grantedCapabilities.includes("sessionMcp")) {
      await host.close({ force: true });
      throw new OpensteerError({
        code: "harness_error",
        message: "Muse Code did not grant required session MCP support",
      });
    }
    this.#host = host;
    void host.exited.then((exit) => {
      void this.#handleHostDisconnect(host, exit);
    });
    void host.connection.closed.then(() => {
      void this.#handleHostDisconnect(host);
    });
    const fork = !resume && this.#context.nativeFork;
    if (fork) {
      const result = await host
        .command("session/fork", {
          sessionId: fork.reference,
          cutPoint: { lastTurnId: fork.turnId },
          excludeItems: true,
        })
        .then(parseMuseSessionResume)
        .catch(() => null);
      if (
        result &&
        result.session.forkedFrom?.cutExplicit &&
        result.session.forkedFrom.sessionId === fork.reference &&
        result.session.sessionId !== fork.reference &&
        !result.pendingRequests.length &&
        !result.session.activeTurnId
      ) {
        // session/fork does not take a permission profile. Reopen the copy on the
        // target task's profile and MCP configuration before starting any turn.
        this.#host = undefined;
        await host.close();
        this.#reference = result.session.sessionId;
        this.#context = { ...this.#context, initialContext: null };
        return this.#launch(true);
      }
    }
    const common = {
      config: museSessionConfig(this.#context),
      modelId: nativeModel(this.#context),
      permissionProfile: permissionProfile(this.#context.accessMode),
      sessionId: this.providerSessionReference,
    };
    if (resume) {
      const result = parseMuseSessionResume(
        await host.command("session/resume", { ...common, excludeItems: true }),
      );
      if (result.session.sessionId !== this.providerSessionReference)
        throw new Error("Muse Code resumed the wrong session");
      if (result.history.noneReason === "projectionUnavailable") {
        throw new OpensteerError({
          code: "harness_error",
          message: "Muse Code cannot stream this session because its live view is unavailable",
        });
      }
      await this.#applyApprovalMode(host);
      await host.command("session/setModel", {
        model: { modelId: nativeModel(this.#context), providerId: "meta" },
        sessionId: this.providerSessionReference,
      });
    } else {
      const result = parseMuseSessionStart(
        await host.command("session/start", {
          ...common,
          approvalMode: approvalMode(this.#context.accessMode),
          providerId: "meta",
          workspaceRoot: workspace,
          workspaceRoots: [workspace],
        }),
      );
      if (result.session.sessionId !== this.providerSessionReference)
        throw new Error("Muse Code started the wrong session");
    }
  }

  async #handleHostDisconnect(
    host: MuseHost,
    knownExit?: { readonly code: number | null; readonly signal: NodeJS.Signals | null },
  ): Promise<void> {
    if (this.#host !== host || this.#closed || this.#disconnectingHosts.has(host)) return;
    this.#disconnectingHosts.add(host);
    const [exit, stderr] = await Promise.all([
      knownExit
        ? Promise.resolve(knownExit)
        : Promise.race([host.exited.catch(() => undefined), delayMs(250).then(() => undefined)]),
      waitForStderrTail(host.stderrTail, 250),
    ]);
    if (this.#host !== host || this.#closed) return;
    const stderrDetail = collapseStderrTail(stderr);
    let message: string;
    if (exit) {
      const statusDetail =
        exit.code !== null ? ` (${exit.code})` : exit.signal ? ` (${exit.signal})` : "";
      const prefix =
        this.#active && !this.#active.terminal
          ? `Muse Code exited during the turn${statusDetail}`
          : `Muse Code exited unexpectedly${statusDetail}`;
      message = stderrDetail ? `${prefix}: ${stderrDetail}` : prefix;
    } else {
      message = stderrDetail
        ? `Muse Code connection closed unexpectedly: ${stderrDetail}`
        : "Muse Code connection closed unexpectedly";
    }
    this.#protocolLogger.logMeta("host.disconnected", {
      code: exit?.code ?? null,
      message,
      signal: exit?.signal ?? null,
    });
    this.#hostFailure(new OpensteerError({ code: "harness_error", message }));
  }

  async #applyApprovalMode(host: MuseHost): Promise<void> {
    let raw: Record<string, unknown>;
    try {
      raw = await host.command("session/setApprovalMode", {
        mode: approvalMode(this.#context.accessMode),
        sessionId: this.providerSessionReference,
      });
    } catch (error) {
      if (error instanceof MuseRequestTimeoutError) {
        const failure = toHarnessError(error, `${error.message}; host closed`);
        this.#hostFailure(failure);
        throw failure;
      }
      throw error;
    }
    const result = parseMuseSetApprovalMode(raw);
    if (result.effectiveMode.mode !== approvalMode(this.#context.accessMode)) {
      throw new Error("Muse Code did not apply the requested approval mode");
    }
  }

  #logMalformedNotification(method: string, params: unknown, error: unknown): void {
    this.#protocolLogger.logMeta("notification.malformed", {
      error: error instanceof Error ? error.message : String(error),
      method,
      params,
    });
  }

  #notification(method: string, params: unknown): void {
    try {
      if (method === "usage/changed") {
        // Usage is optional data: an unreadable observation keeps the last good one.
        this.#latestUsage = readMuseSubscriptionUsage(params) ?? this.#latestUsage;
        return;
      }
      if (method === "view/gap") {
        const parsed = MuseViewGapSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (parsed.data.sessionId !== this.providerSessionReference) return;
        this.#hostFailure(
          new OpensteerError({
            code: "harness_error",
            message: "Muse Code delivery gap requires session recovery",
          }),
        );
        return;
      }
      if (method === "session/viewHealthChanged") {
        const parsed = MuseSessionViewHealthChangedSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (parsed.data.sessionId !== this.providerSessionReference) return;
        if (
          parsed.data.health === "unavailable" ||
          parsed.data.noneReason === "projectionUnavailable"
        ) {
          this.#hostFailure(
            new OpensteerError({
              code: "harness_error",
              message: "Muse Code cannot stream this session because its live view is unavailable",
            }),
          );
        }
        return;
      }
      if (
        this.#closed ||
        (isRecord(params) &&
          typeof params.sessionId === "string" &&
          params.sessionId !== this.providerSessionReference)
      )
        return;
      const current = this.#active;
      if (current?.beforeStart) {
        // A single read may contain the ack, our entire turn and the start of a follow-up.
        current.beforeStart.push((started) => {
          if (method !== "turn/started" || started.terminal) this.#notification(method, params);
        });
        return;
      }
      if (
        method === "turn/started" &&
        isRecord(params) &&
        typeof params.turnId === "string" &&
        !this.#endedTurns.has(params.turnId) &&
        !current?.interruptRequested &&
        !this.#wake &&
        (!current || current.terminal) &&
        this.#context.onBackgroundWork
      ) {
        const wakeId = randomUUID();
        this.#wake = { wakeId, turnId: params.turnId, events: [] };
        this.#context.onBackgroundWork({
          type: "running",
          id: wakeId,
          kind: "scheduled",
          label: "Muse started a follow-up",
        });
        this.#context.onBackgroundWork({
          type: "ended",
          id: wakeId,
          outcome: "completed",
          wakeId,
          wake: "Muse started a follow-up turn.",
        });
        return;
      }
      if (this.#wake && isRecord(params)) {
        const item = isRecord(params.item) ? params.item : undefined;
        const turnId = params.turnId ?? item?.turnId;
        if (
          (turnId === this.#wake.turnId && !(current?.compact && item?.kind === "compaction")) ||
          (turnId === undefined &&
            (!current || current.terminal) &&
            (method === "session/contextUsage" || method === "session/todoListChanged"))
        ) {
          this.#wake.events.push([method, params]);
          return;
        }
      }
      if (method === "session/compactionStarted") this.#compacting = true;
      if (method === "session/compactionCompleted") {
        this.#compacting = false;
        this.#guidance.compacted();
      }
      if (method === "item/completed") {
        const parsed = MuseItemEventSchema.safeParse(params);
        if (
          parsed.success &&
          parsed.data.item.kind === "compaction" &&
          parsed.data.item.status === "completed"
        ) {
          this.#compacting = false;
          this.#guidance.compacted(parsed.data.item.itemId);
        }
      }
      if (method === "approval/resolved") {
        const parsed = MuseApprovalResolvedSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (
          parsed.data.sessionId !== undefined &&
          parsed.data.sessionId !== this.providerSessionReference
        ) {
          return;
        }
        const approvalId = parsed.data.approvalId;
        this.#handleApprovalResolved(approvalId);
        return;
      }
      if (method === "userInput/settled") {
        const parsed = MuseUserInputSettledSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (
          parsed.data.sessionId !== undefined &&
          parsed.data.sessionId !== this.providerSessionReference
        ) {
          return;
        }
        const userInputId = parsed.data.userInputId;
        this.#handleUserInputSettled(userInputId);
        return;
      }
      if (current && !current.terminal && (current.turnId || current.compact))
        this.#turnNotification(current, method, params);
    } catch (error) {
      this.#logMalformedNotification(method, params, error);
    }
  }

  #turnNotification(active: ActiveTurn, method: string, params: unknown): void {
    try {
      if (
        method === "turn/started" &&
        isRecord(params) &&
        typeof params.turnId === "string" &&
        !active.compact &&
        params.turnId !== active.turnId &&
        !this.#endedTurns.has(params.turnId)
      ) {
        active.joined.add(params.turnId);
        return;
      }
      if (
        method === "session/contextUsage" &&
        isRecord(params) &&
        typeof params.usedTokens === "number" &&
        Number.isSafeInteger(params.usedTokens) &&
        params.usedTokens >= 0
      ) {
        this.#publish(
          contextMeasurement(
            params.usedTokens,
            typeof params.windowTokens === "number" ? params.windowTokens : undefined,
          ),
        );
        return;
      }
      if (method === "session/todoListChanged" && isRecord(params) && Array.isArray(params.items)) {
        const steps = params.items.filter(isRecord).flatMap((item) =>
          typeof item.text === "string" && item.text.trim() && item.status !== "cancelled"
            ? [
                {
                  step: item.text.trim(),
                  status:
                    item.status === "completed"
                      ? "completed"
                      : item.status === "inProgress"
                        ? "inProgress"
                        : "pending",
                },
              ]
            : [],
        );
        for (const event of planEvents("muse", steps)) this.#publish(event);
        return;
      }
      if (method === "session/tokenUsage") {
        const parsed = MuseSessionTokenUsageSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (parsed.data.turnId === active.turnId) {
          active.usage = tokenUsage(parsed.data.usage);
        }
        return;
      }
      if (method === "item/delta") {
        const parsed = MuseItemDeltaSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (parsed.data.sessionId === this.providerSessionReference) {
          this.#delta(active, parsed.data);
        }
        return;
      }
      if (method === "item/started" || method === "item/updated" || method === "item/completed") {
        const parsed = MuseItemEventSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (active.compact && parsed.data.item.kind === "compaction") {
          if (method === "item/completed") {
            const item = parsed.data.item;
            if (item.status === "completed" && (!item.outcome || item.outcome === "compacted"))
              this.#terminal(active, "completed");
            else
              this.#failure(
                active,
                this.#refusal(
                  item.failureReason ?? item.outcome ?? "Muse could not compact the session.",
                ),
              );
          }
          return;
        }
        if (
          parsed.data.item.turnId === active.turnId ||
          (parsed.data.item.turnId && active.joined.has(parsed.data.item.turnId))
        ) {
          this.#item(active, parseMuseItem(parsed.data.item), method);
        }
        return;
      }
      if (method === "approval/requested") {
        const parsed = parseMuseApprovalRequestSafe(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (parsed.data.sessionId !== this.providerSessionReference) return;
        this.#routeApproval(active, parsed.data);
        return;
      }
      if (method === "approval/updated") {
        const parsed = MuseApprovalUpdatedSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (parsed.data.sessionId !== this.providerSessionReference) return;
        this.#handleApprovalUpdated(active, parsed.data as unknown as ApprovalUpdatedParams);
        return;
      }
      if (method === "userInput/requested") {
        const parsed = parseMuseUserInputRequestSafe(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        if (
          parsed.data.sessionId !== this.providerSessionReference ||
          (parsed.data.turnId !== active.turnId && !active.joined.has(parsed.data.turnId))
        ) {
          return;
        }
        this.#openInput(parsed.data);
        return;
      }
      if (method === "turn/completed") {
        const parsed = MuseTurnCompletedSchema.safeParse(params);
        if (!parsed.success) {
          this.#logMalformedNotification(method, params, parsed.error);
          return;
        }
        const completed = parsed.data;
        const joined = active.joined.delete(completed.turnId);
        if (completed.turnId !== active.turnId && !joined) return;
        this.#endedTurns.add(completed.turnId);
        if (joined && completed.terminal === "completed") {
          this.#settleBackground(active);
          return;
        }
        if (completed.usage) active.usage = tokenUsage(completed.usage);
        if (completed.terminal === "completed") {
          void this.#finishAfterChildren(active);
        } else if (active.interruptRequested || completed.terminal === "cancelled") {
          this.#terminal(active, "interrupted");
        } else {
          this.#failure(active, this.#refusal(completed.error ?? completed.reason));
        }
        return;
      }
    } catch (error) {
      this.#logMalformedNotification(method, params, error);
    }
  }

  /**
   * Routes one streamed append by the open item's kind and field path: the
   * contract streams `agentMessage.text` (an absent field means `text`),
   * `reasoning.summary[n]` as `summary.n`, and `toolCall`/`userShell` output
   * as `output`. Anything else is left to the item's `item/completed`.
   */
  #delta(
    active: ActiveTurn,
    params: {
      readonly delta: string;
      readonly field?: string | undefined;
      readonly itemId: string;
    },
  ): void {
    const item = active.openItems.get(params.itemId);
    if (!item || !params.delta) return;
    const field = params.field ?? "text";
    if (item.kind === "agentMessage" && field === "text") {
      this.#publish({ data: { text: params.delta }, type: "assistant.delta" });
      return;
    }
    if (item.kind === "reasoning") {
      const part = /^summary\.(\d+)$/.exec(field)?.[1];
      if (part === undefined) return;
      const index = Number(part);
      const previous = item.summaryPart;
      item.summaryPart = previous === undefined ? index : Math.max(previous, index);
      // Matches the `\n\n` join `reasoning.completed` uses for the parts.
      const text =
        previous !== undefined && index > previous ? `\n\n${params.delta}` : params.delta;
      this.#publish({ data: { blockId: params.itemId, text }, type: "reasoning.delta" });
      return;
    }
    if ((item.kind === "toolCall" || item.kind === "userShell") && field === "output") {
      this.#publish({
        data: { callId: item.callId, text: normalizeToolOutput(params.delta).text },
        type: "tool.delta",
      });
    }
  }

  #item(active: ActiveTurn, item: Item, method: string): void {
    const previousRevision = active.itemRevisions.get(item.itemId) ?? 0;
    if (item.revision <= previousRevision) return;
    active.itemRevisions.set(item.itemId, item.revision);
    const complete = method === "item/completed";
    if (complete) active.openItems.delete(item.itemId);
    else if (!active.openItems.has(item.itemId))
      active.openItems.set(item.itemId, { callId: item.callId ?? item.itemId, kind: item.kind });
    if (item.kind === "compaction") {
      this.#compacting = !complete;
      return;
    }
    if (item.kind === "agentMessage") {
      if (complete && item.text) {
        this.#publish({
          data: { content: [{ text: item.text, type: "text" }], messageId: createId("message") },
          type: "assistant.message",
        });
      }
      return;
    }
    if (item.kind === "reasoning") {
      // The summary is what streamed; raw `text` never streams, so it stands
      // in only when the item has no summary.
      const text = item.summary?.filter(Boolean).join("\n\n") || item.text;
      if (complete && text)
        this.#publish({ data: { blockId: item.itemId, text }, type: "reasoning.completed" });
      return;
    }
    if (item.kind === "subagent") {
      const key = item.subagentId ?? item.childSessionId ?? item.itemId;
      if (item.subagentId) active.childIds.add(item.subagentId);
      if (item.childSessionId) active.childSessionIds.add(item.childSessionId);
      if (active.settledNodes.has(key)) return;
      active.subagents.add(key);
      if (!active.nodes.nodeId(key)) {
        active.nodes.ensure(key, {
          nativeRef: key,
          awaited: true,
          stopSupported: !!item.subagentId,
          originCallId: item.callId ?? null,
          parentKey: item.workflowRunId ? `workflow:${item.workflowRunId}` : null,
          prompt: item.objective ?? null,
          sessionRef: item.childSessionId ?? null,
          title: item.summary?.[0] ?? item.objective ?? "Muse Code subagent",
        });
      }
      active.nodes.update(key, {
        stopSupported: !!item.subagentId,
        parentKey: item.workflowRunId ? `workflow:${item.workflowRunId}` : null,
        ...(item.objective ? { prompt: item.objective } : {}),
        ...(item.summary?.[0] || item.objective
          ? { title: item.summary?.[0] ?? item.objective }
          : {}),
      });
      const result = item.result?.text ?? item.result?.summary ?? item.finalSummary;
      if (result) active.nodes.noteResult(key, result);
      if (complete || item.controlStatus === "closed" || item.controlStatus === "resultReady") {
        if (item.result?.text) active.nodes.message(key, item.result.text);
        active.settledNodes.add(key);
        active.subagents.delete(key);
        active.nodes.complete(
          key,
          item.status === "cancelled"
            ? "interrupted"
            : item.failureReason || item.status === "failed"
              ? "failed"
              : "completed",
          result !== undefined ? { result } : {},
        );
        this.#settleBackground(active);
      } else {
        this.#flushDeferredApprovals(active);
      }
      return;
    }
    if (item.kind === "workflow") {
      const workflowRunId = item.workflowRunId ?? item.itemId;
      const workflowKey = `workflow:${workflowRunId}`;
      if (active.settledNodes.has(workflowKey)) return;
      active.nodes.ensure(workflowKey, {
        kind: "workflow",
        stopSupported: !!item.workflowRunId,
        nativeRef: workflowRunId,
        title: item.entryId ?? item.scriptId ?? item.fallbackText ?? "Muse Code workflow",
        originCallId: item.callId ?? null,
      });
      if (complete) active.workflows.delete(workflowRunId);
      else if (item.workflowRunId) active.workflows.add(workflowRunId);
      const phases = active.workflowPhases.get(workflowKey) ?? [];
      for (const child of item.children ?? []) {
        if (child.phase && !phases.includes(child.phase)) phases.push(child.phase);
      }
      active.workflowPhases.set(workflowKey, phases);
      active.nodes.update(workflowKey, { phases });
      for (const child of item.children ?? []) {
        active.childIds.add(child.childId);
        const key = `${workflowRunId}:${child.childId}:${child.attempt}`;
        if (active.settledNodes.has(key)) continue;
        const phaseIndex = child.phase ? phases.indexOf(child.phase) : undefined;
        active.nodes.ensure(key, {
          nativeRef: child.childId,
          parentKey: workflowKey,
          ...(phaseIndex === undefined ? {} : { phaseIndex }),
          title: child.label ?? "Muse Code workflow child",
        });
        active.nodes.update(key, {
          parentKey: workflowKey,
          ...(child.label ? { title: child.label } : {}),
          ...(phaseIndex === undefined ? {} : { phaseIndex }),
        });
        const terminal =
          child.terminal ??
          (["completed", "failed", "cancelled", "skipped"].includes(child.status)
            ? child.status
            : complete
              ? item.status
              : undefined);
        if (!terminal) continue;
        active.settledNodes.add(key);
        const outcome =
          child.failureKind || terminal === "failed"
            ? "failed"
            : terminal === "completed"
              ? "completed"
              : "interrupted";
        const finish = (result: string | null) => {
          if (active.terminal) return;
          active.nodes.complete(key, outcome, { result });
          this.#settleBackground(active);
        };
        if (child.resultRef && this.#host) {
          void this.#host
            .request("item/readOutput", {
              sessionId: this.providerSessionReference,
              itemId: item.itemId,
              outputRef: child.resultRef,
              lengthBytes: 64 * 1024,
            })
            .then(
              (output) => {
                const parsed = MuseItemReadOutputSchema.safeParse(output);
                finish(
                  parsed.success && parsed.data.encoding === "utf8"
                    ? parsed.data.content
                    : (child.failureReason ?? null),
                );
              },
              () => finish(child.failureReason ?? null),
            );
        } else finish(child.failureReason ?? null);
      }
      if (!complete) this.#flushDeferredApprovals(active);
      if (complete) {
        active.settledNodes.add(workflowKey);
        active.nodes.complete(
          workflowKey,
          item.status === "cancelled"
            ? "interrupted"
            : item.status === "failed"
              ? "failed"
              : "completed",
          { result: item.finalSummary ?? item.message ?? null },
        );
      }
      this.#settleBackground(active);
      return;
    }
    const callId = item.callId ?? item.itemId;
    if (method === "item/started") {
      this.#publish({
        data: {
          arguments: item.args ?? item.commandText ?? "",
          callId,
          tool: museToolIdentity(item.tool ?? item.kind, this.#context.agentTools.tools),
        },
        type: "tool.started",
      });
    }
    if (complete) {
      this.#publish({
        data: {
          callId,
          isError:
            Boolean(item.failureReason) || (item.exitCode !== undefined && item.exitCode !== 0),
          output: {
            ...normalizeToolOutput(
              item.visibleOutput ??
                item.result?.text ??
                item.result?.summary ??
                item.failureReason ??
                "",
            ),
            ...(Number.isSafeInteger(item.exitCode) ? { exitCode: item.exitCode } : {}),
          },
        },
        type: "tool.completed",
      });
    }
  }

  #acceptsApproval(active: ActiveTurn, request: ApprovalRequestParams): boolean {
    if (request.turnId === active.turnId || active.joined.has(request.turnId)) return true;
    const origin = request.subagentOrigin;
    if (!origin) return false;
    return (
      active.childIds.has(origin.subagentId) ||
      active.childSessionIds.has(origin.childSessionId) ||
      active.workflows.size > 0
    );
  }

  #deferChildApproval(active: ActiveTurn, request: ApprovalRequestParams): void {
    const existing = active.deferredChildApprovals.findIndex(
      (candidate) => candidate.approvalId === request.approvalId,
    );
    if (existing !== -1) active.deferredChildApprovals[existing] = request;
    else active.deferredChildApprovals.push(request);
  }

  #routeApproval(active: ActiveTurn, request: ApprovalRequestParams): boolean {
    if (this.#acceptsApproval(active, request)) {
      this.#dispatchApproval(request);
      return true;
    }
    if (request.subagentOrigin) {
      this.#deferChildApproval(active, request);
      return true;
    }
    return false;
  }

  #flushDeferredApprovals(active: ActiveTurn): void {
    if (active.deferredChildApprovals.length === 0) return;
    const remaining: ApprovalRequestParams[] = [];
    const ready: ApprovalRequestParams[] = [];
    for (const request of active.deferredChildApprovals) {
      if (this.#acceptsApproval(active, request)) ready.push(request);
      else remaining.push(request);
    }
    if (ready.length === 0) return;
    active.deferredChildApprovals.splice(0, active.deferredChildApprovals.length, ...remaining);
    for (const request of ready) {
      if (active.terminal) break;
      this.#dispatchApproval(request);
    }
  }

  #shouldAutoApprove(request: ApprovalRequestParams): boolean {
    const tools = this.#context.agentTools.tools;
    const tool = museToolIdentity(request.toolName, tools);
    const homeTool = tool.namespace === "opensteer" && tools.includes(tool.name);
    return (
      homeTool || (this.#context.accessMode === "full-access" && Boolean(request.subagentOrigin))
    );
  }

  #dispatchApproval(request: ApprovalRequestParams): void {
    const active = this.#active;
    if (!active || active.terminal) return;
    if (active.settledRequests.has(nativeApprovalKey(request.approvalId))) return;
    if (this.#shouldAutoApprove(request)) {
      const previous = this.#autoApprovals.get(request.approvalId);
      if (
        previous &&
        previous.currentRequirementId.sourceIndex === request.currentRequirementId.sourceIndex
      ) {
        return;
      }
      this.#autoApprovals.set(request.approvalId, request);
      // The server request receives its presentation receipt first. Its
      // decision is a separate MSP command; awaiting it here can make that
      // command wait behind the unanswered server request.
      void this.#approveTool(request).catch((error: unknown) =>
        this.#hostFailure(toHarnessError(error, "Muse Code approval failed")),
      );
      return;
    }
    this.#openApproval(request);
  }

  #handleApprovalUpdated(active: ActiveTurn, updated: ApprovalUpdatedParams): void {
    const nativeKey = nativeApprovalKey(updated.approvalId);
    if (active.settledRequests.has(nativeKey)) return;

    const deferredIndex = active.deferredChildApprovals.findIndex(
      (candidate) => candidate.approvalId === updated.approvalId,
    );
    if (deferredIndex !== -1) {
      const existingDeferred = active.deferredChildApprovals[deferredIndex]!;
      active.deferredChildApprovals[deferredIndex] = mergeApprovalUpdate(existingDeferred, updated);
      return;
    }

    const existingAuto = this.#autoApprovals.get(updated.approvalId);
    if (existingAuto) {
      const refreshed = mergeApprovalUpdate(existingAuto, updated);
      this.#autoApprovals.set(updated.approvalId, refreshed);
      if (
        refreshed.currentRequirementId.sourceIndex !== existingAuto.currentRequirementId.sourceIndex
      ) {
        void this.#approveTool(refreshed).catch((error: unknown) =>
          this.#hostFailure(toHarnessError(error, "Muse Code approval failed")),
        );
      }
      return;
    }

    const existingId = this.#pendingByNativeId.get(nativeKey);
    if (!existingId) return;
    const existing = this.#pending.get(existingId);
    if (!existing || existing.kind !== "approval") return;
    this.#openApproval(mergeApprovalUpdate(existing.request, updated));
  }

  #handleApprovalResolved(approvalId: string): void {
    const nativeKey = nativeApprovalKey(approvalId);
    const active = this.#active;
    active?.settledRequests.add(nativeKey);
    this.#autoApprovals.delete(approvalId);
    if (active && active.deferredChildApprovals.length > 0) {
      for (let i = active.deferredChildApprovals.length - 1; i >= 0; i -= 1) {
        if (active.deferredChildApprovals[i]?.approvalId === approvalId) {
          active.deferredChildApprovals.splice(i, 1);
        }
      }
    }
    const existingId = this.#pendingByNativeId.get(nativeKey);
    if (!existingId) return;
    const existing = this.#deletePending(existingId);
    if (
      !this.#answering.has(nativeKey) &&
      !(existing?.kind === "approval" && existing.stageDecided)
    ) {
      this.#publish({
        data: { reason: "source-closed", requestId: existingId },
        type: "request.cancelled",
      });
    }
  }

  #handleUserInputSettled(userInputId: string): void {
    const nativeKey = nativeInputKey(userInputId);
    this.#active?.settledRequests.add(nativeKey);
    const existingId = this.#pendingByNativeId.get(nativeKey);
    if (!existingId) return;
    this.#deletePending(existingId);
    if (!this.#answering.has(nativeKey)) {
      this.#publish({
        data: { reason: "source-closed", requestId: existingId },
        type: "request.cancelled",
      });
    }
  }

  #setPending(id: RequestId, entry: MusePending): void {
    const nativeKey =
      entry.kind === "approval"
        ? nativeApprovalKey(entry.nativeId)
        : nativeInputKey(entry.nativeId);
    const previousId = this.#pendingByNativeId.get(nativeKey);
    if (previousId && previousId !== id) {
      this.#pending.delete(previousId);
    }
    this.#pending.set(id, entry);
    this.#pendingByNativeId.set(nativeKey, id);
  }

  #deletePending(id: RequestId): MusePending | undefined {
    const existing = this.#pending.get(id);
    if (!existing) return undefined;
    this.#pending.delete(id);
    const nativeKey =
      existing.kind === "approval"
        ? nativeApprovalKey(existing.nativeId)
        : nativeInputKey(existing.nativeId);
    if (this.#pendingByNativeId.get(nativeKey) === id) {
      this.#pendingByNativeId.delete(nativeKey);
    }
    return existing;
  }

  async #serverRequest(method: string, params: unknown): Promise<Record<string, unknown>> {
    if (method === "approval/request") {
      const request = parseMuseApprovalRequest(params);
      const active = this.#active;
      if (!active || active.terminal) throw new Error("Muse Code requested approval outside a Run");
      if (active.beforeStart) {
        active.beforeStart.push((started) => {
          if (!started.terminal) this.#routeApproval(started, request);
        });
        return {};
      }
      if (!active.turnId || !this.#routeApproval(active, request)) {
        throw new Error("Muse Code requested approval for another turn");
      }
      return {};
    }
    if (method === "userInput/request") {
      const request = parseMuseUserInputRequest(params);
      const active = this.#active;
      if (!active || active.terminal) throw new Error("Muse Code requested input outside a Run");
      if (active.beforeStart) {
        active.beforeStart.push((started) => {
          if (!started.terminal && request.turnId === started.turnId) this.#openInput(request);
        });
        return {};
      }
      if (request.turnId !== active.turnId && !active.joined.has(request.turnId)) {
        throw new Error("Muse Code requested input for another turn");
      }
      this.#openInput(request);
      return {};
    }
    throw new OpensteerError({
      code: "harness_error",
      message: `Muse Code requested unsupported method ${method}`,
    });
  }

  async #approveTool(request: ApprovalRequestParams): Promise<void> {
    const choice = request.availableChoices.find(
      (candidate) => candidate.decision === "approved" && candidate.scope === "once",
    );
    if (!choice) {
      this.#autoApprovals.delete(request.approvalId);
      this.#openApproval(request);
      return;
    }
    this.#noteApprovalScope(choice);
    let decided: ApprovalDecideResult;
    try {
      decided = parseMuseApprovalDecide(
        await this.#callHostCommand("approval/decide", {
          approvalId: request.approvalId,
          choiceId: choice.choiceId,
          requirementId: request.currentRequirementId,
          sessionId: this.providerSessionReference,
        }),
      );
    } catch (error) {
      const since = this.#autoApprovals.get(request.approvalId);
      if (!isMuseMspError(error) || !since || asksTheSame(since, request)) throw error;
      // It changed while the decision was on its way. A new stage has had its own already.
      if (since.currentRequirementId.sourceIndex === request.currentRequirementId.sourceIndex)
        await this.#approveTool(since);
      return;
    }
    if (decided.terminal) {
      this.#active?.settledRequests.add(nativeApprovalKey(request.approvalId));
      this.#autoApprovals.delete(request.approvalId);
    }
  }

  /**
   * Muse keeps an approval scoped beyond one call for the session, so that
   * session serves no later Run. Marked before the decision is sent: Muse can
   * apply it and finish the turn before it answers the command.
   */
  #noteApprovalScope(choice: { readonly decision: string; readonly scope?: string }): void {
    if (choice.decision === "approved" && choice.scope !== "once") this.#approvalOutlivesRun = true;
  }

  /** `anew`: also when it asks for the same as before, whose Request is used up. */
  #openApproval(request: ApprovalRequestParams, anew = false): void {
    const active = this.#active;
    if (!active || active.terminal) return;
    const nativeKey = nativeApprovalKey(request.approvalId);
    if (active.settledRequests.has(nativeKey)) return;

    const existingId = this.#pendingByNativeId.get(nativeKey);
    const existing = existingId ? this.#pending.get(existingId) : undefined;
    if (existing?.kind === "approval" && existingId) {
      const { sourceIndex } = existing.request.currentRequirementId;
      const wasAnswered = existing.stageDecided || this.#answering.get(nativeKey) === sourceIndex;
      if (sourceIndex === request.currentRequirementId.sourceIndex) {
        if (wasAnswered) {
          if (existing.since || !asksTheSame(existing.request, request)) existing.since = request;
          return;
        }
        // The person answers what they were asked: anything else at this stage is asked anew.
        if (!anew && asksTheSame(existing.request, request)) {
          existing.request = request;
          return;
        }
      }
      this.#deletePending(existingId);
      if (!wasAnswered) {
        this.#publish({
          data: { reason: "source-closed", requestId: existingId },
          type: "request.cancelled",
        });
      }
    }

    const id = createId("request");
    this.#setPending(id, {
      kind: "approval",
      nativeId: request.approvalId,
      request,
      stageDecided: false,
    });
    const nodeId = request.subagentOrigin
      ? active.nodes.ensure(request.subagentOrigin.subagentId, {
          nativeRef: request.subagentOrigin.subagentId,
          sessionRef: request.subagentOrigin.childSessionId,
          title: "Muse Code subagent",
        })
      : undefined;
    this.#publish({
      data: {
        request: this.#pendingRequest(
          active,
          id,
          request.toolCallId,
          "harness.approval",
          approvalPresentation(request),
          nodeId,
        ),
      },
      type: "request.opened",
    });
  }

  #openInput(request: UserInputRequestParams): void {
    const active = this.#active;
    if (!active || active.terminal) return;
    const nativeKey = nativeInputKey(request.userInputId);
    if (active.settledRequests.has(nativeKey) || this.#pendingByNativeId.has(nativeKey)) return;
    const id = createId("request");
    this.#setPending(id, { kind: "input", nativeId: request.userInputId, request });
    this.#publish({
      data: {
        request: this.#pendingRequest(active, id, request.toolCallId, "harness.input", {
          fields: request.questions.map((question) => ({
            // Muse takes free text in place of any selection.
            custom: true,
            ...(question.options.length > 0
              ? {
                  choices: question.options.map((option) => ({
                    ...(option.description ? { description: option.description } : {}),
                    label: option.label,
                    value: option.label,
                  })),
                }
              : {}),
            id: question.id,
            multiSelect: question.selection.mode === "multiple",
            prompt: question.question,
            secret: false,
          })),
          kind: "form",
          title: "More information needed",
        }),
      },
      type: "request.opened",
    });
  }

  #pendingRequest(
    active: ActiveTurn,
    id: RequestId,
    callId: string,
    kind: "harness.approval" | "harness.input",
    presentation: PendingRequest["presentation"],
    nodeId?: PendingRequest["originatingNodeId"],
  ): PendingRequest {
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

  #turnNotices(run: HarnessRunInput): readonly string[] {
    const guidance = [this.#context.platformGuide, this.#context.instructions, this.#skillCatalog]
      .filter(Boolean)
      .join("\n\n");
    const ticket = this.#guidance.prepare(guidance);
    if (this.#active) this.#active.guidance = ticket;
    return [
      ...(ticket.send === undefined ? [] : [ticket.send]),
      this.#context.machineAccessNotice,
      durableHistoryWindowNotice(this.#context),
      initialContinuationContextPrompt(this.#context),
      harnessTurnPreamble(run, (input) => resolvedInputParts(input, run.attachments).body),
    ].filter((value): value is string => Boolean(value?.trim()));
  }

  async #finishAfterChildren(active: ActiveTurn): Promise<void> {
    active.rootCompleted = true;
    if (active.joined.size || active.nodes.liveKeys().length > 0 || active.workflows.size > 0) {
      this.#publish({ data: { phase: "background", holdsCompletion: true }, type: "run.phase" });
      return;
    }
    this.#terminal(active, "completed");
  }

  #settleBackground(active: ActiveTurn): void {
    if (
      active.rootCompleted &&
      active.joined.size === 0 &&
      !active.terminal &&
      active.nodes.liveKeys().length === 0 &&
      active.workflows.size === 0
    ) {
      this.#terminal(active, active.interruptRequested ? "interrupted" : "completed");
    }
  }

  #terminal(active: ActiveTurn, status: "completed" | "interrupted"): void {
    if (active.terminal) return;
    if (status === "completed" && active.guidance) this.#guidance.acknowledge(active.guidance);
    if (active.usage) this.#publish({ data: active.usage, type: "run.usage" });
    active.nodes.endAll(status === "completed" ? "completed" : "interrupted");
    if (active.turnId) this.#endedTurns.add(active.turnId);
    active.terminal = true;
    this.#publish(runEndedEvent(status, { nativeTurnId: active.turnId }));
    active.completion.resolve();
  }

  /** Classifies a failed turn; a usage limit's reset is kept for the account's next inspection. */
  #refusal(error: unknown): { code: string; message: string; retryable: boolean } {
    const { resetsAt, ...failure } = classifyMuseFailure(
      error,
      nativeModel(this.#context),
      this.#latestUsage,
      this.#diagnosticSecrets,
    );
    if (resetsAt)
      rememberRefusal(this.#context.providerState.continuationKey, resetsAt, Date.now());
    return failure;
  }

  #failure(
    active: ActiveTurn,
    failure: { code: string; message: string; retryable: boolean },
  ): void {
    if (active.terminal) return;
    if (active.usage) this.#publish({ data: active.usage, type: "run.usage" });
    active.nodes.endAll("failed");
    if (active.turnId) this.#endedTurns.add(active.turnId);
    active.terminal = true;
    this.#publish(runFailedEvent(failure));
    active.completion.resolve();
  }

  #hostFailure(error: OpensteerError): void {
    const safeMessage = redactNetworkCredentials(error.message, this.#diagnosticSecrets);
    const latched = new OpensteerError({
      code: error.code,
      message: safeMessage,
      retryable: false,
    });
    this.#sessionUnusable = true;
    this.#publisher.latchUnusable(latched);
    const host = this.#host;
    this.#host = undefined;
    if (host) {
      this.#closingHost = host.close({ force: true }).catch(() => undefined);
    }
    this.#cancelPending("process-lost");
    const active = this.#active;
    if (active?.interruptRequested && !active.terminal) {
      this.#terminal(active, "interrupted");
    } else if (active && !active.terminal)
      this.#failure(active, {
        code: "muse_harness_error",
        message: safeMessage,
        retryable: false,
      });
  }

  #cancelPending(reason: "run-ended" | "source-closed" | "process-lost"): void {
    for (const [requestId, pending] of this.#pending) {
      if (pending.kind === "approval" && pending.stageDecided) continue;
      this.#publish({ data: { reason, requestId }, type: "request.cancelled" });
    }
    this.#pending.clear();
    this.#pendingByNativeId.clear();
    this.#autoApprovals.clear();
  }

  #publish(event: HarnessEvent): void {
    if (this.#publisher.streamClosed) return;
    this.#publisher.publish(event);
  }

  #requireHost(): MuseHost {
    if (!this.#host)
      throw new OpensteerError({ code: "harness_error", message: "Muse Code host is not running" });
    return this.#host;
  }

  #assertUsable(): void {
    if (this.#closed)
      throw new OpensteerError({ code: "harness_error", message: "Muse Code session is closed" });
    if (this.#publisher.unusable) throw this.#publisher.unusable;
    if (this.#sessionUnusable)
      throw new OpensteerError({
        code: "harness_error",
        message: "Muse Code session is no longer usable",
      });
  }

  async #stop(notify: boolean, force = false): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context.signal.removeEventListener("abort", this.#abortListener);
    await this.interrupt().catch(() => undefined);
    this.#cancelPending("source-closed");
    const active = this.#active;
    if (active && !active.terminal) this.#terminal(active, "interrupted");
    const host = this.#host;
    this.#host = undefined;
    await Promise.allSettled([host?.close({ force }), this.#closingHost]);
    this.#closingHost = undefined;
    this.#processLifetime.abort();
    this.#publisher.closeStream();
    await this.#protocolLogger.close();
    if (notify) this.#onClose(this);
  }
}

function museAuthenticationRequired(
  state: HarnessInspectionContext["providerState"],
  detail = "Sign in to Muse Code or add a Meta API key",
): HarnessInspectionResult {
  return {
    connections: [
      {
        authKind: "subscription",
        connectionSlot: "primary",
        label: "Muse Code",
        logoutSupported: true,
        status: "authentication-required",
      },
    ],
    detail,
    setupMethods: museSetupMethods(state),
    status: "authentication-required",
  };
}

function museSetupMethods(state: HarnessInspectionContext["providerState"]) {
  return state.kind === "isolated" ? setupMethods : [setupMethods[0]];
}

async function museEnvironment(
  supplied: Readonly<Record<string, string>>,
  state: HarnessInspectionContext["providerState"],
  overrides: Readonly<Record<string, string>> = {},
): Promise<Record<string, string>> {
  const environment = { ...supplied };
  for (const key of Object.keys(environment))
    if (key.toUpperCase() === "META_API_KEY") delete environment[key];
  environment.MUSE_NO_AUTO_UPDATE = "1";
  if (state.kind === "isolated") {
    const home = state.providerHomeDirectory;
    if (!home) throw new Error("Muse Code isolated profile has no provider home");
    const paths = {
      config: join(home, "config"),
      data: join(home, "data"),
      projects: join(home, "projects"),
    };
    await Promise.all(
      Object.values(paths).map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
    );
    environment.XDG_CONFIG_HOME = paths.config;
    environment.XDG_DATA_HOME = paths.data;
    environment.MUSE_PROJECTS_HOME = paths.projects;
  }
  Object.assign(environment, overrides);
  const key = await museApiKey(state);
  if (key) environment.META_API_KEY = key;
  return environment;
}

function museApiKeyFile(state: HarnessInspectionContext["providerState"]) {
  return providerSecretFile(state, museApiKeyFileName, {
    description: "Meta API key",
    maximumBytes: 32 * 1_024,
  });
}

async function museApiKey(
  state: HarnessInspectionContext["providerState"],
): Promise<string | undefined> {
  return state.kind === "isolated" ? museApiKeyFile(state).read() : undefined;
}

function assertNativeSession(context: HarnessSessionContext): void {
  context.signal.throwIfAborted();
}

function assertSelection(slot: string | undefined): void {
  if (slot && slot !== "primary")
    throw new OpensteerError({ code: "bad_request", message: "Unknown Muse Code connection" });
}

function approvalMode(mode: ThreadAccessMode): "allowAll" | "promptUnmatched" {
  return mode === "full-access" ? "allowAll" : "promptUnmatched";
}

function permissionProfile(mode: ThreadAccessMode): ":ask-me" | ":unrestricted" {
  return mode === "full-access" ? ":unrestricted" : ":ask-me";
}

function nativeModel(context: HarnessSessionContext): string {
  return context.modelSelection.nativeModelId ?? context.modelSelection.modelId;
}

async function turnEffort(
  host: MuseHost,
  sessionId: string,
  selection: HarnessSessionContext["modelSelection"],
) {
  const reasoningEffort = museSelectedEffort(selection.options);
  if (!reasoningEffort) return {};
  const list = await host
    .request("model/list", { sessionId }, { timeoutMs: 3000 })
    .catch(() => undefined);
  const modelId = selection.nativeModelId ?? selection.modelId;
  const model = Array.isArray(list?.models)
    ? list.models.find((row) => isRecord(row) && row.modelId === modelId)
    : undefined;
  if (isRecord(model) && Array.isArray(model.variants) && !model.variants.includes(reasoningEffort))
    return {};
  return { reasoningEffort };
}

function museSessionConfig(context: HarnessSessionContext): SessionConfig {
  return {
    mcpServers: {
      opensteer: {
        headers: { Authorization: `Bearer ${context.agentTools.token}` },
        mode: "required",
        transport: "streamableHttp",
        url: context.agentTools.url,
      },
    },
  };
}

/**
 * Partitions Opensteer form answers into MSP `UserInputAnswer` entries matching T3 Code's
 * semantics: offered option labels go to `selectedLabel`/`selectedLabels`, custom text goes to
 * `note` when combined with selected options or `freeText` when standalone, empty answers are
 * rejected, and selection bounds + the 500-character custom text limit are enforced.
 */
export function formatMuseUserInputAnswers(
  questions: readonly UserInputQuestion[],
  answers: Readonly<Record<string, readonly string[]>>,
): UserInputAnswer[] {
  return questions.map((question) => {
    const raw = answers[question.id] ?? [];
    const unique = [...new Set(raw)];
    const optionLabels = new Set(question.options.map((option) => option.label));
    const selected = unique.filter((value) => optionLabels.has(value));
    const custom = unique
      .filter((value) => !optionLabels.has(value) && value.trim().length > 0)
      .join("\n");
    if (custom.length > museFreeTextMaxLength) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Muse takes a typed answer of at most ${museFreeTextMaxLength} characters.`,
      });
    }
    if (!custom && selected.length === 0) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Muse requires a nonempty answer for every question.",
      });
    }
    if (
      (question.selection.mode === "single" && selected.length > 1) ||
      (selected.length > 0 &&
        (selected.length < (question.selection.minSelections ?? 0) ||
          selected.length > (question.selection.maxSelections ?? Number.POSITIVE_INFINITY)))
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Muse question selection count is invalid.",
      });
    }
    return {
      questionId: question.id,
      ...(selected.length > 0
        ? question.selection.mode === "single"
          ? { selectedLabel: selected[0]! }
          : { selectedLabels: selected }
        : {}),
      ...(custom ? (selected.length > 0 ? { note: custom } : { freeText: custom }) : {}),
    };
  });
}

function nativeApprovalKey(approvalId: string): string {
  return `approval:${approvalId}`;
}

function nativeInputKey(userInputId: string): string {
  return `input:${userInputId}`;
}

function mergeApprovalUpdate(
  existing: ApprovalRequestParams,
  updated: ApprovalUpdatedParams,
): ApprovalRequestParams {
  return {
    ...existing,
    availableChoices: updated.availableChoices,
    currentRequirementId: updated.currentRequirementId,
    subject: updated.subject,
    ...(updated.subagentOrigin ? { subagentOrigin: updated.subagentOrigin } : {}),
  };
}

function parseMuseApprovalRequestSafe(
  params: unknown,
):
  | { readonly success: true; readonly data: ApprovalRequestParams }
  | { readonly success: false; readonly error: unknown } {
  try {
    return { success: true, data: parseMuseApprovalRequest(params) };
  } catch (error) {
    return { success: false, error };
  }
}

function parseMuseUserInputRequestSafe(
  params: unknown,
):
  | { readonly success: true; readonly data: UserInputRequestParams }
  | { readonly success: false; readonly error: unknown } {
  try {
    return { success: true, data: parseMuseUserInputRequest(params) };
  } catch (error) {
    return { success: false, error };
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function museTurnInput(
  inputs: readonly HarnessRunInput["inputs"][number][],
  attachments: ReadonlyMap<string, ResolvedAttachment> | undefined,
  prefix: readonly string[] = [],
): Promise<TurnInputPart[]> {
  const parts: TurnInputPart[] = prefix.map((text) => ({ text, type: "text" }));
  for (const input of inputs) {
    for (const part of resolvedInputSequence(input, attachments)) {
      if (part.type === "text") parts.push({ text: part.text, type: "text" });
      else {
        parts.push({
          base64Data: (await readVerifiedAttachmentBytes(part.attachment)).toString("base64"),
          mediaType: part.attachment.attachment.mediaType,
          type: "image",
        });
      }
    }
  }
  if (slashInput(inputs[0])) parts.push(...parts.splice(0, prefix.length));
  if (parts.length === 0)
    throw new OpensteerError({ code: "bad_request", message: "Muse Code turn input is empty" });
  return parts;
}

function tokenUsage(usage: {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  cachedTokens: number;
}): RunUsage {
  const cachedInputTokens = Math.max(usage.cacheReadTokens ?? usage.cachedTokens, 0);
  return {
    cachedInputTokens,
    cacheWriteTokens: Math.max(usage.cacheWriteTokens ?? 0, 0),
    inputTokens: Math.max(usage.inputTokens - cachedInputTokens - (usage.cacheWriteTokens ?? 0), 0),
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
  };
}

/** What a Muse login reports about itself. A missing field is unknown, never a refusal. */
interface MuseAccount {
  readonly signedIn: boolean;
  /** The subscription tier's display name; Muse prints this, never the tier id. */
  readonly plan?: string;
  readonly usage?: SubscriptionUsage;
}

const museAccountTimeoutMs = 10_000;

/**
 * The sign-in fact and optional usage from one experimental `usage/refresh`. Only Muse's
 * `usageRefreshUnavailable` (no Meta login on this host) is a definite "signed out"; a refresh that
 * is rate limited, fails to mint or times out is unknown. A Muse Code without the method uses `cli`.
 */
export async function readMuseAccount(
  host: Pick<MuseHost, "initializeResult" | "request">,
  readCli: () => Promise<MuseAccount | undefined>,
  signal?: AbortSignal,
): Promise<MuseAccount | undefined> {
  // An account the older CLI could not read is unknown, which never blocks the models listed
  // beside it; a cancellation still stands.
  const cli = () =>
    readCli().catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return undefined;
    });
  if (!host.initializeResult.experimentalApi) return cli();
  let raw: unknown;
  try {
    raw = await withTimeout(
      host.request("usage/refresh", {}, { timeoutMs: museAccountTimeoutMs }),
      museAccountTimeoutMs,
      {
        timeoutError: () => new Error("Muse Code did not report its account in time"),
      },
    );
  } catch (error) {
    if (!isMuseMspError(error)) return undefined;
    const kind: string = error.kind;
    if (kind === "usageRefreshUnavailable") return { signedIn: false };
    return kind === "methodNotFound" || kind === "experimentalRequired" ? cli() : undefined;
  }
  const parsed = MuseUsageRefreshResultSchema.safeParse(raw);
  if (!parsed.success) return { signedIn: true };
  const usage = readMuseSubscriptionUsage(parsed.data.usage);
  const plan = parsed.data.tierDisplayName?.trim();
  return { signedIn: true, ...(plan ? { plan } : {}), ...(usage ? { usage } : {}) };
}

function observedUsage(usage: SubscriptionUsage): HarnessObservedUsage {
  const windows = [
    {
      label: `${Math.round(usage.window.windowDurationMins / 60)}h`,
      resetsAt: validDate(usage.window.resetsAtMs),
      usedPercent: clampPercent(usage.window.usedPercent),
    },
    {
      label: "weekly",
      resetsAt: validDate(usage.weekly.resetsAtMs),
      usedPercent: clampPercent(usage.weekly.usedPercent),
    },
  ];
  return {
    limitReached: windows.some((window) => window.usedPercent >= 100),
    observedAt: validDate(usage.observedAtMs) ?? new Date().toISOString(),
    windows,
  };
}

function validDate(ms: number): string | null {
  const date = new Date(ms);
  return Number.isFinite(ms) && !Number.isNaN(date.valueOf()) && ms > 0 ? date.toISOString() : null;
}

function clampPercent(value: number): number {
  return Math.min(Math.max(value, 0), 100);
}

function safeLabel(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ")
    .trim()
    .slice(0, 120);
}

function classifyMuseFailure(
  error: unknown,
  model: string,
  usage: SubscriptionUsage | undefined,
  secrets: readonly string[],
): { code: string; message: string; retryable: boolean; resetsAt?: string } {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : (recordString(error, "message") ?? "Muse Code turn failed");
  // Muse types its quota and sign-in refusals: the type is the class, whatever the words say.
  // Only an untyped failure is read by its words.
  const quota = recordValue(error, "quota");
  const typedQuota = typeof quota === "object" && quota !== null;
  const typedSignIn = !typedQuota && recordString(error, "kind") === "authRequired";
  const typed = typedQuota || typedSignIn;
  if (!typed && /does not exist|lack access|not entitled/iu.test(message)) {
    return {
      code: "muse_model_unavailable",
      message: `Muse Code model ${model} does not exist or this account lacks access`,
      retryable: false,
    };
  }
  if (typedQuota || (!typed && /quota|usage.?limit|rate.?limit/iu.test(message))) {
    const reset = museUsageLimitResetAt(usage, Date.now(), {
      message,
      quotaResetsAtMs: recordNumber(quota, "resetsAtMs"),
    });
    return {
      code: harnessUsageLimitFailureCode,
      message: reset
        ? `Muse Code usage limit reached; latest reset is ${reset}`
        : "Muse Code usage limit reached",
      retryable: false,
      ...(reset ? { resetsAt: reset } : {}),
    };
  }
  if (typedSignIn || museNeedsAccountAction(message)) {
    // Muse's own instruction ("subscribe at …, then log in again") is the remedy; keep it whole.
    return {
      code: "authentication_required",
      message: sanitizeFailure(redactNetworkCredentials(message, secrets)),
      retryable: false,
    };
  }
  return {
    code: "muse_harness_error",
    message: sanitizeFailure(redactNetworkCredentials(message, secrets)),
    retryable: isMuseMspError(error) && error.code === -32000,
  };
}

/**
 * The reset a usage-limit refusal named, per account, until it passes. Muse's usage reading can
 * miss the limit a turn hit (an account with no plan allowance, a rate limit), so the account's
 * next inspection — the Home asks for one after every usage limit — reports it as an exhausted
 * window: the provider's own fact, which the Home dates the paused task by. A sign-in, sign-out or
 * new key forgets it: the account behind the profile may not be the one refused.
 */
const refusals = new Map<string, { until: number; refusedAt: number; reported: boolean }>();

function rememberRefusal(account: string, resetsAt: string, now: number): void {
  for (const [key, refusal] of refusals)
    if (refusal.until <= now && refusal.reported) refusals.delete(key);
  const until = Date.parse(resetsAt);
  if (!(until > now)) return;
  refusals.set(account, {
    refusedAt: now,
    reported: false,
    until: Math.max(until, refusals.get(account)?.until ?? 0),
  });
}

function forgetRefusal(account: string): void {
  refusals.delete(account);
}

function quotaWindow(until: number) {
  return { label: "quota", resetsAt: new Date(until).toISOString(), usedPercent: 100 };
}

/**
 * Whether a reading still shows a limit at its own time: a window spent and not yet reset. Muse's
 * `limitReached` comes from its windows alone, and a provider that has not rolled a window over
 * still reports it spent after its reset.
 */
function showsLimit(usage: HarnessObservedUsage | undefined): boolean {
  if (!usage) return false;
  const observedAt = Date.parse(usage.observedAt);
  return usage.windows.some(
    (window) => window.usedPercent >= 100 && !usageWindowHasReset(window.resetsAt, observedAt),
  );
}

function withRefusedUsage(
  observed: HarnessObservedUsage | undefined,
  account: string,
  now: number,
): HarnessObservedUsage | undefined {
  const refusal = refusals.get(account);
  if (!refusal) return observed;
  if (refusal.until <= now) {
    refusals.delete(account);
    // A reset that passed before any inspection reported it still dates the pause: it is told
    // once, as the refusal saw it, unless a fresh reading finds the account limited still.
    return refusal.reported || showsLimit(observed)
      ? observed
      : {
          limitReached: true,
          observedAt: new Date(refusal.refusedAt).toISOString(),
          windows: [quotaWindow(refusal.until)],
        };
  }
  refusal.reported = true;
  // The reading already shows a window spent until then or later.
  if (
    observed?.windows.some(
      (window) =>
        window.usedPercent >= 100 &&
        window.resetsAt !== null &&
        Date.parse(window.resetsAt) >= refusal.until,
    )
  )
    return observed;
  return {
    limitReached: true,
    observedAt: observed?.observedAt ?? new Date(now).toISOString(),
    windows: [...(observed?.windows ?? []), quotaWindow(refusal.until)],
  };
}

/** Muse refuses a login without a subscription or payment method and names the fix itself. */
function museNeedsAccountAction(message: string): boolean {
  return /requires a payment method|subscriptions aren.t currently available|then log in again/iu.test(
    message,
  );
}

const museNamedReset =
  /\bresets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/iu;

/**
 * When a usage-limited Muse account can run again: the latest future reset among the exhausted
 * windows, the refusal's quota and a reset the refusal names. A healthy window's reset is not one.
 */
export function museUsageLimitResetAt(
  usage: SubscriptionUsage | undefined,
  nowMs: number,
  refusal: { readonly message?: string; readonly quotaResetsAtMs?: number | undefined } = {},
): string | undefined {
  const named = refusal.message?.match(museNamedReset)?.[1];
  const resets = [
    ...[usage?.window, usage?.weekly].map((window) =>
      window && window.usedPercent >= 100 ? window.resetsAtMs : undefined,
    ),
    refusal.quotaResetsAtMs,
    named === undefined ? undefined : Date.parse(named),
  ].filter((ms): ms is number => ms !== undefined && ms > nowMs && validDate(ms) !== null);
  return resets.length > 0 ? (validDate(Math.max(...resets)) ?? undefined) : undefined;
}

function sanitizeFailure(message: string): string {
  return message.replace(/[\r\n]+/gu, " ").slice(0, 2_000) || "Muse Code turn failed";
}

function normalizeResumeError(error: unknown, resume: boolean): unknown {
  if (!resume) return error;
  const wrongIdentity = error instanceof Error && /resumed the wrong session/iu.test(error.message);
  const notFound =
    isMuseMspError(error) &&
    (error.code === -32011 || error.kind === "notFound" || error.kind === "sessionNotFound");
  if (!wrongIdentity && !notFound) return error;
  return new OpensteerError({
    code: "not_found",
    message:
      "Muse Code could not resume the native session; its stored state is missing or belongs to another profile",
    ...(error instanceof Error ? { cause: error } : {}),
  });
}

const museSteerRefusalCodes = new Set([
  -32700, -32600, -32601, -32602, -32010, -32011, -32030, -32032,
]);

const museSteerRefusalKinds = new Set([
  "parseError",
  "invalidRequest",
  "notInitialized",
  "methodNotFound",
  "experimentalRequired",
  "invalidParams",
  "inputTooLarge",
  "capabilityRequired",
  "notFound",
  "sessionNotFound",
  "sessionInUse",
  "sessionNotLoaded",
  "commandRejected",
  "backpressured",
  "skillNotFound",
]);

function isMuseSteerRefusal(error: unknown): boolean {
  if (!isMuseMspError(error)) return false;
  return museSteerRefusalCodes.has(error.code) || museSteerRefusalKinds.has(error.kind);
}

function toMuseSteerError(error: unknown): OpensteerError | HarnessSteerDeliveryUnknownError {
  const failure = toHarnessError(error, "Failed to steer the Muse Code turn");
  if (!isMuseSteerRefusal(error)) {
    return new HarnessSteerDeliveryUnknownError(failure.message, { cause: failure });
  }
  return new OpensteerError({
    cause: failure,
    code: "conflict",
    message: failure.message,
  });
}

/** Whether two states of an approval ask for the same thing, and offer the same for it. */
function asksTheSame(one: ApprovalRequestParams, other: ApprovalRequestParams): boolean {
  return (
    one.toolName === other.toolName &&
    one.rawArgs === other.rawArgs &&
    isDeepStrictEqual(one.subject, other.subject) &&
    isDeepStrictEqual(one.availableChoices, other.availableChoices)
  );
}

/** How long a choice holds, where that is more than this once. */
const lasting: Readonly<Record<string, string>> = {
  localPersistent: " (from now on)",
  once: "",
  session: " (for this session)",
};

/** What the person is shown of an approval, with the rule each choice makes. */
function approvalPresentation(request: ApprovalRequestParams): PendingRequest["presentation"] {
  const { access, command, host, path, port, protocol, target } = request.subject;
  const lines = (values: readonly (string | false | null | undefined)[], most: number) =>
    values.filter(Boolean).join("\n").slice(0, most);
  const rules = request.availableChoices.map(
    ({ label, rulePreview, scope }) =>
      rulePreview && `${label}${lasting[scope] ?? ` (${scope})`}: ${rulePreview}`,
  );
  const subject = [
    command?.slice(0, 10_000),
    path,
    host && `${protocol ? `${protocol}://` : ""}${host}${port === undefined ? "" : `:${port}`}`,
    target,
    access && `Access: ${access}`,
  ];
  return {
    // A long command or its arguments never push the rules out.
    detail: lines([lines(subject, 12_000), lines(rules, 6_000), request.rawArgs], 20_000),
    kind: "choice",
    options: request.availableChoices.map((choice) => ({
      hint:
        choice.scope === "session" && choice.decision === "approved"
          ? "allow-for-run"
          : choice.scope !== "once"
            ? "other"
            : choice.decision === "approved"
              ? "allow-once"
              : "reject-once",
      id: choice.choiceId,
      label: choice.label,
    })),
    risk: "medium",
    title: `Allow ${request.toolName}?`,
  };
}

function invalidResponse(): OpensteerError {
  return new OpensteerError({ code: "bad_request", message: "Invalid Muse Code Request response" });
}

function identityLaunch<T>(launch: T): T {
  return launch;
}

function recordValue(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function recordString(value: unknown, key: string): string | undefined {
  const found = recordValue(value, key);
  return typeof found === "string" ? found : undefined;
}

function recordNumber(value: unknown, key: string): number | undefined {
  const found = recordValue(value, key);
  return typeof found === "number" ? found : undefined;
}

async function copyMuseAuthentication(
  context: Pick<HarnessSessionContext, "providerState" | "environment">,
  targetConfig: string,
): Promise<void> {
  const sourceConfig =
    context.providerState.kind === "isolated"
      ? join(context.providerState.providerHomeDirectory ?? "", "config")
      : (context.environment.XDG_CONFIG_HOME ??
        join(context.environment.HOME ?? homedir(), ".config"));
  const target = join(targetConfig, "muse");
  await mkdir(target, { recursive: true, mode: 0o700 });
  await copyFile(join(sourceConfig, "muse", "auth.json"), join(target, "auth.json")).catch(
    (error: unknown) => {
      if (nodeErrorCode(error) !== "ENOENT") throw error;
    },
  );
}

async function waitForDeviceCode(
  process: SupervisedProcess,
  signal: AbortSignal,
): Promise<{
  readonly kind: "device-code";
  readonly userCode: string;
  readonly verificationUrl: string;
}> {
  const found = new Deferred<{
    readonly kind: "device-code";
    readonly userCode: string;
    readonly verificationUrl: string;
  }>();
  let text = "";
  const consume = async (stream: AsyncIterable<Buffer>) => {
    for await (const chunk of stream) {
      text = `${text}${chunk.toString("utf8")}`.slice(-64 * 1_024);
      const url = text.match(/https:\/\/[^\s]+/u)?.[0];
      const code =
        text.match(/(?:code=|matches:\s*)([A-Z0-9-]{4,})/iu)?.[1] ??
        (url ? (new URL(url).searchParams.get("code") ?? undefined) : undefined);
      if (!url || !code) continue;
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") continue;
      found.resolve({ kind: "device-code", userCode: code, verificationUrl: url });
    }
  };
  void consume(process.stdout);
  void consume(process.stderr);
  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Muse Code did not present a device code")),
      20_000,
    );
    timer.unref?.();
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
  try {
    return await Promise.race([
      found.promise,
      process.exited.then(() => {
        throw new Error("Muse Code sign-in exited before presenting a device code");
      }),
      timeout,
    ]);
  } catch (error) {
    await process.terminate(0);
    throw new OpensteerError({
      code: "harness_error",
      message: "Muse Code did not present a valid device code",
      cause: error,
    });
  }
}

/**
 * Normalizes Muse Code tool names so Opensteer MCP calls share the canonical `opensteer`
 * namespace while Muse's own tools stay under `muse`.
 */
export function museToolIdentity(name: string, opensteerTools: readonly string[]): ToolIdentity {
  const stripped = stripOpensteerToolPrefix(name);
  if (stripped !== null) {
    return opensteerToolIdentity("opensteer", stripped);
  }
  if (opensteerTools.includes(name)) {
    return opensteerToolIdentity("opensteer", name);
  }
  return { name, namespace: "muse" };
}
