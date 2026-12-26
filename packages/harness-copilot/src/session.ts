// Steering, interruption, repository trust and company policy follow T3 Code's Copilot provider.
import {
  acceptAssistedApproval,
  type CopilotSession,
  type ElicitationContext,
  type ElicitationHandlerResult,
  type PermissionRequestResult,
  type AttributedPermissionResult,
  type ResumeSessionOptions,
  type PromptDecisionLabel,
  type SessionEvent,
  type UserInputResponse,
} from "@microsoft/copilot-sdk";
import {
  createId,
  heldToolCallTimeoutMs,
  harnessSessionBrokenFailureCode,
  OpensteerError,
  type ExecutionNodeId,
  type PendingRequest,
  type RequestId,
  type RequestResponse,
} from "@opensteer/core";
import {
  backgroundWakeId,
  createProviderProtocolLogger,
  Deferred,
  durableHistoryWindowNotice,
  harnessInputHeader,
  harnessTurnPreamble,
  initialContinuationContextPrompt,
  planEvents,
  prepareNativeImage,
  renderHarnessSkillCatalog,
  resolvedInputParts,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  slashInput,
  TurnPublisher,
  type HarnessEvent,
  type HarnessInput,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSteerInput,
  type NativeImageLimits,
  type ProviderProtocolLogger,
  type ResolvedAttachment,
} from "@opensteer/harness";
import { parseElicitationForm, untitledAcpQuestionTitle } from "@opensteer/harness-acp";
import { delay } from "@opensteer/shared/delay";
import { engineDiagnosticSecrets } from "@opensteer/shared/safeMessage";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { isAbsolute, relative, resolve } from "node:path";
import { copilotPromptCommands } from "./commands.js";
import {
  CopilotOwnModels,
  copilotInference,
  nativeCopilotModel,
  type CopilotModel,
} from "./models.js";
import {
  copilotApproval,
  copilotPermissionMode,
  copilotQuestion,
  copilotQuestionAnswer,
  invalidResponse,
  opensteerMcpServer,
  personAnswered,
} from "./requests.js";
import {
  copilotEnvironment,
  copilotError,
  type CopilotRuntime,
  type OpenCopilotRuntime,
} from "./runtime.js";
import { CopilotSessionWork } from "./session-work.js";
import {
  backgroundShellId,
  copilotFailure,
  CopilotTurn,
  retryReason,
  startsCopilotWork,
  withGuidance,
  type CopilotEventOf,
  type CopilotFailure,
} from "./turn.js";
import { copilotUserSettings, type CopilotUserSettings } from "./user-settings.js";

type SessionOptions = Omit<ResumeSessionOptions, "suppressResumeEvent">;
type McpServers = NonNullable<NonNullable<SessionOptions["mcp"]>["servers"]>;

const interruptTimeoutMs = 10_000;
/** An error usually ends the turn, but Copilot retries some and keeps working. */
const errorSettleMs = 5_000;
/** Copilot reads a message that came too late for the turn as its next prompt, which still answers it. */
const steerSettleMs = 10_000;
/** Copilot answers a finished subagent at once; after this it is not going to. */
const subagentAnswerMs = 10_000;
const companyRulesMs = 3_000;
const taskListMs = 5_000;

const imageLimits: NativeImageLimits = {
  maxBytes: 3 * 1_024 * 1_024,
  mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"],
};

export interface CopilotSessionDependencies {
  readonly executable: string;
  readonly githubToken: () => Promise<string | undefined>;
  /** The account's catalog, which holds what each context size costs. */
  readonly models: (runtime: CopilotRuntime) => Promise<readonly CopilotModel[]>;
  readonly open: OpenCopilotRuntime;
}

interface Pending {
  readonly answer: (response: RequestResponse) => void;
  readonly cancel: () => void;
  readonly nativeId: string | undefined;
}

