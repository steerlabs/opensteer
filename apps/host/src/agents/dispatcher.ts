import type { RunToolCapabilities } from "@opensteer/agent-tools";
import {
  dispatchRefusal,
  includedProfile,
  includedUnavailable,
  type Policy as IncludedPolicy,
} from "./included-ai.js";
import { runToolCapabilitiesFor } from "./browser-capability.js";
import { sendBackgroundWorkStops } from "./background-work.js";
import { findModel, includedAiProvider, promptCacheExpiresAt } from "@opensteer/core";
import {
  agentsOffMessage,
  environmentAgentsOff,
  assertHomeMayStartWork,
  connectionIsWaiting,
  isDatabaseUnavailable,
  isHomeWorkWaiting,
  triggerAnchorStopIsHeld,
  triggerChatIsWaiting,
  dispatchNodeStop,
  grantedContent,
  NodeStopAuthoritySchema,
  senderUnlinkedFailure,
} from "@opensteer/database";
import { agentToolsPlanForRun } from "./agent-tools-plan.js";
import { toolExposureForDriver } from "../mcp/tool-exposure.js";
import {
  AttachmentIdSchema,
  ModelSelectionSchema,
  CommandIdSchema,
  OpensteerError,
  agentGrantAccess,
  accountAnswer,
  accountRefusal,
  enforceableAccessMode,
  notAllowedBy,
  type ContentPart,
  placeInputFailure,
  runnerAgentToolsFailure,
  RequestIdSchema,
  RequestResponseSchema,
  RunIdSchema,
  ExecutionNodeIdSchema,
  SequenceSchema,
  ThreadIdSchema,
  type ComputerFolder,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunnerCapability,
  type RunnerId,
  type ThreadId,
  type TriggerOccurrenceId,
  type RunId,
  type UserId,
} from "@opensteer/core";
import type {
  AttachmentStore,
  CommandRow,
  OpensteerStore,
  PendingCommandRow,
  TriggerStore,
} from "@opensteer/database";
import {
  initialContinuationContextFits,
  initialContinuationHistoryBudget,
  isRetryableHarnessCatalogStatus,
  selectInitialContinuationContext,
} from "@opensteer/harness";
import {
  CommandDispatchError,
  type DurableCommandDispatcher,
  type HarnessWait,
  type RunnerRegistry,
} from "@opensteer/orchestration";
import {
  attemptStopStateCapability,
  machineAccessAsleepCapability,
  CorrelationIdSchema,
  ProtocolErrorSchema,
  HarnessInputSchema,
  RunInitialContextSchema,
  runExecuteRequiredCapabilities,
  runWorkspaceOn,
  type HarnessInstanceCatalog,
  type MachineAccessRunContext,
  type RunnerCommand,
  type RunWorkspace,
  type RunAttachmentPlan,
  companySkillsPackageId,
  runAttachmentInventoryMaxEntries,
  codeSkillCapability,
  managerSkillCapability,
  taskTitleCapability,
  replyFoldersCapability,
} from "@opensteer/protocol";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { BrowserService } from "../browser/browser-service.js";
import { accountGone } from "../company/company-limits.js";
import {
  openRequestResponse,
  type RequestResponseVault,
} from "../identity/request-response-vault.js";
import { readyAttachmentView } from "../attachments/attachment-service.js";
import { computeMachineAccess } from "../shell/machine-access-run-context.js";
import { agentInstructionsUnusable } from "../threads/agent-home-files.js";
import type { TriggerControlTokenService } from "../triggers/trigger-control-service.js";
import { automationScriptCompatibilityReason } from "../triggers/automation-script-compatibility.js";
import type { AutomationSecrets } from "../triggers/automation-secrets.js";
import { TRIGGER_SCRIPT_UPDATE_REASON } from "@opensteer/triggers";
import type { RunToolTokenService } from "./run-tool-tokens.js";
import {
  harnessInspectionDefinition,
  inspectAndRecordHarnessCatalogs,
  type HarnessCatalogRecorder,
} from "./harness-catalogs.js";
import { matchModelSelection, runModelSelection } from "./model-selection.js";

function supportsRunExecute(capabilities: readonly RunnerCapability[]): boolean {
  return runExecuteRequiredCapabilities.every((capability) => capabilities.includes(capability));
}

const ControlPayloadSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("node.stop"),
      runId: RunIdSchema,
      threadId: ThreadIdSchema,
      nodeId: ExecutionNodeIdSchema,
      bindingGeneration: z.number().int().positive(),
      authority: NodeStopAuthoritySchema.optional(),
    })
    .passthrough(),
  z
    .object({
      runId: RunIdSchema,
      threadId: ThreadIdSchema,
      type: z.literal("run.interrupt"),
      expectedBindingGeneration: z.number().int().positive().nullable().optional(),
      stop: z.object({ id: CommandIdSchema, bootId: z.string() }).optional(),
    })
    .passthrough(),
  z
    .object({
      requestId: RequestIdSchema,
      response: RequestResponseSchema,
      runId: RunIdSchema,
      threadId: ThreadIdSchema,
      type: z.literal("request.respond"),
    })
    .passthrough(),
  z
    .object({
      runId: RunIdSchema,
      threadId: ThreadIdSchema,
      type: z.literal("run.steer"),
    })
    .passthrough(),
  z
    .object({
      bindingGeneration: z.number().int().positive(),
      runId: RunIdSchema,
      threadId: ThreadIdSchema,
      type: z.literal("run.restart"),
    })
    .passthrough(),
]);
const supportedCommandTypes = new Set([
  "request.respond",
  "node.stop",
  "run.interrupt",
  "run.execute",
  "run.restart",
  "run.steer",
  "trigger.execute",
]);
export class HostCommandDispatcher implements DurableCommandDispatcher {
  readonly #attachments: Pick<AttachmentStore, "listForRun">;
  readonly #runToolTokens: RunToolTokenService;
  readonly #requestResponseVault: RequestResponseVault;
  readonly #pluginVersions: (
    ownerUserId: UserId,
  ) => Promise<import("@opensteer/protocol").RunPluginsPlan["versions"]>;
  readonly #skillPolicy: (
    ownerUserId: UserId,
  ) => Promise<import("@opensteer/protocol").RunPluginsPlan["skillPolicy"]>;
  readonly #browser: Pick<BrowserService, "hasBrowserProfiles">;
  readonly #onTriggerChanged: () => void;
  readonly #runners: RunnerRegistry;
  readonly #runnerRegistrationPending: (environmentId: EnvironmentId) => boolean;
  readonly #onRunBound: ((runId: RunId, bindingGeneration: number) => Promise<void>) | undefined;
  readonly #onRunAdmitted: (threadId: ThreadId) => void;
  readonly #onConnectedRunDispatch:
    | ((runId: RunId, bindingGeneration: number, capabilities: RunToolCapabilities) => void)
    | undefined;
  readonly #executionLeaseMs: number;
  readonly #executionNow: () => number;
  readonly #store: OpensteerStore;
  readonly #includedPolicy: (id: string) => IncludedPolicy;
  readonly #companyAccountSettled: (id: HarnessInstanceId) => boolean;
  readonly #catalogs: HarnessCatalogRecorder;
  readonly #automationSecrets: Pick<AutomationSecrets, "values"> | undefined;
  readonly #triggerControlTokens: TriggerControlTokenService;
  readonly #triggers: TriggerStore;
  readonly #readAgentInstructions: (
    agentHome: ComputerFolder,
    signal: AbortSignal,
  ) => Promise<string | null>;
  /** The waiting Runs whose task has asked for the sign-in, for as long as that one is needed. */
  readonly #askedToSignIn = new WeakMap<HarnessWait, Set<CommandRow["id"]>>();
  readonly #askToSignIn: (runId: RunId, account: HarnessInstanceId) => Promise<boolean>;
  readonly #dispatchingTriggers = new Map<
    TriggerOccurrenceId,
    { readonly runnerBootId: string; readonly runnerId: RunnerId }
  >();
  inFlightTriggerOccurrenceIds(
    runnerId: RunnerId,
    runnerBootId: string,
  ): readonly TriggerOccurrenceId[] {
    const ids: TriggerOccurrenceId[] = [];
    for (const [occurrenceId, entry] of this.#dispatchingTriggers) {
      if (entry.runnerId === runnerId && entry.runnerBootId === runnerBootId) {
        ids.push(occurrenceId);
      }
    }
    return ids;
  }
  constructor(options: {
    readonly attachments: Pick<AttachmentStore, "listForRun">;
    readonly requestResponseVault: RequestResponseVault;
    readonly runToolTokens: RunToolTokenService;
    readonly browser: Pick<BrowserService, "hasBrowserProfiles">;
    readonly onTriggerChanged?: () => void;
    readonly pluginVersions: (
      ownerUserId: UserId,
    ) => Promise<import("@opensteer/protocol").RunPluginsPlan["versions"]>;
    /** Returns the current personal loose-skill overrides, including their revision.
     * The Settings domain owner supplies this adapter; undefined means no override exists. */
    readonly skillPolicy?: (
      ownerUserId: UserId,
    ) => Promise<import("@opensteer/protocol").RunPluginsPlan["skillPolicy"]>;
    readonly executionLeaseMs: number;
    readonly executionClock?: Pick<import("@opensteer/shared/clock").Clock, "now">;
    readonly runners: RunnerRegistry;
    readonly runnerRegistrationPending?: (environmentId: EnvironmentId) => boolean;
    readonly onRunBound?: (runId: RunId, bindingGeneration: number) => Promise<void>;
    readonly onRunAdmitted?: (threadId: ThreadId) => void;
    /**
     * Asks in the Run's task for the sign-in the AI account it waits for needs. False when the Run
     * doesn't wait for that, as far as the Home has it on record.
     */
    readonly askToSignIn?: (runId: RunId, account: HarnessInstanceId) => Promise<boolean>;
    readonly onConnectedRunDispatch?: (
      runId: RunId,
      bindingGeneration: number,
      capabilities: RunToolCapabilities,
    ) => void;
    readonly store: OpensteerStore;
    /** `CompanyAccounts.isSettled`. */
    readonly includedPolicy?: (id: string) => IncludedPolicy;
    readonly companyAccountSettled?: (id: HarnessInstanceId) => boolean;
    readonly catalogs?: HarnessCatalogRecorder;
    readonly automationSecrets?: Pick<AutomationSecrets, "values">;
    readonly triggerControlTokens: TriggerControlTokenService;
    readonly triggers: TriggerStore;
    /** Agent home's AGENTS.md, read live on the Agent home computer; null when there is none. */
    readonly readAgentInstructions: (
      agentHome: ComputerFolder,
      signal: AbortSignal,
    ) => Promise<string | null>;
  }) {
    this.#automationSecrets = options.automationSecrets;
    this.#attachments = options.attachments;
    this.#requestResponseVault = options.requestResponseVault;
    this.#runToolTokens = options.runToolTokens;
    this.#pluginVersions = options.pluginVersions;
    this.#skillPolicy = options.skillPolicy ?? (async () => undefined);
    this.#browser = options.browser;
    this.#onTriggerChanged = options.onTriggerChanged ?? (() => undefined);
    this.#runners = options.runners;
    this.#runnerRegistrationPending = options.runnerRegistrationPending ?? (() => false);
    this.#onRunBound = options.onRunBound;
    this.#onRunAdmitted = options.onRunAdmitted ?? (() => undefined);
    this.#askToSignIn = options.askToSignIn ?? (async () => true);
    this.#onConnectedRunDispatch = options.onConnectedRunDispatch;
    this.#executionLeaseMs = options.executionLeaseMs;
    this.#executionNow = options.executionClock?.now ?? (() => Date.now());
    this.#store = options.store;
    this.#includedPolicy = options.includedPolicy ?? (() => undefined);
    this.#companyAccountSettled = options.companyAccountSettled ?? (() => true);
    this.#catalogs = options.catalogs ?? options.store;
    this.#triggerControlTokens = options.triggerControlTokens;
    this.#triggers = options.triggers;
    this.#readAgentInstructions = options.readAgentInstructions;
  }
  async #attachmentPlan(
    runId: RunId,
    threadId: ThreadId,
    inputs: readonly { readonly content: readonly ContentPart[] }[],
    reports: readonly { readonly content: readonly ContentPart[] }[],
  ): Promise<RunAttachmentPlan> {
    const referencedIds = new Set(
      [...inputs, ...reports].flatMap(({ content }) =>
        content.flatMap((part) =>
          part.type === "artifact" && AttachmentIdSchema.safeParse(part.artifactId).success
            ? [part.artifactId]
            : [],
        ),
      ),
    );
    const maximum = runAttachmentInventoryMaxEntries;
    const referenced = new Map<string, RunAttachmentPlan["inventory"][number]>();
    const other: RunAttachmentPlan["inventory"] = [];
    const remaining = Math.max(0, maximum - referencedIds.size);
    let complete = referencedIds.size <= maximum;
    let after: string | null = null;
    for (;;) {
      const page = await this.#attachments.listForRun({ after, limit: maximum, runId, threadId });
      for (const row of page) {
        if (referencedIds.has(row.id)) referenced.set(row.id, readyAttachmentView(row));
        else if (other.length < remaining) other.push(readyAttachmentView(row));
        else complete = false;
      }
      if (page.length < maximum || (!complete && referenced.size === referencedIds.size)) break;
      after = page.at(-1)!.id;
    }
    if (referenced.size !== referencedIds.size) {
      throw new CommandDispatchError(
        "An attachment referenced by this Run's inputs or reports is unavailable.",
        "failed",
      );
    }
    return {
      inventory: [
        ...[...referencedIds].slice(0, maximum).map((id) => referenced.get(id)!),
        ...other,
      ],
      complete,
    };
  }
  isAvailable(command: PendingCommandRow): boolean {
    if (!supportedCommandTypes.has(command.type) || command.environmentId === null) return false;
    // A Runner too old to attach never will; dispatching still tells new work
    // to update rather than leaving it queued.
    if (command.type === "run.execute" || command.type === "trigger.execute") {
      const identity = this.#runners.identityForEnvironment(command.environmentId);
      if (
        identity &&
        (command.type === "run.execute"
          ? !supportsRunExecute(identity.capabilities)
          : !identity.capabilities.includes("execution-plane-v2"))
      )
        return true;
    }
    // Work for a computer whose person stopped agents on it waits without
    // dispatch attempts; its Runner says when they resume.
    if (
      (command.type === "run.execute" || command.type === "trigger.execute") &&
      this.#runners.areAgentsStopped(command.environmentId)
    )
      return false;
    if (command.type !== "run.execute") return this.#runners.isAttached(command.environmentId);
    // Attachment can wake dispatch before this connection's first account inspection answers.
    if (this.#runnerRegistrationPending(command.environmentId)) return false;
    // An account still preparing, or that nobody is signed in to, waits without
    // dispatch attempts, so its Run starts on whatever its task has chosen by
    // then; its Runner says when that is over.
    const account = command.runHarnessInstanceId;
    if (account && command.runId) {
      const wait = this.#runners.harnessWait(command.environmentId, account);
      if (wait?.status === "preparing") return false;
      if (wait && !command.runCannotWait) {
        this.#askOnceToSignIn(wait, account, command.id, command.runId);
        return false;
      }
    }
    // No count of Runs: a Run waits only for its Runner, never for another Run to end.
    return this.#runners.takesNewRuns(command.environmentId);
  }
  /** The task of a Run that waits for its account asks for the sign-in, once. */
  #askOnceToSignIn(
    wait: HarnessWait,
    account: HarnessInstanceId,
    commandId: CommandRow["id"],
    runId: RunId,
  ): void {
    const asked = this.#askedToSignIn.get(wait) ?? new Set();
    if (asked.has(commandId)) return;
    this.#askedToSignIn.set(wait, asked.add(commandId));
    void this.#askToSignIn(runId, account)
      .catch(() => false)
      .then((done) => done || asked.delete(commandId));
  }
  async dispatch(command: CommandRow, signal: AbortSignal): Promise<void> {
    if (!command.environmentId) {
      throw new CommandDispatchError("Unsupported durable Runner command", "failed");
    }
    if (command.type === "trigger.execute") {
      await this.#dispatchTrigger(command, signal);
      return;
    }
    if (command.type !== "run.execute") {
      await this.#dispatchControl(command, signal);
      return;
    }
    if (!command.runId) throw new CommandDispatchError("Run command is missing its run", "failed");
    // Everything below is planned under these rules, and the send checks that they still hold.
    const company = this.#store.company.current;
    // Claimed just before: like all new work it waits, and is not refused for its account.
    if (company?.suspended) throw homeWorkWaitingHeld();
    const context = await this.#store.loadRunDispatchContext(command.id);
    this.#onRunAdmitted(context.thread.id);
    const assignment = context.run.assignmentId
      ? await this.#store.getAssignment(context.run.assignmentId)
      : null;
    if (context.run.assignmentId && (!assignment || assignment.status !== "open")) {
      throw new CommandDispatchError("This task assignment is no longer open.", "failed");
    }
    const harness = await this.#store.getHarnessInstance(context.run.harnessInstanceId);
    if (harness?.providedBy && harness.removedAt)
      throw new CommandDispatchError(
        accountGone({ ...harness, providedBy: harness.providedBy }, company, "waiting"),
        "failed",
      );
    // The rules answer before its engine, which would only say that nobody is signed in.
    const refusal =
      harness &&
      accountRefusal(this.#store.company.account(harness.providedBy), company?.policy ?? null);
    if (refusal) throw new CommandDispatchError(refusal, "failed");
    if (!harness?.enabled || harness.environmentId !== command.environmentId) {
      throw new CommandDispatchError("The selected AI engine is no longer available.", "failed");
    }
    if (includedProfile(harness.config)) {
      const policy = this.#includedPolicy(command.environmentId);
      if (!policy || policy.ended)
        throw new CommandDispatchError(includedUnavailable(policy), "failed");
    }
    // Read after the awaits above, so a Runner that left meanwhile is waited
    // for rather than taken for one that cannot run this engine.
    const identity = this.#runners.identityForEnvironment(command.environmentId);
    if (!identity) throw new CommandDispatchError("Runner is offline", "retry");
    if (context.run.maintenance && !identity.capabilities.includes("claude-compaction-v1"))
      throw new CommandDispatchError("Update this Runner to support Claude compaction.", "failed");
    if (context.voiceCall && !identity.capabilities.includes("voice-run-v1"))
      throw new OpensteerError({
        code: "conflict",
        reason: "voice-runner-unsupported",
        message: "Update this computer to run voice calls.",
      });
    if (!supportsRunExecute(identity.capabilities))
      throw new CommandDispatchError("Update this Runner.", "failed");
    if (!this.#runners.canRunHarness(command.environmentId, harness.driverKind)) {
      throw new CommandDispatchError(
        `${harness.name} is not available on ${identity.name}. Choose another AI engine or reconnect that work location.`,
        "failed",
      );
    }
    const environmentId = command.environmentId;
    const inspection = harnessInspectionDefinition(harness);
    const inspectCatalog = async (fresh?: boolean): Promise<HarnessInstanceCatalog | undefined> => {
      try {
        const [captured] = await inspectAndRecordHarnessCatalogs({
          catalogs: this.#catalogs,
          environmentId,
          ...(fresh ? { fresh: true } : {}),
          harnesses: [inspection],
          runners: this.#runners,
          signal,
        });
        return captured;
      } catch (error) {
        throw new CommandDispatchError(
          `The selected AI engine could not establish its continuation identity: ${error instanceof Error ? error.message : "inspection failed"}`,
          "retry",
        );
      }
    };
    // A company's account may be between two sign-ins just now, and nobody here could help that.
    const provided = harness.providedBy !== null;
    const settled = () => !provided || this.#companyAccountSettled(harness.id);
    const unready = (catalog: Exclude<HarnessInstanceCatalog, { status: "ready" }>) => {
      const answer = accountAnswer(harness, catalog);
      return settled()
        ? accountNotReady(!provided && !context.voiceCall && !context.run.maintenance, answer)
        : new CommandDispatchError(answer.detail, "retry");
    };
    // Both cached and live Runner catalogs are independent of the Home's current limits.
    const access = (await this.#store.getModelAccess())(harness);
    const cachedCatalog = this.#runners.cachedHarnessCatalog?.(environmentId, inspection);
    let catalog: HarnessInstanceCatalog | undefined =
      cachedCatalog?.status === "ready" ? cachedCatalog : await inspectCatalog();
    // Inspection answers with nothing only once the Runner has gone.
    if (!catalog) throw new CommandDispatchError("Runner is offline", "retry");
    if (catalog.status !== "ready") throw unready(catalog);
    // The selection was admitted against the catalog of whichever engine
    // release answered then; the one that runs it now fills in its defaults. A
    // cached catalog that says no is read again once.
    const { modelSelection: chosen } = context.run;
    let admitted = matchModelSelection(catalog.models, chosen, "saved", access);
    if (admitted.kind === "model-unavailable" && catalog === cachedCatalog) {
      catalog = await inspectCatalog(true);
      if (!catalog) throw new CommandDispatchError("Runner is offline", "retry");
      if (catalog.status !== "ready") throw unready(catalog);
      admitted = matchModelSelection(catalog.models, chosen, "saved", access);
    }
    if (admitted.kind === "model-unavailable")
      throw new CommandDispatchError(admitted.reason, "failed");
    const policy = this.#includedPolicy(command.environmentId);
    const denied = dispatchRefusal(policy, harness, admitted.selection, admitted.model);
    if (denied) throw new CommandDispatchError(denied, "failed");
    const modelSelection = runModelSelection(admitted.selection, admitted.model);
    if (!ModelSelectionSchema.safeParse(modelSelection).success) {
      throw new CommandDispatchError(
        "The selected model has too many options to run with this saved configuration.",
        "failed",
      );
    }
    let initialContext = context.initialContext;
    if (initialContext) {
      const budget = initialContinuationHistoryBudget({
        inputs: context.inputs,
        model: admitted.model ?? {},
        reports: context.reports.messages,
      });
      if (!initialContext.finalized) {
        const candidate = RunInitialContextSchema.parse({
          messages: [...initialContext.messages],
          omittedCount: initialContext.omittedCount,
          throughSequence: initialContext.throughSequence,
        });
        const selected = selectInitialContinuationContext(candidate, budget);
        initialContext = await this.#store.finalizeRunInitialContext({
          commandId: command.id,
          messageIds: selected.messages.map((message) => message.id),
        });
        if (!initialContext) {
          throw new CommandDispatchError(
            "The Run's initial context changed before dispatch.",
            "failed",
          );
        }
      }
      const frozen = RunInitialContextSchema.parse({
        messages: [...initialContext.messages],
        omittedCount: initialContext.omittedCount,
        throughSequence: initialContext.throughSequence,
      });
      if (!initialContinuationContextFits(frozen, budget)) {
        throw new CommandDispatchError(
          "The selected AI model no longer has room for this Run's frozen conversation context.",
          "failed",
        );
      }
    }
    const inputContent = [...context.inputs, ...context.reports.messages].flatMap(
      (message) => message.content,
    );
    const parts = [
      ...inputContent,
      ...context.history.flatMap((message) => message.content),
      ...(initialContext?.messages ?? []).flatMap((message) => message.content),
    ];
    const placeFailure = placeInputFailure(parts, identity.capabilities);
    if (placeFailure) throw new CommandDispatchError(placeFailure, "failed");
    if (inputContent.some((part) => part.type === "artifact")) {
      const failure = this.#runners.attachmentInputFailure({
        content: inputContent,
        driverKind: harness.driverKind,
        environmentId: context.run.environmentId,
        harnessInstanceId: context.run.harnessInstanceId,
        modelSelection,
      });
      if (failure) throw new CommandDispatchError(failure, "failed");
    }
    const supportsAttachments = this.#runners.supportsMessageAttachments(
      context.run.environmentId,
      harness.driverKind,
    );
    if (
      !supportsAttachments &&
      (
        await this.#attachments.listForRun({
          after: null,
          limit: 1,
          runId: context.run.id,
          threadId: context.thread.id,
        })
      ).length > 0
    ) {
      throw new CommandDispatchError(
        "This Runner must be updated to use this conversation's attachments.",
        "failed",
      );
    }
    // The live connection check precedes every credential this Run is issued.
    // A native Run of the person is known from the rows just read and needs no other query; a
    // Run whose lineage and task disagree is never treated as the person's.
    const { runConnectionId, taskOriginConnectionId } = context.lineage;
    if (taskOriginConnectionId !== null && runConnectionId !== taskOriginConnectionId)
      throw new CommandDispatchError("This task's authority no longer matches.", "failed");
    const authority = await (
      runConnectionId === null
        ? Promise.resolve({ agentConnection: null, mode: context.run.accessMode } as const)
        : this.#store.admitExecution({
            ownerUserId: command.requestedBy,
            subject: { kind: "binding", bindingId: `run:${context.run.id}` },
          })
    ).catch((error: unknown) => {
      if (isHomeWorkWaiting(error)) throw homeWorkWaitingHeld();
      // A chat that is only paused holds its Run until it is back; only an end fails it. The
      // read that refused it said which.
      if (runConnectionId !== null && connectionIsWaiting(error)) throw chatRunHeld();
      // Nobody answered whether this access still stands, so nobody said that it ended.
      if (isDatabaseUnavailable(error)) throw error;
      throw new CommandDispatchError(
        error instanceof OpensteerError ? error.message : "This task's access ended.",
        "failed",
      );
    });
    const lineageGrant = authority.agentConnection?.grant;
    const selectedGrant = lineageGrant?.scope === "selected" ? lineageGrant : undefined;
    const ceiling = company?.policy?.access ?? null;
    const runAccessMode =
      ceiling === null
        ? authority.mode
        : enforceableAccessMode(
            this.#runners.harnessAccessModes(environmentId, harness.driverKind),
            authority.mode,
            ceiling,
          );
    if (!runAccessMode) throw new CommandDispatchError(notAllowedBy(company!.policy!), "failed");
    // A connection reads only the places it can reach, in every message it is sent.
    const filterPart = lineageGrant
      ? await grantedContent(this.#store.database, command.requestedBy, lineageGrant, parts)
      : undefined;
    const scrub = <Message extends { readonly content: readonly ContentPart[] }>(
      messages: readonly Message[],
    ): Message[] =>
      filterPart
        ? messages.map((message) => ({ ...message, content: message.content.map(filterPart) }))
        : [...messages];
    const sentHistory = scrub(context.history);
    const sentInputs = scrub(context.inputs);
    const sentReports = scrub(context.reports.messages);
    const attachmentPlan = supportsAttachments
      ? await this.#attachmentPlan(context.run.id, context.thread.id, sentInputs, sentReports)
      : undefined;
    const sentInitial = initialContext ? scrub(initialContext.messages) : [];
    const workspace = await this.#runWorkspace(
      context.agentHome,
      identity.runnerId,
      context.personalContext,
      context.run.requestedBy,
      signal,
    );
    const binding = await this.#store
      .acquireExecutionBinding({
        personalContext: context.personalContext,
        personLineage: context.lineage.personLineage,
        bindingLeaseExpiresAt: new Date(this.#executionNow() + this.#executionLeaseMs),
        continuationIdentity: catalog.continuationIdentity,
        harnessInstanceId: context.run.harnessInstanceId,
        leaseTokenHash: createHash("sha256").update(randomBytes(32)).digest("base64url"),
        machineBootId: identity.machineBootId ?? null,
        runnerBootId: identity.bootId,
        runnerId: identity.runnerId,
        runId: context.run.id,
        threadId: context.thread.id,
      })
      .catch(async (error: unknown) => {
        if (connectionIsWaiting(error)) throw chatRunHeld();
        if (error instanceof OpensteerError && error.reason === "earlier-boots-not-contained") {
          await this.#store.failCommand(
            command.id,
            error.message,
            "seed-input",
            "runner_restarted",
          );
          return undefined;
        }
        if (error instanceof OpensteerError && error.reason === "previous-stop-unconfirmed") {
          await this.#store.retryCommand(command.id, error);
          return undefined;
        }
        throw error;
      });
    if (!binding) return;
    const runCapabilities = runToolCapabilitiesFor({
      driverKind: harness.driverKind,
      accessMode: runAccessMode,
      personalContext: context.personalContext,
      computerTool: identity.modules.agents?.computerTool === 1,
      ...(selectedGrant ? { selectedGrant } : {}),
    });
    const toolExposure = toolExposureForDriver(harness.driverKind);
    const runToken = this.#runToolTokens.issue({
      bindingGeneration: binding.bindingGeneration,
      grantId: binding.grantId,
      environmentId: context.run.environmentId,
      requestedBy: command.requestedBy,
      runId: context.run.id,
      runnerBootId: identity.bootId,
      runnerId: identity.runnerId,
      threadId: context.thread.id,
      capabilities: runCapabilities,
      personalContext: context.personalContext,
      ...(toolExposure ? { toolExposure } : {}),
    });
    const skillPolicy = await this.#skillPolicy(command.requestedBy);
    const pinnedPlugins = (await this.#pluginVersions(command.requestedBy)).filter(
      (plugin) =>
        !selectedGrant ||
        plugin.pluginId === companySkillsPackageId ||
        agentGrantAccess(selectedGrant, {
          kind: "plugin",
          target: { kind: "installed", pluginId: plugin.pluginId },
        }) !== null,
    );
    const threadState = await this.#store.loadRunThreadState({
      runId: context.run.id,
      viewerId: command.requestedBy,
    });
    const homeSettings = context.personalContext
      ? await this.#store.getAgentHomeSettings(context.run.requestedBy)
      : null;
    const toolsPlan = agentToolsPlanForRun({
      capabilities: runCapabilities,
      ...(lineageGrant ? { grant: lineageGrant } : {}),
      settingsError: homeSettings?.file.error,
      voiceCall: Boolean(context.voiceCall),
      purpose: context.thread.purpose,
      chat: context.thread.chat,
      personalContext: context.personalContext,
      accessMode: runAccessMode,
      company,
      withoutCodeSkill: !identity.capabilities.includes(codeSkillCapability),
      managerSkill: identity.capabilities.includes(managerSkillCapability),
      ...(toolExposure ? { toolExposure } : {}),
    });
    const maintenanceSnapshot = context.run.maintenance
      ? await this.#store.database
          .selectFrom("providerSessions")
          .select("contextSnapshot")
          .where("id", "=", context.run.maintenance.providerSessionId)
          .executeTakeFirst()
      : null;
    const maintenanceExpiresAt = maintenanceSnapshot?.contextSnapshot
      ? promptCacheExpiresAt(maintenanceSnapshot.contextSnapshot)
      : null;
    const runnerCommandFor = (machineAccess: MachineAccessRunContext): RunnerCommand => ({
      commandId: command.id,
      context: {
        ...(context.run.maintenance
          ? {
              maintenance: context.run.maintenance,
              ...(maintenanceExpiresAt === null ? {} : { maintenanceExpiresAt }),
            }
          : {}),
        ...(context.voiceCall
          ? {
              voiceCall: context.voiceCall,
            }
          : {}),
        accessMode: runAccessMode,
        taskPurpose: context.thread.purpose,
        personalContext: context.personalContext,
        // The person wrote their engine's settings for their own use; work a
        // connected agent or a chat started or wrote into never runs with them.
        // Decided where personal context is decided (`runContextLineage`).
        personLineage: context.lineage.personLineage,
        threadState,
        assignment: assignment
          ? {
              id: assignment.id,
              objective: assignment.objective,
              origin: assignment.origin,
              parentThreadId: assignment.parentThreadId,
            }
          : null,
        ...(attachmentPlan
          ? {
              attachments: attachmentPlan,
            }
          : {}),
        agentTools: toolsPlan,
        runToken,
        plugins: {
          ...(skillPolicy
            ? {
                skillPolicy,
              }
            : {}),
          versions: pinnedPlugins,
        },
        bindingGeneration: binding.bindingGeneration,
        // Half a token's life leaves the Runner room to retry before any expires.
        credentialRefreshAfterMs: (this.#runToolTokens.lifetimeSeconds * 1_000) / 2,
        executionLeaseMs: this.#executionLeaseMs,
        firstOrdinal: context.firstOrdinal,
        environmentId: context.run.environmentId,
        harness: {
          config: harness.config,
          driverKind: harness.driverKind,
          name: harness.name,
          runtimeRevision: harness.runtimeRevision,
          sourceId: harness.sourceId,
          stateKind: harness.stateKind,
        },
        harnessInstanceId: context.run.harnessInstanceId,
        ...(identity.capabilities.includes(taskTitleCapability)
          ? { title: context.thread.title.slice(0, 500) }
          : {}),
        // Binding proves whether a native conversation exists. Unstarted
        // attempts remain in the UI, but are not a conversation to replay.
        history: binding.providerSessionReference && !initialContext ? sentHistory : [],
        historyWindow:
          binding.providerSessionReference && !initialContext
            ? context.historyWindow
            : {
                byteCount: 0,
                hasEarlier: false,
                itemCount: 0,
              },
        // A Runner from before `task-title-v1` reads neither: it gets the conversation in words.
        ...(binding.nativeFork &&
        initialContext &&
        identity.capabilities.includes(taskTitleCapability)
          ? { nativeFork: binding.nativeFork }
          : {}),
        initialContext: initialContext
          ? {
              messages: sentInitial,
              omittedCount: initialContext.omittedCount,
              throughSequence:
                initialContext.throughSequence === null
                  ? null
                  : SequenceSchema.parse(initialContext.throughSequence),
            }
          : null,
        modelSelection,
        providerSessionId: binding.providerSessionId,
        providerSessionStateLayout: context.providerSessionStateLayout,
        providerSessionReference: binding.providerSessionReference,
        requestedBy: context.run.requestedBy,
        runId: context.run.id,
        threadId: context.thread.id,
        machineAccess,
      },
      correlationId: CorrelationIdSchema.parse(command.id),
      environmentId: context.run.environmentId,
      inputs: sentInputs.map((message) =>
        HarnessInputSchema.parse({
          author: message.author,
          content: message.content,
          createdAt: message.createdAt,
          kind: message.kind,
          messageId: message.id,
          ...(context.inputOrigins.has(message.id)
            ? { origin: context.inputOrigins.get(message.id) }
            : {}),
          ...(message.quote
            ? {
                quote: message.quote,
              }
            : {}),
        }),
      ),
      reports: {
        messages: sentReports.map((message) =>
          HarnessInputSchema.parse({
            author: message.author,
            content: message.content,
            createdAt: message.createdAt,
            kind: message.kind,
            messageId: message.id,
          }),
        ),
        omittedCount: context.reports.omittedCount,
        throughSequence:
          context.reports.throughSequence === null
            ? null
            : SequenceSchema.parse(context.reports.throughSequence),
      },
      workspace,
      ...(context.thread.folder ? { folder: context.thread.folder } : {}),
      ...(context.thread.folder &&
      workspace.kind === "agent-home" &&
      context.lineage.personLineage &&
      context.personalContext &&
      context.thread.purpose === "task" &&
      !assignment &&
      identity.capabilities.includes(replyFoldersCapability)
        ? { saveReplyFolder: true as const }
        : {}),
      type: "run.execute",
    });
    // The reachable-computer list shares one size budget with the Thread
    // history this command already carries, so it is measured against the whole
    // command rather than against a constant of its own.
    const runnerCommand = runnerCommandFor(
      await computeMachineAccess({
        agentHome: context.agentHome,
        callerMachineName: identity.name,
        callerRunnerId: identity.runnerId,
        callerTakesAsleep: identity.capabilities.includes(machineAccessAsleepCapability),
        execution: authority.agentConnection
          ? authority
          : { actor: "native", agentConnection: null },
        requestedBy: context.run.requestedBy,
        runners: this.#runners,
        serializedCommandBytes: (access) =>
          new TextEncoder().encode(JSON.stringify(runnerCommandFor(access))).byteLength,
        store: this.#store,
      }),
    );
    // The Runner measures the Run's first lease from when it receives the Run,
    // so the Host's starts now rather than when planning began; the first
    // heartbeat after admission replaces both with a grant both sides measure.
    await this.#store.renewActiveExecutionBindings({
      activeRunIds: [context.run.id],
      leaseExpiresAt: new Date(this.#executionNow() + this.#executionLeaseMs),
      runnerBootId: identity.bootId,
      runnerId: identity.runnerId,
    });
    if (signal.aborted)
      throw (
        signal.reason ??
        new OpensteerError({
          code: "internal",
          message: "Dispatch aborted",
        })
      );
    // The binding was established before capability planning.
    // Recheck it at the send itself, so a revocation that committed meanwhile,
    // a Stop included, cannot launch new work.
    const dispatch = {
      beforeSend: async () => {
        try {
          await assertHomeMayStartWork(this.#store.database);
        } catch (error) {
          if (isHomeWorkWaiting(error)) throw homeWorkWaitingHeld();
          throw error;
        }
        if (authority.agentConnection) {
          const connectionId = authority.agentConnection.agentConnectionId;
          try {
            await this.#assertPlannedAuthority(context.run, authority);
            await this.#store.recordConnectionRunHandoff({
              runId: context.run.id,
              bindingGeneration: binding.bindingGeneration,
              connectionId,
              grantRevision: authority.agentConnection.grantRevision,
              mode: authority.mode,
            });
          } catch (error) {
            if (isHomeWorkWaiting(error)) throw homeWorkWaitingHeld();
            // Paused while the Run was being prepared: held for the chat, as at the first check.
            if (connectionIsWaiting(error)) throw chatRunHeld();
            // Its message's sender stopped being "me" since the claim: it ends, and the chat
            // hears nothing (run-finalization reads this failure).
            if (error instanceof OpensteerError && error.message === senderUnlinkedFailure)
              throw new CommandDispatchError(senderUnlinkedFailure, "failed");
            throw error;
          }
        }
        // Dispatched again, it is planned under the rules in force then, or refused by them.
        if (this.#store.company.current !== company || !settled())
          throw new CommandDispatchError(
            "What your company gives or allows changed while the Run was being prepared.",
            "retry",
          );
        // The Runner can report placement before the engine emits run.started.
        // Subscribe before sending, keeping the grant check last.
        await this.#onRunBound?.(context.run.id, binding.bindingGeneration);
        await this.#store
          .assertActiveGrant({
            bindingGeneration: binding.bindingGeneration,
            grantId: binding.grantId,
            environmentId: context.run.environmentId,
            requestedBy: context.run.requestedBy,
            runId: context.run.id,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
            threadId: context.thread.id,
          })
          .catch((error: unknown) => {
            if (connectionIsWaiting(error)) throw chatRunHeld();
            throw error;
          });
        const access = await this.#store.database
          .selectNoFrom(environmentAgentsOff(context.run.environmentId).as("off"))
          .executeTakeFirstOrThrow();
        if (access.off) throw new CommandDispatchError(agentsOffMessage, "held");
      },
      ...(authority.agentConnection
        ? {
            beforeWireSend: async () => {
              this.#onConnectedRunDispatch?.(
                context.run.id,
                binding.bindingGeneration,
                runCapabilities,
              );
            },
            onNotAdmitted: () =>
              this.#store.recordRunNotAdmitted(context.run.id, binding.bindingGeneration),
          }
        : {}),
      connectionGeneration: identity.connectionGeneration,
    };
    // A stop still on its way is for what ran before this Run, so it goes first.
    await sendBackgroundWorkStops(this.#store.database, this.#runners, context.thread.id);
    await this.#runners.dispatch(runnerCommand, signal, dispatch);
  }
  /**
   * The Home Runner reads AGENTS.md itself for local Runs. Away Runs with personal context
   * use a live read while the Home Runner is connected and the last report while it is offline.
   */
  async #runWorkspace(
    agentHome: ComputerFolder,
    runnerId: RunnerId,
    personalContext: boolean,
    ownerId: UserId,
    signal: AbortSignal,
  ): Promise<RunWorkspace> {
    const workspace = runWorkspaceOn(runnerId, agentHome);
    if (workspace.kind === "agent-home" || !personalContext) return workspace;
    if (this.#runners.isRunnerConnected(agentHome.computerId) === false) {
      signal.throwIfAborted();
      const snapshot = await this.#store.getAgentHomeInstructions(ownerId, agentHome.computerId);
      signal.throwIfAborted();
      if (snapshot?.status === "unusable")
        throw new CommandDispatchError(snapshot.message, "failed");
      return { kind: "away", instructions: snapshot?.status === "present" ? snapshot.text : null };
    }
    try {
      return { kind: "away", instructions: await this.#readAgentInstructions(agentHome, signal) };
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof OpensteerError && error.reason === agentInstructionsUnusable)
        throw new CommandDispatchError(error.message, "failed");
      const message = error instanceof OpensteerError ? error.message : "it did not answer";
      throw new CommandDispatchError(
        `Agent home's AGENTS.md could not be read from the Home computer: ${message}`,
        "retry",
        { waitsFor: agentHome.computerId },
      );
    }
  }
  async #assertPlannedAuthority(
    run: { readonly id: RunId; readonly requestedBy: UserId },
    planned: Awaited<ReturnType<OpensteerStore["admitExecution"]>>,
  ): Promise<void> {
    const current = await this.#store.admitExecution({
      ownerUserId: run.requestedBy,
      subject: { kind: "binding", bindingId: `run:${run.id}` },
    });
    if (
      current.agentConnection?.grantRevision !== planned.agentConnection?.grantRevision ||
      current.mode !== planned.mode
    )
      throw new CommandDispatchError(
        "This connected agent's access changed while the Run was being prepared.",
        "retry",
      );
  }
  async #dispatchTrigger(command: CommandRow, signal: AbortSignal): Promise<void> {
    if (!command.environmentId) {
      throw new CommandDispatchError("Trigger command has no environment", "failed");
    }
    const identity = this.#runners.identityForEnvironment(command.environmentId);
    if (!identity) throw new CommandDispatchError("Runner is offline", "retry");
    // An automation of a paused chat or an anchor with an unconfirmed Stop is held, never failed:
    // only when the one read of its standing refused it for that, before anything is handed to the
    // Runner. A conflict, a missing row or a lineage without personal context fails as itself.
    // Once the send has passed, what happens is the Runner's, and an unknown end stays unknown.
    const heldIfWaiting = async <T>(step: () => Promise<T>): Promise<T> => {
      try {
        return await step();
      } catch (error) {
        if (isHomeWorkWaiting(error)) throw homeWorkWaitingHeld();
        if (triggerChatIsWaiting(error)) throw chatRunHeld();
        if (triggerAnchorStopIsHeld(error)) throw anchorStopHeld();
        if (isDatabaseUnavailable(error))
          throw new CommandDispatchError("The Host has no database connection.", "retry", {
            cause: error,
            provenNotStarted: true,
          });
        throw error;
      }
    };
    const initial = await heldIfWaiting(() => this.#triggers.loadDispatchContext(command.id));
    if (!initial.script) {
      throw new CommandDispatchError(TRIGGER_SCRIPT_UPDATE_REASON, "failed");
    }
    const incompatibility = await automationScriptCompatibilityReason(
      this.#store,
      initial.anchorThread.environmentId,
    );
    if (incompatibility) throw new CommandDispatchError(incompatibility, "failed");
    const toolsFailure = runnerAgentToolsFailure(identity.capabilities);
    if (toolsFailure) throw new CommandDispatchError(toolsFailure, "failed");
    if (!identity.capabilities.includes("execution-plane-v2")) {
      throw new CommandDispatchError(
        "Update this Runner to the current execution protocol.",
        "failed",
      );
    }
    this.#dispatchingTriggers.set(initial.occurrence.id, {
      runnerBootId: identity.bootId,
      runnerId: identity.runnerId,
    });
    try {
      const { context, executionGeneration, connectionId } = await heldIfWaiting(() =>
        this.#triggers.startExecution({
          commandId: command.id,
          runnerBootId: identity.bootId,
          runnerId: identity.runnerId,
        }),
      );
      const notAdmitted = connectionId
        ? () =>
            this.#triggers.recordOccurrenceNotAdmitted(context.occurrence.id, executionGeneration)
        : undefined;
      this.#onTriggerChanged();
      const script = context.script;
      if (!script) {
        await notAdmitted?.();
        throw new CommandDispatchError(TRIGGER_SCRIPT_UPDATE_REASON, "failed");
      }
      const { capabilityToken, hasBrowser, secrets } = await (async () => {
        try {
          const capabilityToken = this.#triggerControlTokens.issue({
            environmentId: context.anchorThread.environmentId,
            executionGeneration,
            occurrenceId: context.occurrence.id,
            requestedBy: context.trigger.createdBy,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
            threadId: context.anchorThread.id,
          });
          const [hasBrowser, secrets] = await Promise.all([
            this.#browser.hasBrowserProfiles(
              context.trigger.createdBy,
              `trigger:${context.occurrence.id}`,
            ),
            context.encryptedSecrets && this.#automationSecrets
              ? this.#automationSecrets.values(context.trigger.id, context.encryptedSecrets)
              : Promise.resolve<Readonly<Record<string, string>>>({}),
          ]);
          signal.throwIfAborted();
          return { capabilityToken, hasBrowser, secrets };
        } catch (error) {
          await notAdmitted?.();
          throw error;
        }
      })();
      const digest = createHash("sha256")
        .update(`trigger.execute:${command.id}:${executionGeneration}`)
        .digest("hex");
      const attemptCommandId = CommandIdSchema.parse(
        `cmd_${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
      );
      const runnerCommand: RunnerCommand = {
        commandId: attemptCommandId,
        context: {
          anchorThreadId: context.anchorThread.id,
          browserCdp: hasBrowser
            ? {
                token: capabilityToken,
              }
            : null,
          event: context.occurrence.event,
          executionGeneration,
          mcp: {
            token: capabilityToken,
          },
          occurrenceId: context.occurrence.id,
          revisionId: context.revision.id,
          script,
          ...(Object.keys(secrets).length > 0 ? { secrets: { ...secrets } } : {}),
          triggerId: context.trigger.id,
          ...(context.webhookBody
            ? { webhookBodyBase64: context.webhookBody.toString("base64") }
            : {}),
        },
        correlationId: CorrelationIdSchema.parse(attemptCommandId),
        environmentId: context.anchorThread.environmentId,
        workspace: runWorkspaceOn(identity.runnerId, context.agentHome),
        type: "trigger.execute",
      };
      // Trigger setup can cross a stop transaction. Make the
      // running occurrence generation and its execution authority current at the
      // same boundary where the command leaves the Host.
      await this.#runners.dispatch(runnerCommand, signal, {
        connectionGeneration: identity.connectionGeneration,
        beforeAck: () =>
          this.#triggers.acceptExecution({
            commandId: command.id,
            executionGeneration,
            runnerBootId: identity.bootId,
            runnerId: identity.runnerId,
          }),
        // Held here, the Runner never had it: the registry records it not admitted, which undoes
        // the running stamp, and the coordinator returns it to pending.
        beforeSend: async () => {
          await heldIfWaiting(async () => {
            await assertHomeMayStartWork(this.#store.database);
            await this.#triggers.assertActiveExecutionBinding({
              environmentId: context.anchorThread.environmentId,
              executionGeneration,
              occurrenceId: context.occurrence.id,
              rejectHeldAnchor: true,
              requestedBy: context.trigger.createdBy,
              runnerBootId: identity.bootId,
              runnerId: identity.runnerId,
              threadId: context.anchorThread.id,
            });
          });
        },
        // Z4: Stamp frame_sent_at at the point of no return inside RunnerRegistry.dispatch,
        // after every refusing check (offline, connection replaced, agents stopped, aborted).
        beforeWireSend: () => heldIfWaiting(() => this.#store.markCommandFrameSent(command.id)),
        ...(notAdmitted ? { onNotAdmitted: notAdmitted } : {}),
      });
    } finally {
      this.#dispatchingTriggers.delete(initial.occurrence.id);
    }
  }
  async #dispatchControl(command: CommandRow, signal: AbortSignal): Promise<void> {
    if (!command.environmentId)
      throw new CommandDispatchError("Control command has no environment", "failed");
    const payload = ControlPayloadSchema.safeParse(command.payload);
    if (!payload.success || payload.data.type !== command.type) {
      throw new CommandDispatchError("Stored control command is invalid", "failed");
    }
    const base = {
      commandId: command.id,
      correlationId: CorrelationIdSchema.parse(command.id),
      environmentId: command.environmentId,
    } as const;
    let runnerCommand: RunnerCommand;
    switch (payload.data.type) {
      case "node.stop": {
        const data = payload.data;
        await dispatchNodeStop(
          this.#store.database,
          {
            nodeId: data.nodeId,
            runId: data.runId,
            threadId: data.threadId,
            requestedBy: command.requestedBy,
            idempotencyKey: command.idempotencyKey,
            ...(data.authority
              ? {
                  authority: data.authority,
                }
              : {}),
          },
          data.bindingGeneration,
          command.id,
          (beforeAck) =>
            this.#runners.dispatch(
              {
                ...base,
                type: "node.stop",
                runId: data.runId,
                threadId: data.threadId,
                nodeId: data.nodeId,
                bindingGeneration: data.bindingGeneration,
              },
              signal,
              {
                beforeAck,
              },
            ),
        );
        return;
      }
      case "run.interrupt":
        runnerCommand = {
          ...base,
          ...(payload.data.stop &&
          this.#runners
            .identityForEnvironment(command.environmentId)
            ?.capabilities.includes(attemptStopStateCapability)
            ? { stop: payload.data.stop }
            : {}),
          ...(payload.data.expectedBindingGeneration
            ? { bindingGeneration: payload.data.expectedBindingGeneration }
            : {}),
          runId: payload.data.runId,
          threadId: payload.data.threadId,
          type: "run.interrupt",
        };
        break;
      // A restart first stops exactly the attempt it replaces; the Host
      // dispatches the next attempt once that one's end is committed.
      case "run.restart":
        runnerCommand = {
          ...base,
          bindingGeneration: payload.data.bindingGeneration,
          runId: payload.data.runId,
          threadId: payload.data.threadId,
          type: "run.interrupt",
        };
        break;
      case "request.respond":
        if (!command.encryptedRequestResponse || command.requestResponseKeyVersion === null) {
          throw new CommandDispatchError("Request response envelope is missing", "failed");
        }
        {
          const responsePayload = payload.data;
          const encryptedResponse = command.encryptedRequestResponse;
          await this.#store.dispatchRequestResponse(
            command.id,
            async (beforeAck, fenceRequestSend, bindingGeneration) => {
              const identity = this.#runners.identityForEnvironment(base.environmentId);
              if (!identity) throw new CommandDispatchError("Runner is offline", "retry");
              const runnerCommand: RunnerCommand = {
                ...base,
                bindingGeneration,
                requestId: responsePayload.requestId,
                response: await openRequestResponse(this.#requestResponseVault, encryptedResponse, {
                  requestId: responsePayload.requestId,
                  runId: responsePayload.runId,
                  threadId: responsePayload.threadId,
                }),
                runId: responsePayload.runId,
                type: "request.resolve",
              };
              await this.#runners.dispatch(runnerCommand, signal, {
                beforeAck,
                fenceRequestSend,
                connectionGeneration: identity.connectionGeneration,
              });
            },
          );
          return;
        }
      case "run.steer": {
        const steer = await this.#store.loadSteerDispatchInput(command.id);
        runnerCommand = {
          ...base,
          input: HarnessInputSchema.parse({
            author: steer.message.author,
            content: steer.message.content,
            createdAt: steer.message.createdAt,
            kind: steer.message.kind,
            messageId: steer.message.id,
            ...(steer.origin ? { origin: steer.origin } : {}),
            ...(steer.message.quote
              ? {
                  quote: steer.message.quote,
                }
              : {}),
          }),
          runId: steer.runId,
          threadId: steer.threadId,
          type: "run.steer",
        };
        await this.#dispatchSteer(
          command,
          runnerCommand,
          signal,
          async () => {
            // A Run goes on under the rules it started with. It is given nothing more to do on an
            // account or model the company does not allow any more.
            const refusal = await this.#store.companyModelRefusal(
              steer.run.harnessInstanceId,
              steer.run.modelSelection,
            );
            if (refusal) throw new CommandDispatchError(refusal, "failed");
            const { environmentId, modelSelection } = steer.run;
            const textOnly = steer.message.content.every((part) => part.type === "text");
            // Admission pairs the included profile with its own provider. The run keeps that
            // provider even if its profile or the computer's included policy is later removed.
            if (
              textOnly &&
              modelSelection.providerId !== includedAiProvider &&
              !this.#includedPolicy(environmentId)
            )
              return;
            const harness = await this.#store.getHarnessInstance(steer.run.harnessInstanceId);
            if (!harness?.enabled || harness.environmentId !== steer.run.environmentId) {
              throw new CommandDispatchError(
                "The active AI engine is no longer available.",
                "failed",
              );
            }
            const catalog =
              this.#includedPolicy(environmentId) || includedProfile(harness.config)
                ? (this.#runners.cachedHarnessCatalog?.(
                    environmentId,
                    harnessInspectionDefinition(harness),
                  ) ??
                  (await this.#store.listHarnessCatalogs([environmentId])).find(
                    (entry) => entry.harnessInstanceId === harness.id,
                  )?.catalog)
                : undefined;
            const denied = dispatchRefusal(
              this.#includedPolicy(environmentId),
              harness,
              modelSelection,
              catalog?.status === "ready" ? findModel(catalog.models, modelSelection) : undefined,
            );
            if (denied) throw new CommandDispatchError(denied, "failed");
            if (textOnly) return;
            const failure = this.#runners.attachmentInputFailure({
              content: steer.message.content,
              driverKind: harness.driverKind,
              environmentId: steer.run.environmentId,
              harnessInstanceId: steer.run.harnessInstanceId,
              modelSelection: steer.run.modelSelection,
              steering: true,
            });
            if (failure) throw new CommandDispatchError(failure, "failed");
          },
          steer.reauthorize,
        );
        return;
      }
    }
    await this.#runners.dispatch(runnerCommand, signal);
    await this.#store.succeedCommand(command.id);
  }

  /**
   * A proven refusal restores a promoted message's original queued intent;
   * strict steers are cancelled. Ambiguous delivery never schedules a replay.
   */
  async #dispatchSteer(
    command: CommandRow,
    runnerCommand: Extract<
      RunnerCommand,
      {
        readonly type: "run.steer";
      }
    >,
    signal: AbortSignal,
    validate: () => Promise<void>,
    reauthorize?: () => Promise<void>,
  ): Promise<void> {
    try {
      await validate();
      const beforeSend = async () => {
        try {
          await assertHomeMayStartWork(this.#store.database);
          await reauthorize?.();
        } catch (error) {
          if (isHomeWorkWaiting(error)) throw homeWorkWaitingHeld();
          if (!(error instanceof OpensteerError) || error.code !== "forbidden") throw error;
          throw new CommandDispatchError(error.message, "failed");
        }
      };
      await this.#runners.dispatch(runnerCommand, signal, { beforeSend });
    } catch (error) {
      if (!(error instanceof CommandDispatchError) || error.disposition !== "failed") throw error;
      await this.#store.refuseSteer(
        command.id,
        error.message,
        ProtocolErrorSchema.safeParse(error.cause).data?.reason,
      );
      return;
    }
    await this.#store.succeedCommand(command.id);
  }
}

/**
 * A Run whose account turns out to need a sign-in only here goes back to wait for it, as
 * `isAvailable` holds it. A call can't wait, and a compaction nobody wrote is not worth it.
 */
function accountNotReady(
  canWait: boolean,
  { detail, status }: Exclude<HarnessInstanceCatalog, { status: "ready" }>,
): CommandDispatchError {
  if (status === "authentication-required" && canWait)
    return new CommandDispatchError(detail, "held", { provenNotStarted: true });
  return new CommandDispatchError(
    detail,
    isRetryableHarnessCatalogStatus(status) ? "retry" : "failed",
  );
}

/** Work waits while this Home may not start work (lease, seal, moved): never failed. */
function homeWorkWaitingHeld(): CommandDispatchError {
  return new CommandDispatchError(
    "Opensteer cannot start work on this computer right now; this waits until it can.",
    "held",
    { provenNotStarted: true },
  );
}

/** A Run of a paused chat waits for the chat: no failure, no error, no timer; its resume wakes it. */
function chatRunHeld(): CommandDispatchError {
  return new CommandDispatchError("Its chat is paused; this waits until it is back.", "held");
}

/** An automation whose anchor has an unconfirmed Stop stays held until proof clears the hold. */
function anchorStopHeld(): CommandDispatchError {
  return new CommandDispatchError(
    "Stopping could not be confirmed. Automation is held while something from the previous Run may still be running on that device.",
    "held",
    { provenNotStarted: true },
  );
}