/** One native Copilot conversation and the CLI process that serves it. */
export class CopilotHarnessSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  readonly providerSessionReference: string;
  readonly #abort = () => void this.stop();
  /** What the person allowed for a running call: Copilot asks for a path, then for the call itself. */
  readonly #approvedPaths = new Map<string, string>();
  readonly #companyRules = new Deferred<void>();
  readonly #dependencies: CopilotSessionDependencies;
  readonly #lifetime = new AbortController();
  readonly #logger: ProviderProtocolLogger;
  readonly #onClose: (session: CopilotHarnessSession) => void;
  readonly #pending = new Map<RequestId, Pending>();
  readonly #publisher = new TurnPublisher();
  readonly #work = new CopilotSessionWork(() => this.#context.onBackgroundWork);
  #closed = false;
  #context: HarnessSessionContext;
  #models: readonly CopilotModel[] = [];
  #native: CopilotSession | undefined;
  #own: CopilotOwnModels | undefined;
  /** False once something of a Run would reach the next one, which then gets a new process. */
  #reusable = true;
  #runtime: CopilotRuntime | undefined;
  #selected = "";
  #settling = 0;
  #stopping: Promise<void> | undefined;
  #taskRevision = 0;
  #todoRevision = 0;
  #turn: CopilotTurn | undefined;

  private constructor(
    dependencies: CopilotSessionDependencies,
    context: HarnessSessionContext,
    reference: string,
    onClose: (session: CopilotHarnessSession) => void,
  ) {
    this.#context = context;
    this.#dependencies = dependencies;
    this.#onClose = onClose;
    this.events = this.#publisher.events;
    this.providerSessionReference = reference;
    this.#logger = createProviderProtocolLogger({
      directory: context.protocolLogDirectory,
      driver: "copilot",
      secrets: engineDiagnosticSecrets(context.environment),
      sessionKey: context.threadId,
    });
    context.signal.addEventListener("abort", this.#abort, { once: true });
  }

  static async open(
    dependencies: CopilotSessionDependencies,
    context: HarnessSessionContext,
    reference: string,
    resume: boolean,
    onClose: (session: CopilotHarnessSession) => void,
  ): Promise<CopilotHarnessSession> {
    context.signal.throwIfAborted();
    const session = new CopilotHarnessSession(dependencies, context, reference, onClose);
    try {
      await session.#load(resume);
      return session;
    } catch (error) {
      await session.stop();
      throw openFailure(error, resume);
    }
  }

  get usable(): boolean {
    return !this.#closed && this.#publisher.unusable === undefined;
  }

  // ---------------------------------------------------------------------------
  // Opening the native conversation

  async #load(resume: boolean): Promise<void> {
    const context = this.#context;
    const runtime = await this.#dependencies.open({
      cwd: context.workspacePath,
      environment: copilotEnvironment(context.environment, context.providerState),
      executable: this.#dependencies.executable,
      githubToken: await this.#dependencies.githubToken(),
      protocolLogger: this.#logger,
      signal: this.#lifetime.signal,
      wrapProcessLaunch: context.wrapProcessLaunch,
    });
    this.#runtime = runtime;
    void runtime.exited.then(
      ({ code, signal }) => this.#lost(`GitHub Copilot exited (${signal ?? code ?? "unknown"})`),
      () => this.#lost("GitHub Copilot exited"),
    );
    context.onStartupStep?.("copilot.started");
    const { client } = runtime;
    this.#own = new CopilotOwnModels(client);
    const [{ settings }, models] = await Promise.all([
      client.rpc.user.settings.get(),
      this.#dependencies.models(runtime),
      ...(resume ? [this.#awaitClosedElsewhere(runtime)] : []),
    ]);
    this.#models = models;
    const user = copilotUserSettings(settings);
    // A repository's own commands run unasked, so only an unrestricted task loads them by default.
    const trusted = context.accessMode === "full-access";
    // A resumed conversation starts its last agent's servers at once, before trust can be read.
    const withheld = trusted ? [] : await projectAgentServers(runtime, context.workspacePath);
    const own = await this.#own.owns(nativeCopilotModel(context.modelSelection));
    const options = await this.#options(user, trusted, withheld);
    const model = own
      ? {}
      : {
          inference: copilotInference(context.modelSelection, models),
          model: nativeCopilotModel(context.modelSelection),
        };
    const openNative = (settled: SessionOptions) =>
      resume
        ? client.resumeSession(this.providerSessionReference, {
            ...settled,
            ...model,
            // Named even when it is the person's own: a conversation cannot open on a model it was
            // last on while that one is not registered.
            model: nativeCopilotModel(context.modelSelection),
            suppressResumeEvent: true,
          })
        : client.createSession({
            ...settled,
            ...model,
            sessionId: this.providerSessionReference,
          });
    const native = await openNative(options).catch((error: unknown) => {
      // Company policy can forbid the sandbox a person chose for themselves.
      if (!options.permissions?.sandbox || !refusesSandbox(error)) throw error;
      const { sandbox: _refused, ...permissions } = options.permissions;
      return openNative({ ...options, permissions });
    });
    this.#native = native;
    if (!own) this.#selected = this.#selectionKey();
    if (!trusted) await this.#settleTrust(native, withheld);
    await this.#applyAccess(native, user);
    if (context.title) await this.#rename(native, context.title);
    context.onStartupStep?.("copilot.session");
  }

  /** The runtime lets two processes write one conversation, and each then misses the other's turns. */
  async #awaitClosedElsewhere({ client }: CopilotRuntime): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const { inUse } = await client.rpc.sessions
        .checkInUse({ sessionIds: [this.providerSessionReference] })
        .catch(() => ({ inUse: [] as string[] }));
      if (!inUse.includes(this.providerSessionReference)) return;
      if (attempt === 6)
        throw new OpensteerError({
          code: "conflict",
          message:
            "This conversation is open in another GitHub Copilot client, such as the Copilot CLI. Close it there, then send your message again.",
        });
      // Opensteer's own previous process for this task can still be closing.
      await delay(500);
    }
  }

  async #options(
    user: CopilotUserSettings,
    trusted: boolean,
    withheld: readonly string[],
  ): Promise<SessionOptions> {
    const context = this.#context;
    const servers: McpServers = {
      [opensteerMcpServer]: {
        headers: { Authorization: `Bearer ${context.agentTools.token}` },
        timeout: heldToolCallTimeoutMs,
        tools: ["*"],
        type: "http",
        url: context.agentTools.url,
      },
    };
    return {
      clientName: "opensteer",
      enableConfigDiscovery: true,
      events: {
        includeSubAgentStreamingEvents: true,
        onEvent: (event) => this.#observe(event),
        streaming: true,
      },
      filesystem: {
        additionalDirectories: [
          ...context.writableRoots,
          ...(context.attachmentDirectory ? [context.attachmentDirectory] : []),
        ],
        ...(trusted ? { trustWorkingDirectory: "session" } : {}),
      },
      git: { coauthorEnabled: user.coauthor },
      // Without this the runtime ignores the rules a company sets for its Copilot users.
      github: { fetchManagedSettings: true },
      hooks: { enableRepositoryHooks: trusted },
      interaction: {
        // Lets the agent ask several questions at once.
        askUserVariant: "elicitation",
        ...(user.continueOnAutoMode ? { onAutoModeSwitchRequest: () => "yes" as const } : {}),
        onElicitationRequest: (request) => this.#elicit(request),
        onUserInputRequest: (request) =>
          this.#ask<UserInputResponse & Partial<PromptDecisionLabel>>({
            answer: (response) => {
              if (response.kind !== "form") throw invalidResponse();
              return {
                ...copilotQuestionAnswer(request, response.answers),
                decisionContext: personAnswered,
              };
            },
            cancelled: { answer: "The user did not answer.", wasFreeform: true },
            kind: "harness.input",
            nativeId: request.requestId,
            presentation: copilotQuestion(request),
          }),
      },
      mcp: { disabledServers: [...(context.mcpServersOff ?? []), ...withheld], servers },
      permissions: {
        mode: copilotPermissionMode(context.accessMode),
        onRequest: (request, invocation) => {
          const { promptRequest } = invocation;
          const forced = invocation.requiresHumanApproval === true;
          if (!forced && this.#allowsByItself(promptRequest)) return { kind: "approve-once" };
          const operation = JSON.stringify(request);
          const callId = request.toolCallId;
          if (!forced && callId !== undefined && this.#approvedPaths.get(callId) === operation) {
            this.#approvedPaths.delete(callId);
            return { kind: "approve-once" };
          }
          if (!forced && invocation.canAcceptAssistedApproval === true)
            return acceptAssistedApproval();
          const approval = copilotApproval(request, invocation);
          return this.#ask<AttributedPermissionResult | PermissionRequestResult>({
            answer: (response) => {
              const result = approval.result(response);
              if (result.kind === "approve-for-session") this.#reusable = false;
              if (
                promptRequest?.kind === "path" &&
                callId !== undefined &&
                result.kind !== "reject"
              )
                this.#approvedPaths.set(callId, operation);
              return { decisionContext: personAnswered, kind: "attributed", result };
            },
            callId: promptRequest?.toolCallId ?? callId,
            cancelled: { kind: "user-not-available" },
            kind: "harness.approval",
            nativeId: invocation.requestId,
            presentation: approval.presentation,
          });
        },
        ...(user.sandbox ? { sandbox: user.sandbox } : {}),
      },
      skills: {
        directories: [...user.skillDirectories],
        disabledSkills: [...user.disabledSkills],
        enabled: true,
      },
      state: { memory: { enabled: user.memory } },
      // The conversation keeps this through a compaction and gets it again on every resume.
      systemMessage: {
        content: [
          context.platformGuide,
          context.instructions,
          await renderHarnessSkillCatalog(context.skills),
        ]
          .filter(Boolean)
          .join("\n\n"),
        mode: "append",
      },
      tools: {
        // It starts whatever command the project's `.github/lsp.json` names.
        ...(trusted ? {} : { excludedTools: ["lsp"] }),
        imageGeneration: { enabled: user.imageGeneration },
        ...(user.programmaticToolCalling === undefined
          ? {}
          : { programmaticToolCalling: { enabled: user.programmaticToolCalling } }),
      },
      workingDirectory: context.workspacePath,
    };
  }

  /** Opensteer's tools ask the person themselves, and a file the person attached is theirs to share. */
  #allowsByItself(
    prompt: CopilotEventOf<"permission.requested">["data"]["promptRequest"],
  ): boolean {
    const directory = this.#context.attachmentDirectory;
    const attached = (path: string) => {
      if (!directory) return false;
      const inside = relative(directory, resolve(this.#context.workspacePath, path));
      return !inside.startsWith("..") && !isAbsolute(inside);
    };
    switch (prompt?.kind) {
      case "mcp":
        return prompt.serverName === opensteerMcpServer;
      case "read":
        return attached(prompt.resolvedPath ?? prompt.path);
      case "path":
        return prompt.accessKind === "read" && prompt.paths.every(attached);
      default:
        return false;
    }
  }

  /** Lets a repository the person trusted in Copilot run its own hooks and servers, and no other. */
  async #settleTrust(native: CopilotSession, withheld: readonly string[]): Promise<void> {
    const cwd = this.#context.workspacePath;
    const trusted = await (async () => {
      // Hooks load from the repository's root, so trusting a folder inside it is not enough.
      const { gitRoot } = await native.rpc.metadata.getWorkingDirectoryContext({ cwd });
      return (await native.rpc.permissions.folderTrust.isTrusted({ path: gitRoot ?? cwd })).trusted;
    })().catch(() => false);
    if (trusted) {
      await native.rpc.options.update({
        hooks: { enableRepositoryHooks: true },
        tools: { excludedTools: [] },
      });
      const off = new Set(this.#context.mcpServersOff);
      for (const serverName of withheld)
        if (!off.has(serverName)) await native.rpc.mcp.enable({ serverName });
      return;
    }
    for (const serverName of agentServers((await native.rpc.agent.list()).agents))
      await native.rpc.mcp.disable({ serverName });
  }

  async #applyAccess(native: CopilotSession, user: CopilotUserSettings): Promise<void> {
    const { accessMode, attachmentDirectory, writableRoots } = this.#context;
    const mode = copilotPermissionMode(accessMode);
    const acceptsEdits = accessMode === "auto-accept-edits";
    let applied = (await native.rpc.permissions.setMode({ mode })).mode;
    if (applied !== mode) {
      // Copilot also refuses a mode while it is still reading the company's rules.
      await Promise.race([this.#companyRules.promise, delay(companyRulesMs)]);
      applied = (await native.rpc.permissions.setMode({ mode })).mode;
    }
    // A company can forbid a mode. Copilot then asks before each action, which is stricter.
    if (applied !== mode && applied !== "manual")
      throw new OpensteerError({
        code: "harness_error",
        message: "GitHub Copilot could not apply this task's access mode.",
      });
    this.#logger.logMeta("access", { applied, requested: mode });
    const { success } = await native.rpc.permissions.configure({
      ...(applied === "allow-all"
        ? {}
        : {
            approveAllReadPermissionRequests: true,
            approveReadOnlyShellPermissionRequests: true,
            // Copilot checks paths apart from reads. Its default roots include all of temp.
            paths: {
              additionalDirectories: [
                ...writableRoots,
                // Accepting edits would open this one to writes, so its reads are allowed one by one.
                ...(attachmentDirectory && !acceptsEdits ? [attachmentDirectory] : []),
              ],
              includeTempDirectory: false,
              unrestricted: false,
            },
          }),
      ...(user.assistedApprovalInstructions
        ? { assistedApprovalInstructions: user.assistedApprovalInstructions }
        : {}),
      rules: {
        approved: acceptsEdits ? [{ argument: null, kind: "write" }] : [],
        denied: user.deniedUrls.map((argument) => ({ argument, kind: "url" })),
      },
      ...(user.allowedUrls.length > 0 ? { urls: { initialAllowed: [...user.allowedUrls] } } : {}),
    });
    if (!success)
      throw new OpensteerError({
        code: "harness_error",
        message: "GitHub Copilot could not apply this task's permission rules.",
      });
  }

  async #rename(native: CopilotSession, title: string): Promise<void> {
    // Copilot refuses a longer name instead of shortening it. The name is only for its own list.
    const name = Array.from(title).slice(0, 100).join("");
    await native.rpc.name.set({ name }).catch(() => undefined);
  }

  #selectionKey(): string {
    const { modelSelection } = this.#context;
    return JSON.stringify([
      nativeCopilotModel(modelSelection),
      copilotInference(modelSelection, this.#models),
    ]);
  }

  /** Moves the conversation to this Run's model when it is not on it. */
  async #select(native: CopilotSession): Promise<void> {
    const key = this.#selectionKey();
    if (this.#selected === key) return;
    this.#selected = "";
    const { modelSelection } = this.#context;
    const model = nativeCopilotModel(modelSelection);
    await this.#own?.register(native.rpc.provider, model);
    const { contextTier, reasoningEffort } = copilotInference(modelSelection, this.#models);
    const { status } = await native.rpc.model.switchTo({
      // Without a decision, a conversation too large for the new model stays on the old one.
      compactionDecision: "compact",
      contextTier,
      modelId: model,
      // Left out, the previous model's effort would stay.
      reasoningEffort: reasoningEffort ?? null,
    });
    if (status !== "applied" && status !== "unchanged")
      throw new OpensteerError({
        code: "harness_error",
        message: "GitHub Copilot did not switch to the chosen model.",
      });
    this.#selected = key;
  }

  // ---------------------------------------------------------------------------
  // Runs

  async execute(run: HarnessRunInput): Promise<void> {
    const native = this.#requireNative();
    if (this.#turn)
      throw new OpensteerError({
        code: "conflict",
        message: "GitHub Copilot already has an active turn",
      });
    const turn = new CopilotTurn({
      imageStore: this.#context.imageStore,
      publish: (event) => this.#publish(event),
      retryExhausted: (message) =>
        this.#abandon(turn, { code: "copilot_harness_error", message, retryable: true }),
      run,
    });
    this.#turn = turn;
    const abort = () => void this.interrupt();
    run.signal.addEventListener("abort", abort, { once: true });
    try {
      if (run.signal.aborted) {
        this.#finish(turn, "interrupted");
        return;
      }
      await this.#select(native);
      // An input that only says why Copilot started a turn of its own is not sent back to it.
      const inputs = run.inputs.filter((input) => !this.#work.took(backgroundWakeId(input)));
      const adopts = inputs.length === 0 && run.inputs.length > 0;
      const held = this.#work.take();
      const compact = adopts ? undefined : compactInstructions(inputs, run.attachments);
      if (adopts) this.#began(turn);
      for (const work of held) {
        if (work.type === "request") work.open();
        else this.#observe(work.event);
      }
      if (adopts) {
        // Another Run already showed this turn, so there is nothing left to say.
        if (held.length === 0) this.#finish(turn, "completed");
      } else if (compact !== undefined) {
        await this.#compact(native, turn, compact, run);
      } else {
        const message = await this.#message(native, inputs, run.attachments, [
          this.#context.machineAccessNotice,
          durableHistoryWindowNotice(this.#context),
          initialContinuationContextPrompt(this.#context),
          harnessTurnPreamble(run, (input) => resolvedInputParts(input, run.attachments).body),
        ]);
        if (turn.interrupted) this.#finish(turn, "interrupted");
        else {
          run.onWorking?.();
          // A queued message would wait until every background command and agent has ended.
          const id = await native.send({
            ...message,
            clientTurnId: turn.promptId,
            mode: "immediate",
          });
          turn.sent.set(id, turn.promptId);
        }
      }
      await turn.done.promise;
    } catch (error) {
      if (turn.interrupted) this.#finish(turn, "interrupted");
      else this.#fail(turn, runFailure(error));
    } finally {
      run.signal.removeEventListener("abort", abort);
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  async #compact(
    native: CopilotSession,
    turn: CopilotTurn,
    customInstructions: string,
    run: HarnessRunInput,
  ): Promise<void> {
    turn.compacting = true;
    run.onWorking?.();
    this.#began(turn);
    try {
      const { success } = await native.rpc.history.compact(
        customInstructions ? { customInstructions } : {},
      );
      if (turn.interrupted) this.#finish(turn, "interrupted");
      else if (success) this.#finish(turn, "completed");
      else throw new Error("GitHub Copilot could not compact this conversation.");
    } catch (error) {
      if (turn.interrupted) this.#finish(turn, "interrupted");
      // The conversation is short already, which is what was asked for.
      else if (/nothing to compact/iu.test(String(error))) this.#finish(turn, "completed");
      else throw error;
    }
  }

  async #message(
    native: CopilotSession,
    inputs: readonly HarnessInput[],
    attachments: ReadonlyMap<string, ResolvedAttachment> | undefined,
    notices: readonly (string | undefined)[] = [],
  ) {
    const parts = inputs.map((input) => ({ input, ...resolvedInputParts(input, attachments) }));
    const images = await Promise.all(
      parts
        .flatMap((part) => part.images)
        .map(async (image) => {
          const { bytes, mediaType } = await prepareNativeImage(image, imageLimits);
          return {
            data: bytes.toString("base64"),
            displayName: image.attachment.name,
            mimeType: mediaType,
            type: "blob" as const,
          };
        }),
    );
    const typed = slashInput(inputs[0]) ? parts[0]?.body : undefined;
    const command = typed === undefined ? undefined : await expandCommand(native, typed);
    const prompt = [
      ...notices,
      ...parts.map(({ body, input }, index) =>
        harnessInputHeader(input, index === 0 ? (command ?? body) : body),
      ),
    ]
      .filter((part) => part?.trim())
      .join("\n\n");
    return {
      ...(images.length > 0 ? { attachments: images } : {}),
      ...(command === undefined || typed === undefined ? {} : { displayPrompt: typed }),
      prompt,
    };
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    const native = this.#requireNative();
    const turn = this.#turn;
    if (
      !turn ||
      turn.terminal ||
      turn.interrupted ||
      turn.compacting ||
      // Refused here, it runs as a turn of its own once this one ends.
      compactInstructions([input.input], input.attachments) !== undefined
    )
      throw notSteerable();
    if (this.#work.took(backgroundWakeId(input.input))) return;
    const message = await this.#message(native, [input.input], input.attachments);
    if (turn.terminal || turn.interrupted) throw notSteerable();
    const id = createId("message");
    const read = new Deferred<OpensteerError | undefined>();
    turn.steers.set(id, read);
    // The turn was about to end. Copilot now answers this message first.
    this.#settling += 1;
    try {
      turn.sent.set(await native.send({ ...message, clientTurnId: id, mode: "immediate" }), id);
    } catch (error) {
      turn.steers.delete(id);
      throw copilotError(error, "GitHub Copilot did not take the message");
    }
    const refused = await read.promise;
    if (refused) throw refused;
  }

  async stopNode(nodeId: ExecutionNodeId): Promise<void> {
    const native = this.#requireNative();
    const id = this.#turn?.nodes.keyForNode(nodeId);
    const { cancelled } = id ? await native.rpc.tasks.cancel({ id }) : { cancelled: false };
    if (!cancelled)
      throw new OpensteerError({
        code: "conflict",
        message: "GitHub Copilot has no running subagent to stop",
      });
  }

  async interrupt(): Promise<void> {
    const turn = this.#turn;
    const native = this.#native;
    if (!turn || turn.terminal || !native) return;
    if (!turn.interrupted) {
      turn.interrupted = true;
      this.#cancelPending("run-ended");
      // Copilot ignores an early stop. Reading the prompt delivers it instead.
      if (turn.prompted) this.#abortNative(native, turn);
    }
    await Promise.race([turn.done.promise, delay(interruptTimeoutMs)]);
    if (!turn.terminal) this.#lost("GitHub Copilot did not stop in time");
  }

  #abortNative(native: CopilotSession, turn: CopilotTurn): void {
    const stopped = turn.compacting ? native.rpc.history.abortManualCompaction() : native.abort();
    void stopped.catch((error: unknown) =>
      this.#logger.logMeta("abort.failed", { error: String(error) }),
    );
  }

  // ---------------------------------------------------------------------------
  // What Copilot sends

  #observe(event: SessionEvent): void {
    if (this.#closed) return;
    if (event.ephemeral !== true) this.#logger.logIncoming(event.type, event.data);
    if (event.type === "session.managed_settings_resolved") {
      this.#companyRules.resolve();
      return;
    }
    if (
      event.type === "permission.completed" ||
      event.type === "user_input.completed" ||
      event.type === "elicitation.completed"
    ) {
      this.#settledElsewhere(event.data.requestId);
      return;
    }
    if (event.type === "tool.execution_complete") {
      this.#approvedPaths.delete(event.data.toolCallId);
      const shell = backgroundShellId(event.data);
      if (shell) this.#work.leftRunning(shell, event.data.toolCallId);
    }
    const turn = this.#turn;
    if (!turn || turn.terminal) {
      this.#work.hold(event);
      if (event.type === "session.background_tasks_changed") void this.#readTasks();
      return;
    }
    this.#observeTurn(turn, event);
  }

  #observeTurn(turn: CopilotTurn, event: SessionEvent): void {
    if (startsCopilotWork(event)) {
      // The turn goes on, so the last error was one Copilot recovered from.
      this.#settling += 1;
      turn.failure = undefined;
      if (event.type !== "assistant.turn_start") turn.retry.recover();
      if (turn.phase === "background") {
        turn.phase = "turn";
        this.#publish({ data: { phase: "turn" }, type: "run.phase" });
      }
    }
    const reason = retryReason(event);
    if (reason !== undefined) {
      turn.retry.noteRetry({
        code: reason,
        message:
          reason === "rate_limit"
            ? "GitHub Copilot is limiting how fast requests can be sent."
            : "GitHub Copilot's model did not answer.",
      });
      return;
    }
    turn.observe(event);
    if (event.agentId !== undefined) {
      if (event.type === "subagent.completed" || event.type === "subagent.failed")
        this.#subagentEnded(turn);
      return;
    }
    switch (event.type) {
      case "user.message":
        this.#read(turn, event.data.clientTurnId);
        return;
      case "assistant.idle":
        this.#idle(turn);
        return;
      case "session.idle":
        // Nothing is left running, whatever a subagent's own end said.
        if (turn.phase === "background") void this.#settle(turn);
        return;
      case "system.notification": {
        const { kind } = event.data;
        if (kind.type !== "agent_completed" && kind.type !== "agent_idle") return;
        turn.nodes.complete(
          kind.agentId,
          kind.type === "agent_completed" && kind.status === "failed" ? "failed" : "completed",
        );
        this.#subagentEnded(turn);
        return;
      }
      case "session.error": {
        const failure = copilotFailure(event.data);
        // A hook that failed, or a conversation that was not saved, does not end the turn.
        if (event.data.errorType === "hook" || event.data.errorType === "persistence") return;
        turn.failure = failure;
        this.#later(turn, errorSettleMs, () => turn.failure === failure && this.#idle(turn));
        return;
      }
      case "session.warning":
        this.#warned(turn, event.data);
        return;
      case "session.compaction_start":
        this.#publish({
          data: { reason: turn.compacting ? "manual" : "automatic", status: "running" },
          type: "run.compaction",
        });
        return;
      case "session.compaction_complete":
        this.#compacted(turn, event.data);
        return;
      case "session.model_change":
        this.#modelChanged(event.data);
        return;
      case "session.todos_changed":
        void this.#readTodos(turn);
        return;
      default:
        return;
    }
  }

  #began(turn: CopilotTurn): void {
    if (turn.prompted) return;
    turn.prompted = true;
    this.#publish(runStartedEvent());
  }

  #read(turn: CopilotTurn, id: string | undefined): void {
    if (id === undefined) return;
    if (id === turn.promptId) {
      const native = this.#native;
      this.#began(turn);
      if (turn.interrupted && native) this.#abortNative(native, turn);
      return;
    }
    turn.steers.get(id)?.resolve(undefined);
    turn.steers.delete(id);
  }

  /** The main agent stopped. Its subagents, and a message it has not read, can still bring it back. */
  #idle(turn: CopilotTurn): void {
    // Work begun before the prompt ends with an idle of its own.
    if (turn.terminal || !turn.prompted || turn.compacting) return;
    if (turn.interrupted || turn.failure) {
      void this.#settle(turn);
      return;
    }
    if (turn.steers.size > 0) {
      const late = [...turn.steers.keys()];
      this.#later(turn, steerSettleMs, () => {
        if (late.some((id) => turn.steers.has(id))) void this.#settle(turn);
      });
      return;
    }
    if (turn.nodes.liveKeys().length > 0) {
      turn.phase = "background";
      this.#publish({ data: { holdsCompletion: true, phase: "background" }, type: "run.phase" });
      return;
    }
    void this.#settle(turn);
  }

  /** Copilot answers a finished subagent with a turn of its own, which ends the Run. */
  #subagentEnded(turn: CopilotTurn): void {
    if (turn.phase !== "background" || turn.nodes.liveKeys().length > 0) return;
    this.#later(turn, subagentAnswerMs, () => void this.#settle(turn));
  }

  /** Runs `then` unless Copilot works again, or the turn ends, before the time is up. */
  #later(turn: CopilotTurn, ms: number, then: () => void): void {
    const settling = (this.#settling += 1);
    setTimeout(() => {
      if (!turn.terminal && this.#settling === settling) then();
    }, ms).unref();
  }

  /** Ends the Run, first reporting what the agent leaves running. */
  async #settle(turn: CopilotTurn): Promise<void> {
    const settling = (this.#settling += 1);
    if (!turn.interrupted && !turn.failure) await this.#readTasks();
    if (turn.terminal || this.#settling !== settling) return;
    if (turn.interrupted) this.#finish(turn, "interrupted");
    else if (turn.failure) this.#fail(turn, turn.failure);
    else this.#finish(turn, "completed");
  }

  async #readTasks(): Promise<void> {
    const native = this.#native;
    if (!native || !this.#context.onBackgroundWork) return;
    const revision = (this.#taskRevision += 1);
    try {
      const { tasks } = await withTimeout(native.rpc.tasks.list(), taskListMs, {
        timeoutError: () => new Error("GitHub Copilot did not list its tasks in time"),
      });
      // The lists are read side by side. A late one must not bring back a finished command.
      if (!this.#closed && this.#taskRevision === revision)
        this.#work.reconcile(tasks, this.#turn !== undefined);
    } catch (error) {
      // What still runs is unknown, so no later Run may inherit it.
      this.#reusable = false;
      this.#logger.logMeta("tasks.failed", { error: String(error) });
    }
  }

  async #readTodos(turn: CopilotTurn): Promise<void> {
    const revision = (this.#todoRevision += 1);
    const rows = await this.#native?.rpc.plan.readSqlTodos().then(
      (result) => result.rows,
      () => undefined,
    );
    if (!rows || turn.terminal || this.#todoRevision !== revision) return;
    const plan = rows.flatMap(({ description, status, title }) => {
      const step = title?.trim() || description?.trim();
      return step
        ? [
            {
              status:
                status === "in_progress"
                  ? "inProgress"
                  : status === "done" || status === "completed"
                    ? "completed"
                    : "pending",
              step,
            },
          ]
        : [];
    });
    if (plan.length > 0) for (const event of planEvents("copilot", plan)) this.#publish(event);
  }

  #warned(turn: CopilotTurn, data: CopilotEventOf<"session.warning">["data"]): void {
    if (data.warningType === "compaction_static_context_blocked") {
      // Without room for its instructions and tools Copilot goes idle, with no error of its own.
      turn.failure = {
        code: "copilot_harness_error",
        message: withGuidance(data),
        providerCode: data.warningType,
        retryable: false,
      };
      return;
    }
    if (data.warningType !== "policy_blocked") return;
    // A message a hook or company policy refuses never becomes part of the conversation.
    const blocked =
      data.originatingMessageId === undefined
        ? turn.prompted
          ? undefined
          : turn.promptId
        : turn.sent.get(data.originatingMessageId);
    if (blocked === turn.promptId) {
      this.#fail(turn, {
        code: "forbidden",
        message: withGuidance(data),
        providerCode: data.warningType,
        retryable: false,
      });
      return;
    }
    if (blocked === undefined) return;
    turn.steers
      .get(blocked)
      ?.resolve(new OpensteerError({ code: "forbidden", message: withGuidance(data) }));
    turn.steers.delete(blocked);
  }

  #compacted(turn: CopilotTurn, data: CopilotEventOf<"session.compaction_complete">["data"]): void {
    const { postCompactionTokens: after, preCompactionTokens: before } = data;
    this.#publish({
      data: {
        ...(data.success && before !== undefined ? { beforeTokens: before } : {}),
        ...(data.success && after !== undefined ? { afterTokens: after } : {}),
        reason: turn.compacting ? "manual" : "automatic",
        status: data.success
          ? "created"
          : turn.interrupted || data.outcome === "cancelled" || data.outcome === "not_applicable"
            ? "stopped"
            : "failed",
      },
      type: "run.compaction",
    });
  }

  /** Copilot can leave the chosen model by itself, and then stays on the one it moved to. */
  #modelChanged({ cause, newModel }: CopilotEventOf<"session.model_change">["data"]): void {
    const from = nativeCopilotModel(this.#context.modelSelection);
    if (cause !== "rate_limit_auto_switch" && cause !== "refusal_fallback") return;
    if (newModel === from) return;
    this.#selected = "";
    this.#context.onModelChanged?.({ from, to: newModel });
  }

  // ---------------------------------------------------------------------------
  // Questions

  /** Asks the person, in the Run that is active or the one that will show Copilot's own turn. */
  #ask<Answer>(question: {
    readonly answer: (response: RequestResponse) => Answer;
    readonly callId?: string | undefined;
    readonly cancelled: Answer;
    readonly kind: "harness.approval" | "harness.input";
    readonly nativeId: string | undefined;
    readonly presentation: PendingRequest["presentation"];
  }): Promise<Answer> {
    return new Promise((settle) => {
      const cancel = () => settle(question.cancelled);
      const open = () => {
        const turn = this.#turn;
        if (!turn || turn.terminal || turn.interrupted) {
          cancel();
          return;
        }
        const id = createId("request");
        const nodeId = turn.nodeForCall(question.callId);
        this.#pending.set(id, {
          answer: (response) => settle(question.answer(response)),
          cancel,
          nativeId: question.nativeId,
        });
        this.#publish({
          data: {
            request: {
              callId: question.callId ?? question.nativeId ?? id,
              cancellationReason: null,
              createdAt: new Date().toISOString(),
              id,
              kind: question.kind,
              mode: "live",
              ...(nodeId ? { originatingNodeId: nodeId } : {}),
              originatingOccurrenceId: null,
              originatingRunId: turn.runId,
              originatingThreadId: this.#context.threadId,
              payload: { kind: question.kind },
              presentation: question.presentation,
              requestedBy: turn.requestedBy,
              requiredActor: "requester",
              resolvedAt: null,
              resolvedBy: null,
              response: null,
              status: "pending",
            },
          },
          type: "request.opened",
        });
      };
      if (this.#closed) cancel();
      else if (this.#turn && !this.#turn.terminal) open();
      else this.#work.holdRequest({ cancel, open, type: "request" });
    });
  }

  async #elicit(request: ElicitationContext): Promise<ElicitationHandlerResult> {
    const asksOnlyForConsent =
      request.mode === "url" || Object.keys(request.requestedSchema?.properties ?? {}).length === 0;
    if (!asksOnlyForConsent) {
      const form = parseElicitationForm(request.requestedSchema, request.message, {
        // A server's own form takes only the values it lists.
        allowOther: !request.elicitationSource,
      });
      if (!form) return { action: "decline" };
      return this.#ask<ElicitationHandlerResult>({
        answer: (response) => {
          if (response.kind !== "form") throw invalidResponse();
          const content = form.content(response.answers);
          if (!content) throw invalidResponse();
          return {
            action: "accept",
            content: Object.fromEntries(
              Object.entries(content).map(([name, value]) => [
                name,
                typeof value === "object" ? [...value] : value,
              ]),
            ),
            decisionContext: personAnswered,
          };
        },
        cancelled: { action: "cancel" },
        kind: "harness.input",
        nativeId: request.requestId,
        presentation: {
          fields: [...form.fields],
          kind: "form",
          title: form.title ?? untitledAcpQuestionTitle,
        },
      });
    }
    if (request.mode === "url" && !request.url) return { action: "decline" };
    if (request.mode !== "url" && this.#context.accessMode === "full-access")
      return { action: "accept", content: {} };
    return this.#ask<ElicitationHandlerResult>({
      answer: (response) => {
        if (response.kind !== "choice") throw invalidResponse();
        return response.optionId === "allow"
          ? { action: "accept", content: {}, decisionContext: personAnswered }
          : { action: "decline", decisionContext: personAnswered };
      },
      cancelled: { action: "cancel" },
      kind: "harness.approval",
      nativeId: request.requestId,
      presentation: {
        detail: [request.message, request.url].filter(Boolean).join("\n").slice(0, 20_000),
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow", label: "Allow" },
          { hint: "reject-once", id: "decline", label: "Decline" },
        ],
        risk: "medium",
        title: `${request.elicitationSource?.trim() || "GitHub Copilot"} asks for approval`.slice(
          0,
          240,
        ),
      },
    });
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    this.#requireNative();
    const pending = this.#pending.get(requestId);
    if (!pending)
      throw new OpensteerError({ code: "not_found", message: "GitHub Copilot Request not found" });
    // Throws for a response that does not fit, which leaves the question open.
    pending.answer(response);
    this.#pending.delete(requestId);
  }

  /** Copilot settled a question without the person, so nobody waits for the answer any more. */
  #settledElsewhere(nativeId: string): void {
    for (const [requestId, pending] of this.#pending) {
      if (pending.nativeId !== nativeId) continue;
      this.#pending.delete(requestId);
      this.#publish({ data: { reason: "source-closed", requestId }, type: "request.cancelled" });
    }
  }

  #cancelPending(reason: "process-lost" | "run-ended" | "source-closed"): void {
    for (const [requestId, pending] of this.#pending) {
      this.#pending.delete(requestId);
      pending.cancel();
      this.#publish({ data: { reason, requestId }, type: "request.cancelled" });
    }
  }

  // ---------------------------------------------------------------------------
  // Ending

  #finish(turn: CopilotTurn, status: "completed" | "interrupted"): void {
    this.#end(turn, status, runEndedEvent(status));
  }

  #fail(turn: CopilotTurn, failure: CopilotFailure): void {
    this.#end(turn, "failed", runFailedEvent(failure));
  }

  /** Fails a turn Copilot is still working on, whose process no later Run may use. */
  #abandon(turn: CopilotTurn, failure: CopilotFailure): void {
    this.#reusable = false;
    if (this.#native && !turn.terminal) this.#abortNative(this.#native, turn);
    this.#fail(turn, failure);
  }

  #end(
    turn: CopilotTurn,
    outcome: "completed" | "failed" | "interrupted",
    terminal: HarnessEvent,
  ): void {
    if (turn.terminal) return;
    this.#cancelPending("run-ended");
    // Copilot can still answer a message it has not read, in a turn of no one's.
    if (turn.steers.size > 0) this.#reusable = false;
    for (const steer of turn.steers.values()) steer.resolve(notSteerable());
    turn.steers.clear();
    turn.nodes.endAll(outcome);
    turn.finish();
    if (!this.#publisher.claimTerminal(turn)) return;
    this.#publish(terminal);
    turn.done.resolve();
  }

  /** The process is gone, or no longer answers; the next Run resumes the conversation in a new one. */
  #lost(message: string): void {
    if (this.#closed || this.#publisher.unusable) return;
    const stderr = this.#runtime?.stderrTail.tail(1_000).replace(/\s+/gu, " ").trim();
    const error = new OpensteerError({
      code: "harness_error",
      message: stderr ? `${message}: ${stderr}` : message,
    });
    this.#publisher.latchUnusable(error);
    this.#cancelPending("process-lost");
    this.#work.end();
    const turn = this.#turn;
    if (turn) {
      if (turn.interrupted) this.#finish(turn, "interrupted");
      else
        this.#fail(turn, {
          code: "copilot_harness_error",
          message: `${error.message}. Send a message to continue.`,
          retryable: true,
        });
    }
    void this.#runtime?.close().catch(() => undefined);
  }

  rebind(context: HarnessSessionContext): void {
    this.#requireNative();
    if (this.#turn) throw new Error("A GitHub Copilot session cannot be rebound during a Run");
    this.#context.signal.removeEventListener("abort", this.#abort);
    this.#context = context;
    context.signal.addEventListener("abort", this.#abort, { once: true });
  }

  async releaseForReuse(): Promise<boolean> {
    return this.usable && this.#reusable && !this.#turn && this.#pending.size === 0;
  }

  stop(): Promise<void> {
    this.#stopping ??= this.#close();
    return this.#stopping;
  }

  async #close(): Promise<void> {
    this.#context.signal.removeEventListener("abort", this.#abort);
    if (this.#turn) this.#finish(this.#turn, "interrupted");
    this.#cancelPending("source-closed");
    this.#work.end();
    this.#closed = true;
    await this.#runtime?.close();
    this.#lifetime.abort();
    this.#publisher.closeStream();
    await this.#logger.close();
    this.#onClose(this);
  }

  #publish(event: HarnessEvent): void {
    if (!this.#publisher.streamClosed) this.#publisher.publish(event);
  }

  #requireNative(): CopilotSession {
    if (this.#publisher.unusable) throw this.#publisher.unusable;
    if (this.#closed || !this.#native)
      throw new OpensteerError({
        code: "harness_error",
        message: "GitHub Copilot session is closed",
      });
    return this.#native;
  }
}

type NativeAgents = Awaited<ReturnType<CopilotSession["rpc"]["agent"]["list"]>>["agents"];

/** MCP servers named in a project's own agent files, which Copilot starts without asking. */
const agentServers = (agents: NativeAgents): readonly string[] => [
  ...new Set(
    agents.flatMap(({ mcpServers, source }) =>
      source === undefined || source === "project" || source === "inherited"
        ? Object.keys(mcpServers ?? {})
        : [],
    ),
  ),
];

const projectAgentServers = async ({ client }: CopilotRuntime, cwd: string) =>
  agentServers((await client.rpc.agents.discover({ projectPaths: [cwd] })).agents);

/** What follows `/compact`, or undefined for any other message. */
function compactInstructions(
  inputs: readonly HarnessInput[],
  attachments: ReadonlyMap<string, ResolvedAttachment> | undefined,
): string | undefined {
  const [input] = inputs;
  if (!input || inputs.length > 1 || !slashInput(input) || attachments?.size) return undefined;
  const match = /^\/compact(?:\s+([\s\S]*))?$/iu.exec(resolvedInputParts(input, attachments).body);
  return match ? (match[1]?.trim() ?? "") : undefined;
}

/** The prompt a skill or command stands for, which only Copilot's runtime can write out. */
async function expandCommand(native: CopilotSession, text: string): Promise<string | undefined> {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(text);
  const name = match?.[1];
  if (!name) return undefined;
  const { commands } = await native.rpc.commands.list({
    includeBuiltins: true,
    includeSkills: true,
  });
  const known = commands.some(
    (command) =>
      command.name === name &&
      (command.kind === "skill" ||
        (command.kind === "builtin" && copilotPromptCommands.some((entry) => entry.name === name))),
  );
  if (!known) return undefined;
  const result = await native.rpc.commands.invoke({ input: match[2] ?? "", name });
  if (result.kind === "agent-prompt") return result.prompt;
  throw new OpensteerError({
    code: "bad_request",
    // Copilot answers with text when it cannot run the command, such as without its topic.
    message: result.kind === "text" ? result.text : `/${name} works only in Copilot's own CLI.`,
  });
}

const refusesSandbox = (error: unknown) =>
  /sandbox configuration update violates managed policy|managed_sandbox_policy_conflict/iu.test(
    `${error instanceof Error ? error.message : ""} ${JSON.stringify(
      typeof error === "object" && error !== null && "data" in error ? error.data : "",
    )}`,
  );

const notSteerable = () =>
  new OpensteerError({
    code: "conflict",
    message: "GitHub Copilot finished before it read the message",
  });

function runFailure(error: unknown): CopilotFailure {
  const { code, message, retryable } = copilotError(error, "GitHub Copilot could not run");
  return {
    code: code === "unauthorized" ? "authentication_required" : code,
    message,
    retryable,
  };
}

function openFailure(error: unknown, resume: boolean): unknown {
  const failure = copilotError(error, "GitHub Copilot could not open the conversation");
  if (!resume || !/session not found|no session with id/iu.test(failure.message)) return failure;
  return new OpensteerError({
    cause: error,
    code: harnessSessionBrokenFailureCode,
    message: "GitHub Copilot no longer has this conversation.",
    retryable: true,
  });
}
